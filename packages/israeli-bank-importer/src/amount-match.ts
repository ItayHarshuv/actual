import type { TransactionEntity } from '@actual-app/core/types/models';

import { normalizeCurrency } from './currency.js';

export type BankAmount = {
  date: string;
  amount: number;
  currency: string;
};

function isSameBankAmount(
  incoming: BankAmount,
  candidate: BankAmount,
  windowDays: number,
): boolean {
  return (
    Number.isSafeInteger(incoming.amount) &&
    incoming.amount === candidate.amount &&
    incoming.currency === candidate.currency &&
    Math.abs(Date.parse(incoming.date) - Date.parse(candidate.date)) <=
      windowDays * 86_400_000
  );
}

export function canUpdateBankMatch(transaction: TransactionEntity): boolean {
  return (
    !transaction.cleared &&
    !transaction.reconciled &&
    !transaction.transfer_id &&
    !transaction.is_parent &&
    !transaction.is_child &&
    !transaction.starting_balance_flag &&
    !transaction.is_currency_revaluation
  );
}

export function actualBankAmount(transaction: TransactionEntity): BankAmount {
  if (transaction.original_amount != null && transaction.original_currency) {
    return {
      date: transaction.date,
      amount: transaction.original_amount,
      currency: normalizeCurrency(transaction.original_currency),
    };
  }

  return {
    date: transaction.date,
    amount: transaction.amount,
    currency: 'ILS',
  };
}

export function matchByBankAmount(
  incoming: BankAmount,
  bankAmounts: BankAmount[],
  candidates: TransactionEntity[],
  windowDays: number,
  importFromDate: string | undefined,
  getAmount = actualBankAmount,
):
  | { kind: 'new' }
  | { kind: 'review'; candidates: TransactionEntity[] }
  | { kind: 'match'; transaction: TransactionEntity } {
  const matches = candidates.filter(candidate =>
    isSameBankAmount(incoming, getAmount(candidate), windowDays),
  );
  if (matches.length === 0) {
    return { kind: 'new' };
  }

  const [candidate] = matches;
  const candidateAmount = getAmount(candidate);
  if (
    matches.length !== 1 ||
    !canUpdateBankMatch(candidate) ||
    (importFromDate !== undefined && candidate.date < importFromDate) ||
    bankAmounts.filter(
      other =>
        isSameBankAmount(incoming, other, windowDays) ||
        isSameBankAmount(candidateAmount, other, windowDays),
    ).length !== 1
  ) {
    return { kind: 'review', candidates: matches };
  }

  return { kind: 'match', transaction: candidate };
}
