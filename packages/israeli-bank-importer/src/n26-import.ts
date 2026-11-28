import { createHash } from 'node:crypto';

import * as actual from '@actual-app/api';

import type { ImportTransactionEntity } from '@actual-app/core/types/models';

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
  const { data: importedIds } = await actual.aqlQuery(
    actual
      .q('transactions')
      .filter({
        account: config.actualAccountId,
        $and: [
          { date: { $gte: config.importFromDate } },
          { date: { $lte: latestDate } },
        ],
      })
      .select(['imported_id']),
  );
  const knownIds = new Set<string>();
  for (const { imported_id: id } of importedIds) {
    if (typeof id !== 'string') {
      continue;
    }
    if (id.startsWith(alternatePrefix)) {
      throw new Error(
        'N26 CSV and Enable Banking imports overlap. Choose a cutover after the last import from the other source.',
      );
    }
    knownIds.add(id);
  }

  const dryRun = globalDryRun || config.dryRun;
  const rates = new Map<string, { date: string; rate: number } | undefined>();
  const rows: N26ImportRow[] = [];
  let deferred = 0;
  for (const transaction of transactions) {
    const id = createHash('sha256')
      .update(JSON.stringify([config.actualAccountId, transaction.id]))
      .digest('hex');
    const importedId = `${prefix}${id}`;
    if (knownIds.has(importedId)) {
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

    rows.push({
      account: config.actualAccountId,
      date: transaction.date,
      imported_id: importedId,
      amount: ilsAgorot,
      original_amount: transaction.euroCents,
      original_currency: 'EUR',
      exchange_rate: String(rate.rate),
      exchange_rate_date: rate.date,
      payee_name: transaction.payee,
      notes: transaction.notes,
      cleared: true,
    });
  }

  if (rows.length === 0) {
    return {
      dryRun,
      fetched: transactions.length,
      eligible: 0,
      added: 0,
      updated: 0,
      deferred,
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
    eligible: rows.length,
    added: result.added.length,
    updated: result.updated.length,
    deferred,
  };
}
