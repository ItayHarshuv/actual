import type { TransactionEntity } from '../types/models';

export function getTransferCurrency(
  transaction: Pick<
    TransactionEntity,
    | 'original_amount'
    | 'original_currency'
    | 'exchange_rate'
    | 'exchange_rate_date'
  >,
) {
  return {
    original_amount:
      transaction.original_amount == null ? null : -transaction.original_amount,
    original_currency: transaction.original_currency ?? null,
    exchange_rate: transaction.exchange_rate ?? null,
    exchange_rate_date: transaction.exchange_rate_date ?? null,
  };
}

export function validForTransfer(
  fromTransaction: TransactionEntity,
  toTransaction: TransactionEntity,
) {
  if (
    // not already a transfer
    [fromTransaction, toTransaction].every(tran => tran.transfer_id == null) &&
    fromTransaction.account !== toTransaction.account && // belong to different accounts
    fromTransaction.amount + toTransaction.amount === 0 // amount must zero each other out
  ) {
    return true;
  }
  return false;
}
