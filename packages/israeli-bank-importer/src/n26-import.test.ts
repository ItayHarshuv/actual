import * as actual from '@actual-app/api';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { importN26 } from './n26-import.js';
import { parseN26Csv, readN26Transactions } from './n26-source.js';
import type { N26Config } from './types.js';

vi.mock('@actual-app/api', () => ({
  aqlQuery: vi.fn(),
  q: () => ({ filter: () => ({ select: () => ({}) }) }),
  getExchangeRate: vi.fn(),
  importTransactions: vi.fn(),
}));

vi.mock(import('./n26-source.js'), async importOriginal => ({
  ...(await importOriginal()),
  readN26Transactions: vi.fn(),
}));

const config: N26Config = {
  actualAccountId: 'test-account',
  importFromDate: '2026-11-01',
  dryRun: false,
  source: { kind: 'csv', file: 'test.csv' },
};

describe('N26 importer', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(actual.aqlQuery)
      .mockResolvedValueOnce({ data: [{ currency: 'EUR', closed: false }] })
      .mockResolvedValueOnce({ data: [{ value: 'ILS' }] });
    vi.mocked(readN26Transactions).mockResolvedValue({
      transactions: [
        { id: 'purchase', date: '2026-11-07', euroCents: -123 },
        { id: 'refund', date: '2026-11-07', euroCents: 123 },
        { id: 'deferred', date: '2026-11-08', euroCents: -500 },
      ],
    });
    vi.mocked(actual.getExchangeRate)
      .mockResolvedValueOnce({
        source: 'EUR',
        target: 'ILS',
        date: '2026-11-06',
        rate: 4,
        isCached: false,
      })
      .mockRejectedValueOnce(new Error('FX unavailable'));
    vi.mocked(actual.importTransactions).mockResolvedValue({
      added: ['purchase', 'refund'],
      updated: [],
      updatedPreview: [],
      errors: [],
    });
  });

  it('imports signed amounts with the rate date and defers unavailable conversions', async () => {
    vi.mocked(actual.aqlQuery).mockResolvedValueOnce({ data: [] });
    await expect(importN26(config, false)).resolves.toMatchObject({
      added: 2,
      deferred: 1,
    });
    expect(actual.getExchangeRate).toHaveBeenCalledTimes(2);
    const [purchase, refund] = vi.mocked(actual.importTransactions).mock
      .calls[0][1];
    expect(purchase).toMatchObject({
      amount: -492,
      original_amount: -123,
      original_currency: 'EUR',
      exchange_rate: '4',
      exchange_rate_date: '2026-11-06',
      cleared: true,
    });
    expect(refund).toMatchObject({ amount: 492, original_amount: 123 });
    expect(refund.imported_id).not.toBe(purchase.imported_id);
  });

  it('uses existing IDs to skip FX lookups on reimport', async () => {
    vi.mocked(actual.aqlQuery).mockResolvedValueOnce({ data: [] });
    await importN26(config, false);
    const rows = vi.mocked(actual.importTransactions).mock.calls[0][1];
    vi.clearAllMocks();
    vi.mocked(actual.aqlQuery)
      .mockResolvedValueOnce({ data: [{ currency: 'EUR', closed: false }] })
      .mockResolvedValueOnce({ data: [{ value: 'ILS' }] })
      .mockResolvedValueOnce({
        data: rows.map(row => ({ imported_id: row.imported_id })),
      });
    vi.mocked(actual.getExchangeRate).mockRejectedValueOnce(
      new Error('FX unavailable'),
    );
    await expect(importN26(config, false)).resolves.toMatchObject({
      added: 0,
      deferred: 1,
    });
    expect(actual.getExchangeRate).toHaveBeenCalledTimes(1);
    expect(actual.importTransactions).not.toHaveBeenCalled();
  });

  it('uses Actual preview when N26 dry run is enabled', async () => {
    vi.mocked(actual.aqlQuery).mockResolvedValueOnce({ data: [] });
    await importN26({ ...config, dryRun: true }, false);
    expect(actual.importTransactions).toHaveBeenCalledWith(
      config.actualAccountId,
      expect.any(Array),
      expect.objectContaining({ dryRun: true, matchByImportedIdOnly: true }),
    );
  });

  it('refuses to import overlapping CSV and API history', async () => {
    vi.mocked(actual.aqlQuery).mockResolvedValueOnce({
      data: [{ imported_id: 'n26:enable-banking:existing' }],
    });
    await expect(importN26(config, false)).rejects.toThrow('overlap');
    expect(actual.importTransactions).not.toHaveBeenCalled();
  });
});

describe('N26 activity export', () => {
  it('keeps identical purchases distinct and disregards N26 category edits for identity', () => {
    const header = 'Date,Payee,Amount (EUR),Payment reference,Category';
    const row = '2026-11-07,"Coffee, Ltd.",-12.34,"Card purchase",Food';
    const rows = parseN26Csv([header, row, row].join('\n'));
    expect(rows[0]).toMatchObject({ euroCents: -1234, payee: 'Coffee, Ltd.' });
    expect(rows[0].id).not.toEqual(rows[1].id);
    const reexported = parseN26Csv(
      [header, row.replace('Food', 'Other'), row].join('\n'),
    );
    expect(reexported.map(item => item.id)).toEqual(rows.map(item => item.id));
  });
});
