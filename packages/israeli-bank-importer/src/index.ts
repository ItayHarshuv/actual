import process from 'node:process';

import cron from 'node-cron';

import { loadConfig } from './config.js';
import { runImport } from './importer.js';
import { authorizeN26, probeN26 } from './n26-setup.js';
import {
  OtpCoordinator,
  startImporterServer,
  stopImporterServer,
} from './otp.js';

const otpCoordinator = new OtpCoordinator();
const otpSubmissionToken = process.env.OTP_SUBMISSION_TOKEN;
let importStatus: 'idle' | 'running' | 'succeeded' | 'failed' = 'idle';

async function retrieveOtpCode(): Promise<string> {
  if (!otpSubmissionToken) {
    throw new Error(
      'Hapoalim requested SMS approval, but OTP_SUBMISSION_TOKEN is not configured',
    );
  }
  return otpCoordinator.waitForCode();
}

async function safeRun(config: ReturnType<typeof loadConfig>): Promise<void> {
  if (importStatus === 'running') {
    console.warn(
      'Skipping importer run because the previous run is still active',
    );
    return;
  }

  importStatus = 'running';
  try {
    await runImport(config, retrieveOtpCode);
    importStatus = 'succeeded';
  } catch (error) {
    importStatus = 'failed';
    console.error('Israeli bank import failed', error);
  }
}

async function main(): Promise<void> {
  const [command, country, redirectUrl] = process.argv.slice(2);
  if (command === '--probe-n26') {
    await probeN26();
    return;
  }
  if (command === '--authorize-n26') {
    if (!country || !redirectUrl) {
      throw new Error(
        'Usage: --authorize-n26 COUNTRY REGISTERED_HTTPS_REDIRECT_URL',
      );
    }
    await authorizeN26(country, redirectUrl);
    return;
  }

  const config = loadConfig();
  if (config.schedule && !cron.validate(config.schedule)) {
    throw new Error(`Invalid SCHEDULE: ${config.schedule}`);
  }

  const syncToken = process.env.BANK_IMPORTER_SYNC_TOKEN;
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('PORT must be a valid TCP port');
  }
  const server =
    otpSubmissionToken || syncToken
      ? await startImporterServer(
          otpCoordinator,
          otpSubmissionToken,
          port,
          syncToken
            ? {
                token: syncToken,
                syncId: config.actual.syncId,
                getStatus: () => importStatus,
                start: () => void safeRun(config),
              }
            : undefined,
        )
      : undefined;

  await safeRun(config);

  if (config.schedule) {
    cron.schedule(config.schedule, () => safeRun(config), {
      timezone: config.timezone,
      noOverlap: true,
    });
    console.log(
      `Israeli bank importer scheduled with "${config.schedule}" in ${config.timezone}`,
    );
  } else if (!syncToken) {
    if (server) {
      await stopImporterServer(server, otpCoordinator);
    }
    process.exitCode = 0;
  }
}

void main().catch(error => {
  console.error(
    error instanceof Error ? error.message : 'Importer startup failed',
  );
  process.exitCode = 1;
});
