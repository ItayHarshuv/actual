import * as actual from '@actual-app/api';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { importN26 } from './n26-import.js';
import { parseN26Csv, readN26Transactions } from './n26-source.js';
import type { N26Config } from './types.js';

vi.mock('@actual-app/api', () => ({
  aqlQuery: vi.fn(),
  exchangeRateCurrencies: ['EUR'],
  q: () => ({ filter: () => ({ select: () => ({}) }) }),
  getExchangeRate: vi.fn(),
  getTransactions: vi.fn(),
  updateTransaction: vi.fn(),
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
    vi.mocked(actual.getTransactions).mockResolvedValue([]);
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
    await importN26(config, false);
    const rows = vi.mocked(actual.importTransactions).mock.calls[0][1];
    vi.clearAllMocks();
    vi.mocked(actual.aqlQuery)
      .mockResolvedValueOnce({ data: [{ currency: 'EUR', closed: false }] })
      .mockResolvedValueOnce({ data: [{ value: 'ILS' }] });
    vi.mocked(actual.getTransactions).mockResolvedValue(
      rows.map(row => ({
        id: 'existing',
        account: config.actualAccountId,
        date: row.date,
        amount: row.amount,
        imported_id: row.imported_id,
      })),
    );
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
    await importN26({ ...config, dryRun: true }, false);
    expect(actual.importTransactions).toHaveBeenCalledWith(
      config.actualAccountId,
      expect.any(Array),
      expect.objectContaining({ dryRun: true, matchByImportedIdOnly: true }),
    );
  });

  const manualPurchase = {
    id: 'existing',
    account: config.actualAccountId,
    date: '2026-11-06',
    amount: -480,
    original_amount: -123,
    original_currency: 'EUR',
    payee: 'my-payee',
    notes: 'my notes',
  };

  it.each([false, true])(
    'matches original EUR on the existing row with dry run %s',
    async dryRun => {
      vi.mocked(readN26Transactions).mockResolvedValue({
        transactions: [
          {
            id: 'purchase',
            date: '2026-11-07',
            euroCents: -123,
            payee: 'Bank payee',
          },
        ],
      });
      vi.mocked(actual.getTransactions).mockResolvedValue([manualPurchase]);
      await expect(importN26(config, dryRun)).resolves.toMatchObject({
        added: 0,
        updated: 1,
        requiresReview: 0,
      });
      expect(actual.importTransactions).not.toHaveBeenCalled();
      if (dryRun) {
        expect(actual.updateTransaction).not.toHaveBeenCalled();
      } else {
        expect(actual.updateTransaction).toHaveBeenCalledWith('existing', {
          date: '2026-11-07',
          amount: -492,
          original_amount: -123,
          original_currency: 'EUR',
          exchange_rate: '4',
          exchange_rate_date: '2026-11-06',
          cleared: true,
          imported_id: expect.stringMatching(/^n26:csv:/),
          imported_payee: 'Bank payee',
        });
      }
    },
  );

  it.each(['2026-11-07', '2026-11-10'])(
    'flags two bank charges that could both claim the same Actual row, with the second on %s',
    async secondDate => {
      vi.mocked(readN26Transactions).mockResolvedValue({
        transactions: [
          { id: 'purchase-1', date: '2026-11-04', euroCents: -123 },
          { id: 'purchase-2', date: secondDate, euroCents: -123 },
        ],
      });
      vi.mocked(actual.getTransactions).mockResolvedValue([
        { ...manualPurchase, date: '2026-11-07' },
      ]);
      await expect(importN26(config, false)).resolves.toMatchObject({
        added: 0,
        updated: 0,
        requiresReview: 2,
      });
      expect(actual.updateTransaction).not.toHaveBeenCalled();
      expect(actual.importTransactions).not.toHaveBeenCalled();
    },
  );

  it('refuses to import overlapping CSV and API history', async () => {
    vi.mocked(actual.getTransactions).mockResolvedValue([
      {
        id: 'existing',
        account: config.actualAccountId,
        date: '2026-11-07',
        amount: -492,
        imported_id: 'n26:enable-banking:existing',
      },
    ]);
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
