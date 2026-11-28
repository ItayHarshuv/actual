import { describe, expect, it, vi } from 'vitest';

import {
  OtpCoordinator,
  startImporterServer,
  stopImporterServer,
} from './otp.js';

describe('OtpCoordinator', () => {
  it('delivers a submitted code to the active request', async () => {
    const coordinator = new OtpCoordinator();
    const code = coordinator.waitForCode();

    expect(coordinator.isWaiting()).toBe(true);
    expect(coordinator.submit('123456')).toBe(true);
    await expect(code).resolves.toBe('123456');
    expect(coordinator.isWaiting()).toBe(false);
  });

  it('rejects a code when there is no active request', () => {
    const coordinator = new OtpCoordinator();

    expect(coordinator.submit('123456')).toBe(false);
  });

  it('times out and permits a later request', async () => {
    const coordinator = new OtpCoordinator();

    await expect(coordinator.waitForCode(1)).rejects.toThrow(
      'Timed out waiting for the Hapoalim SMS code',
    );
    expect(coordinator.isWaiting()).toBe(false);

    const laterCode = coordinator.waitForCode();
    coordinator.submit('654321');
    await expect(laterCode).resolves.toBe('654321');
  });
});

describe('OTP submission server', () => {
  it('accepts an authenticated code for the active request', async () => {
    const coordinator = new OtpCoordinator();
    const token = 'a'.repeat(32);
    const server = await startImporterServer(coordinator, token, 0);
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('OTP server did not bind to a TCP port');
    }

    const pendingCode = coordinator.waitForCode();
    const response = await fetch(`http://127.0.0.1:${address.port}/otp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'code=123456',
    });

    expect(response.status).toBe(202);
    await expect(pendingCode).resolves.toBe('123456');
    await stopImporterServer(server, coordinator);
  });
});

describe('manual bank sync', () => {
  it('requires the shared token and correct budget and reuses an active run', async () => {
    const coordinator = new OtpCoordinator();
    const token = 'a'.repeat(32);
    const syncId = 'budget-sync-id';
    let state: 'idle' | 'running' | 'succeeded' = 'idle';
    const start = vi.fn(() => {
      state = 'running';
    });
    const server = await startImporterServer(coordinator, undefined, 0, {
      token,
      syncId,
      getStatus: () => state,
      start,
    });

    try {
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Importer server did not bind to a TCP port');
      }
      const url = `http://127.0.0.1:${address.port}/sync`;
      const headers = {
        Authorization: `Bearer ${token}`,
        'X-Actual-Group-Id': syncId,
      };
      expect((await fetch(url, { method: 'POST' })).status).toBe(401);
      const wrongBudget = await fetch(url, {
        method: 'POST',
        headers: { ...headers, 'X-Actual-Group-Id': 'other-budget' },
      });
      expect(wrongBudget.status).toBe(404);
      expect(await (await fetch(url, { headers })).json()).toEqual({
        state: 'idle',
      });
      expect(start).not.toHaveBeenCalled();

      const results = await Promise.all([
        fetch(url, { method: 'POST', headers }),
        fetch(url, { method: 'POST', headers }),
      ]);
      for (const result of results) {
        expect(await result.json()).toEqual({ state: 'running' });
      }
      expect(start).toHaveBeenCalledTimes(1);

      state = 'succeeded';
      expect(await (await fetch(url, { headers })).json()).toEqual({
        state: 'succeeded',
      });
    } finally {
      await stopImporterServer(server, coordinator);
    }
  });
});
