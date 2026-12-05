import { createHash } from 'node:crypto';

import * as actual from '@actual-app/api';

import type {
  ImportTransactionEntity,
  TransactionEntity,
} from '@actual-app/core/types/models';

import { matchByBankAmount } from './amount-match.js';
import { parseImportFromDate } from './import-from-date.js';
import { readN26Transactions } from './n26-source.js';
import type { N26Config } from './types.js';

type N26ImportRow = ImportTransactionEntity & {
  exchange_rate: string;
  exchange_rate_date: string;
};

export async function importN26(config: N26Config, globalDryRun: boolean) {
  const [{ data: accounts }, { data: preferences }] = await Promise.all([
    actual.aqlQuery(
      actual
        .q('accounts')
        .filter({ id: config.actualAccountId })
        .select(['currency', 'closed']),
    ),
    actual.aqlQuery(
      actual
        .q('preferences')
        .filter({ id: 'defaultCurrencyCode' })
        .select(['value']),
    ),
  ]);
  if (accounts[0]?.currency !== 'EUR' || accounts[0].closed) {
    throw new Error(
      'N26 requires an open Actual account with EUR as its account currency',
    );
  }
  if (preferences[0]?.value !== 'ILS') {
    throw new Error('N26 requires ILS as the Actual budget currency');
  }

  const { transactions } = await readN26Transactions(config);
  const prefix = `n26:${config.source.kind}:`;
  const alternatePrefix =
    config.source.kind === 'csv' ? 'n26:enable-banking:' : 'n26:csv:';
  const latestDate = transactions.reduce(
    (latest, row) => (row.date > latest ? row.date : latest),
    config.importFromDate,
  );
  const existing: TransactionEntity[] =
    transactions.length > 0
      ? await actual.getTransactions(config.actualAccountId, '', '')
      : [];
  const knownIds = new Set<string>();
  for (const { imported_id: id, date } of existing) {
    if (typeof id !== 'string') {
      continue;
    }
    if (
      id.startsWith(alternatePrefix) &&
      date >= config.importFromDate &&
      date <= latestDate
    ) {
      throw new Error(
        'N26 CSV and Enable Banking imports overlap. Choose a cutover after the last import from the other source.',
      );
    }
    knownIds.add(id);
  }

  const dryRun = globalDryRun || config.dryRun;
  const rates = new Map<string, { date: string; rate: number } | undefined>();
  const rows: N26ImportRow[] = [];
  const bankAmounts = transactions.map(transaction => ({
    date: transaction.date,
    amount: transaction.euroCents,
    currency: 'EUR',
  }));
  const candidates = existing.filter(transaction => !transaction.imported_id);
  let deferred = 0;
  let updated = 0;
  let requiresReview = 0;
  const reviewTransactionIds = new Set<string>();
  for (const [index, transaction] of transactions.entries()) {
    const id = createHash('sha256')
      .update(JSON.stringify([config.actualAccountId, transaction.id]))
      .digest('hex');
    const importedId = `${prefix}${id}`;
    if (knownIds.has(importedId)) {
      continue;
    }

    const match = matchByBankAmount(
      bankAmounts[index],
      bankAmounts,
      candidates,
      3,
      config.importFromDate,
    );
    if (match.kind === 'review') {
      requiresReview++;
      for (const candidate of match.candidates) {
        reviewTransactionIds.add(candidate.id);
      }
      continue;
    }

    if (!rates.has(transaction.date)) {
      try {
        const rate = await actual.getExchangeRate({
          source: 'EUR',
          target: 'ILS',
          provider: 'bank-of-israel',
          date: transaction.date,
        });
        // The API can fall back to a cached latest rate after a failed lookup.
        if (
          parseImportFromDate(rate.date) &&
          rate.date <= transaction.date &&
          (!rate.isCached || rate.date === transaction.date) &&
          Number.isFinite(rate.rate) &&
          rate.rate > 0
        ) {
          rates.set(transaction.date, rate);
        }
      } catch {
        // Deferred rows are fetched again on the next run.
      }
      if (!rates.has(transaction.date)) {
        rates.set(transaction.date, undefined);
      }
    }
    const rate = rates.get(transaction.date);
    if (!rate) {
      deferred++;
      continue;
    }
    const ilsAgorot =
      Math.sign(transaction.euroCents) *
      Math.round(Math.abs(transaction.euroCents) * rate.rate);
    if (!Number.isSafeInteger(ilsAgorot)) {
      throw new Error('N26 conversion produced an out-of-range ILS amount');
    }

    const fields = {
      date: transaction.date,
      imported_id: importedId,
      amount: ilsAgorot,
      original_amount: transaction.euroCents,
      original_currency: 'EUR',
      exchange_rate: String(rate.rate),
      exchange_rate_date: rate.date,
      cleared: true,
    };
    if (match.kind === 'match') {
      if (!dryRun) {
        await actual.updateTransaction(match.transaction.id, {
          ...fields,
          ...(transaction.payee ? { imported_payee: transaction.payee } : {}),
        });
      }
      updated++;
      continue;
    }

    rows.push({
      ...fields,
      account: config.actualAccountId,
      payee_name: transaction.payee,
      notes: transaction.notes,
    });
  }

  if (rows.length === 0) {
    return {
      dryRun,
      fetched: transactions.length,
      eligible: updated,
      added: 0,
      updated,
      deferred,
      requiresReview,
      reviewTransactionIds: [...reviewTransactionIds],
    };
  }

  const options = {
    defaultCleared: true,
    dryRun,
    reimportDeleted: false,
    matchByImportedIdOnly: true,
  };
  const result = await actual.importTransactions(
    config.actualAccountId,
    rows,
    options,
  );
  if (result.errors.length > 0) {
    throw new Error('Actual rejected the N26 transaction import');
  }
  return {
    dryRun,
    fetched: transactions.length,
    eligible: rows.length + updated,
    added: result.added.length,
    updated: result.updated.length + updated,
    deferred,
    requiresReview,
    reviewTransactionIds: [...reviewTransactionIds],
  };
}
