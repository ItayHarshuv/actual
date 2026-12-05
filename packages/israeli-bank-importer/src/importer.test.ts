import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import * as actual from '@actual-app/api';
import { CompanyTypes } from '@tomerh2001/israeli-bank-scrapers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runImport } from './importer.js';
import type { ImporterConfig, SourceTransaction } from './types.js';

const scrape = vi.hoisted(() => vi.fn());

vi.mock('@actual-app/api', () => ({
  downloadBudget: vi.fn(),
  exchangeRateCurrencies: ['EUR'],
  getAccounts: vi.fn(),
  getTransactions: vi.fn(),
  importTransactions: vi.fn(),
  init: vi.fn(),
  shutdown: vi.fn(),
  sync: vi.fn(),
  updateTransaction: vi.fn(),
  utils: { amountToInteger: (amount: number) => Math.round(amount * 100) },
}));

vi.mock(import('@tomerh2001/israeli-bank-scrapers'), async importOriginal => ({
  ...(await importOriginal()),
  createScraper: () => ({ scrape, onProgress: vi.fn() }),
}));

function bankTransaction(
  overrides: Partial<SourceTransaction> = {},
): SourceTransaction {
  return {
    type: 'normal',
    identifier: 'posting-reference',
    date: '2026-11-07T10:00:00.000Z',
    processedDate: '2026-11-07T10:00:00.000Z',
    originalAmount: -25,
    originalCurrency: 'EUR',
    chargedAmount: -100,
    chargedCurrency: 'ILS',
    description: 'Posted merchant',
    status: 'completed',
    ...overrides,
  };
}

function bankFeed(transactions: SourceTransaction[]) {
  scrape.mockResolvedValue({
    success: true,
    accounts: [{ accountNumber: 'bank-account', txns: transactions }],
  });
}

describe('bank import reconciliation', () => {
  let config: ImporterConfig;

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const storageDir = await mkdtemp(
      path.join(tmpdir(), 'actual-bank-import-'),
    );
    config = {
      actual: { serverURL: 'https://example.test', syncId: 'budget' },
      banks: [
        {
          companyId: CompanyTypes.hapoalim,
          credentials: { userCode: 'test', password: 'test' },
          targets: [
            { actualAccountId: 'account', sourceAccountNumbers: 'all' },
          ],
        },
      ],
      timezone: 'Europe/Vienna',
      storageDir,
      pendingGraceDays: 7,
      dryRun: false,
    };
    vi.mocked(actual.getAccounts).mockResolvedValue([{ id: 'account' }]);
    vi.mocked(actual.getTransactions).mockResolvedValue([
      {
        id: 'existing',
        account: 'account',
        date: '2026-11-05',
        amount: -9900,
        original_amount: -2500,
        original_currency: 'EUR',
        imported_id: 'pending:hapoalim:bank-account:old-reference',
        payee: 'my-payee',
        notes: 'my notes',
      },
    ]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(config.storageDir, { recursive: true, force: true });
  });

  it('settles an existing row when the bank changes its ID and description', async () => {
    bankFeed([bankTransaction()]);
    await runImport(config, async () => '');
    expect(actual.importTransactions).not.toHaveBeenCalled();
    expect(actual.updateTransaction).toHaveBeenCalledWith('existing', {
      date: '2026-11-07',
      amount: -10000,
      original_amount: -2500,
      original_currency: 'EUR',
      exchange_rate: null,
      exchange_rate_date: null,
      imported_id: 'israeli-importer:hapoalim:bank-account:posting-reference',
      imported_payee: 'Posted merchant',
      cleared: true,
    });
  });

  it('counts an equal charge outside the latest ten Hapoalim rows', async () => {
    const newest = Array.from({ length: 9 }, (_, index) =>
      bankTransaction({
        identifier: `new-${index}`,
        date: '2026-11-08T10:00:00.000Z',
        originalAmount: -100 - index,
      }),
    );
    bankFeed([
      ...newest,
      bankTransaction(),
      bankTransaction({
        identifier: 'earlier',
        date: '2026-11-05T10:00:00.000Z',
      }),
    ]);
    vi.mocked(actual.importTransactions).mockResolvedValue({
      added: ['new'],
      updated: [],
      updatedPreview: [],
      errors: [],
    });
    await runImport(config, async () => '');
    expect(actual.updateTransaction).not.toHaveBeenCalled();
    expect(actual.importTransactions).toHaveBeenCalledTimes(9);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('bank_match_requires_review'),
    );
  });
});
