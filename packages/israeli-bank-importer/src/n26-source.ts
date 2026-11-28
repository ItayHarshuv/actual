import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { parse } from 'csv-parse/sync';

import { createEnableBankingClient } from './enable-banking.js';
import { parseImportFromDate } from './import-from-date.js';
import type { N26Config } from './types.js';

export type N26Transaction = {
  id: string;
  date: string;
  euroCents: number;
  payee?: string;
  notes?: string;
};

function toEuroCents(amount: string): number {
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(amount)) {
    throw new Error('N26 returned an invalid EUR amount');
  }
  const cents = Math.round(Number(amount) * 100);
  if (!Number.isSafeInteger(cents)) {
    throw new Error('N26 returned an out-of-range EUR amount');
  }
  return cents;
}

type EnableBankingTransaction = {
  status?: string;
  entry_reference?: string | null;
  booking_date?: string | null;
  credit_debit_indicator?: string;
  transaction_amount?: { currency: string; amount: string };
  creditor?: { name?: string };
  debtor?: { name?: string };
  remittance_information?: string[];
  note?: string;
};

export async function readN26Transactions(
  config: N26Config,
): Promise<{ transactions: N26Transaction[]; hasEurBalance?: boolean }> {
  if (config.source.kind === 'csv') {
    return {
      transactions: parseN26Csv(
        await readFile(config.source.file, 'utf8'),
      ).filter(row => row.date >= config.importFromDate),
    };
  }

  const request = createEnableBankingClient(config.source.credentials);
  const basePath = `/accounts/${encodeURIComponent(config.source.accountUid)}`;
  const balanceResponse = (await request(`${basePath}/balances`)) as {
    balances?: Array<{ balance_amount?: { currency?: string } }>;
  };
  if (
    !balanceResponse.balances?.some(
      balance => balance.balance_amount?.currency === 'EUR',
    )
  ) {
    throw new Error('Enable Banking did not return an EUR balance for N26');
  }

  const transactions = new Map<string, N26Transaction>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({
      date_from: config.importFromDate,
      transaction_status: 'BOOK',
    });
    if (cursor) {
      query.set('continuation_key', cursor);
    }
    const page = (await request(`${basePath}/transactions?${query}`)) as {
      transactions?: EnableBankingTransaction[];
      continuation_key?: string | null;
    };
    if (!Array.isArray(page.transactions)) {
      throw new Error('Enable Banking did not return an N26 transaction list');
    }
    for (const row of page.transactions) {
      if (row.status !== 'BOOK') {
        continue;
      }
      const date = parseImportFromDate(row.booking_date ?? undefined);
      if (!date) {
        throw new Error('A booked N26 transaction is missing its booking date');
      }
      if (date < config.importFromDate) {
        continue;
      }
      const id = row.entry_reference?.trim();
      if (!id || row.transaction_amount?.currency !== 'EUR') {
        throw new Error(
          'A booked N26 transaction is missing a stable ID or EUR amount',
        );
      }
      const debit = row.credit_debit_indicator === 'DBIT';
      if (!debit && row.credit_debit_indicator !== 'CRDT') {
        throw new Error(
          'A booked N26 transaction is missing its debit or credit direction',
        );
      }
      const euroCents =
        Math.abs(toEuroCents(row.transaction_amount.amount)) * (debit ? -1 : 1);
      const existing = transactions.get(id);
      if (
        existing &&
        (existing.date !== date || existing.euroCents !== euroCents)
      ) {
        throw new Error(
          'Enable Banking returned conflicting N26 transactions with the same ID',
        );
      }
      transactions.set(id, {
        id,
        date,
        euroCents,
        payee: debit ? row.creditor?.name : row.debtor?.name,
        notes: row.remittance_information?.join('\n') || row.note,
      });
    }
    cursor = page.continuation_key || undefined;
    if (cursor) {
      if (seenCursors.has(cursor)) {
        throw new Error('Enable Banking repeated its N26 pagination cursor');
      }
      seenCursors.add(cursor);
    }
  } while (cursor);
  return { transactions: [...transactions.values()], hasEurBalance: true };
}

export function parseN26Csv(csv: string): N26Transaction[] {
  const occurrences = new Map<string, number>();
  const rows = parse(csv, {
    bom: true,
    columns(headers: string[]) {
      const normalized = headers.map(header => header.trim());
      if (
        !['Date', 'Payee', 'Amount (EUR)'].every(header =>
          normalized.includes(header),
        )
      ) {
        throw new Error(
          'Expected an English N26 activity CSV with Date, Payee and Amount (EUR)',
        );
      }
      return normalized;
    },
    skip_empty_lines: true,
    trim: true,
  }) as Array<Record<string, string>>;

  return rows.map(row => {
    const date = parseImportFromDate(row.Date);
    if (!date) {
      throw new Error('An N26 CSV transaction is missing its date');
    }
    const euroCents = toEuroCents(row['Amount (EUR)']);
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          date,
          euroCents,
          row.Payee,
          row['Account number'],
          row['Transaction type'],
          row['Payment reference'],
        ]),
      )
      .digest('hex');
    const occurrence = (occurrences.get(fingerprint) ?? 0) + 1;
    occurrences.set(fingerprint, occurrence);
    return {
      id: `${fingerprint}:${occurrence}`,
      date,
      euroCents,
      payee: row.Payee,
      notes: row['Payment reference'],
    };
  });
}
