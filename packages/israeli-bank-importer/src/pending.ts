import { createHash } from 'node:crypto';

import type { PendingRecord, SourceTransactionWithContext } from './types.js';

function normalizeDescription(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('he-IL')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function sourceIdentifier(
  context: SourceTransactionWithContext,
): string | undefined {
  const identifier = context.transaction.identifier;
  return identifier == null ? undefined : String(identifier);
}

export function pendingFingerprint(
  context: SourceTransactionWithContext,
  occurrence = 0,
): string {
  const transaction = context.transaction;
  const rawMerchantId = transaction.rawTransaction?.merchantID;
  const identity = {
    companyId: context.companyId,
    sourceAccountNumber: context.sourceAccountNumber,
    identifier: sourceIdentifier(context),
    merchantId: typeof rawMerchantId === 'string' ? rawMerchantId : undefined,
    date: transaction.date.slice(0, 10),
    originalAmount: transaction.originalAmount,
    originalCurrency: transaction.originalCurrency,
    description: normalizeDescription(transaction.description),
    occurrence,
  };
  const digest = createHash('sha256')
    .update(JSON.stringify(identity))
    .digest('hex')
    .slice(0, 24);
  return `pending:${context.companyId}:${context.sourceAccountNumber}:${digest}`;
}

export function completedImportedId(
  context: SourceTransactionWithContext,
  occurrence = 0,
): string {
  const transaction = context.transaction;
  const identity =
    sourceIdentifier(context) ??
    [
      transaction.date.slice(0, 10),
      transaction.originalAmount,
      transaction.originalCurrency,
      normalizeDescription(transaction.description),
      ...(occurrence > 0 ? [occurrence] : []),
    ].join(':');
  return `israeli-importer:${context.companyId}:${context.sourceAccountNumber}:${identity}`;
}

export function findPendingMatch(
  context: SourceTransactionWithContext,
  records: PendingRecord[],
): PendingRecord | undefined {
  const identifier = sourceIdentifier(context);
  if (!identifier) {
    return undefined;
  }

  const matches = records.filter(
    record =>
      record.companyId === context.companyId &&
      record.sourceAccountNumber === context.sourceAccountNumber &&
      record.actualAccountId === context.actualAccountId &&
      record.sourceIdentifier === identifier,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function isPastGracePeriod(
  record: PendingRecord,
  now: Date,
  graceDays: number,
): boolean {
  return (
    now.getTime() - new Date(record.lastSeenAt).getTime() >=
    graceDays * 86_400_000
  );
}
