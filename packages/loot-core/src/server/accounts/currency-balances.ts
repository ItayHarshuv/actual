import { logger } from '../../platform/server/log';
import { exchangeRateCurrencies } from '../../shared/currencies';
import type { AccountEntity } from '../../types/models';
import * as db from '../db';
import { getExchangeRate } from '../preferences/app';

export type CurrencyBalance = {
  nativeBalance: number;
  carryingBalance: number;
  hasMissingRate: boolean;
};

export async function getAccountCurrencyBalances(accountId?: string) {
  const preference = await db.first<Pick<db.DbPreference, 'value'>>(
    "SELECT value FROM preferences WHERE id = 'defaultCurrencyCode'",
  );
  const defaultCurrency = exchangeRateCurrencies.find(
    currency => currency === preference?.value,
  );
  // The budget amount is denominated in the budget currency. A transfer can
  // have a different original currency than the account it appears in.
  const rows = await db.all<{
    id: string;
    native_balance: number | null;
    carrying_balance: number | null;
  }>(
    `SELECT a.id,
            SUM(CASE
                  WHEN t.original_currency = a.currency
                       AND t.original_amount IS NOT NULL THEN t.original_amount
                  WHEN t.original_currency IS NULL OR t.original_currency = a.currency THEN t.amount
                  ELSE 0
                END) AS native_balance,
            SUM(CASE
                  WHEN t.original_currency IS NULL OR t.original_currency = a.currency THEN t.amount
                  ELSE 0
                END) AS carrying_balance
       FROM accounts a
       LEFT JOIN transactions t
         ON t.acct = a.id AND t.tombstone = 0 AND t.isParent = 0
            AND t.is_currency_revaluation = 0
            AND NOT (? <> '' AND t.transferred_id IS NOT NULL
                     AND COALESCE(t.original_currency, ?) <> a.currency)
      WHERE a.tombstone = 0 AND a.currency IS NOT NULL
        ${accountId ? 'AND a.id = ?' : ''}
      GROUP BY a.id`,
    [
      defaultCurrency ?? '',
      defaultCurrency ?? '',
      ...(accountId ? [accountId] : []),
    ],
  );
  const balances = new Map<string, CurrencyBalance>(
    rows.map(row => [
      row.id,
      {
        nativeBalance: row.native_balance ?? 0,
        carryingBalance: row.carrying_balance ?? 0,
        hasMissingRate: false,
      },
    ]),
  );

  if (!defaultCurrency) {
    return balances;
  }

  const transfers = await db.all<{
    account: string;
    currency: string;
    provider: AccountEntity['exchange_rate_provider'];
    date: number;
    amount: number;
  }>(
    `SELECT a.id AS account, a.currency, a.exchange_rate_provider AS provider,
            t.date, t.amount
       FROM transactions t
       JOIN accounts a ON a.id = t.acct
      WHERE a.tombstone = 0 AND a.currency IS NOT NULL
        AND t.tombstone = 0 AND t.isParent = 0 AND t.is_currency_revaluation = 0
        AND t.transferred_id IS NOT NULL
        AND COALESCE(t.original_currency, ?) <> a.currency
        ${accountId ? 'AND a.id = ?' : ''}`,
    [defaultCurrency, ...(accountId ? [accountId] : [])],
  );
  const rates = new Map<string, number | null>();
  for (const transfer of transfers) {
    const balance = balances.get(transfer.account);
    if (!balance) {
      continue;
    }
    const date = db.fromDateRepr(transfer.date);
    const provider = transfer.provider ?? 'frankfurter';
    const key = `${provider}:${transfer.currency}:${date}`;
    if (!rates.has(key)) {
      try {
        const { rate } = await getExchangeRate({
          source: transfer.currency,
          target: defaultCurrency,
          date,
          provider,
          preferCached: true,
        });
        rates.set(key, rate);
      } catch (error) {
        logger.warn('Unable to convert transfer to account currency', {
          accountId: transfer.account,
          date,
          error,
        });
        rates.set(key, null);
      }
    }
    const rate = rates.get(key);
    if (!rate) {
      balance.hasMissingRate = true;
      continue;
    }
    balance.nativeBalance +=
      Math.sign(transfer.amount) * Math.round(Math.abs(transfer.amount) / rate);
    balance.carryingBalance += transfer.amount;
  }
  return balances;
}
