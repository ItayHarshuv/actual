import path from 'node:path';

import * as actual from '@actual-app/api';
import { CompanyTypes, createScraper } from '@tomerh2001/israeli-bank-scrapers';
import type { ScraperCredentials } from '@tomerh2001/israeli-bank-scrapers';

import type {
  AccountEntity,
  TransactionEntity,
} from '@actual-app/core/types/models';

import {
  actualBankAmount,
  canUpdateBankMatch,
  matchByBankAmount,
} from './amount-match.js';
import type { BankAmount } from './amount-match.js';
import { mapCurrency, normalizeCurrency } from './currency.js';
import {
  toScrapeStartDate,
  transactionsOnOrAfter,
} from './import-from-date.js';
import { importN26 } from './n26-import.js';
import {
  completedImportedId,
  findPendingMatch,
  isPastGracePeriod,
  pendingFingerprint,
  sourceIdentifier,
} from './pending.js';
import { PendingStateStore, prepareStorage } from './state.js';
import { selectTransactionsForImport } from './transaction-limit.js';
import type {
  ImporterConfig,
  ImportTarget,
  PendingRecord,
  SourceTransaction,
  SourceTransactionWithContext,
} from './types.js';

type SourceAccount = {
  accountNumber: string;
  txns: SourceTransaction[];
};

type OtpCodeRetriever = () => Promise<string>;

function log(event: string, details: Record<string, unknown> = {}): void {
  console.log(
    JSON.stringify({ timestamp: new Date().toISOString(), event, ...details }),
  );
}

function selectTarget(
  sourceAccountNumber: string,
  targets: ImportTarget[],
): ImportTarget | undefined {
  const matches = targets.filter(
    target =>
      target.sourceAccountNumbers === 'all' ||
      target.sourceAccountNumbers.includes(sourceAccountNumber),
  );
  if (matches.length > 1) {
    throw new Error(
      `Source account ${sourceAccountNumber} maps to multiple Actual accounts`,
    );
  }
  return matches[0];
}

function toDate(value: string): string {
  return value.slice(0, 10);
}

function sourceBankAmount(transaction: SourceTransaction): BankAmount {
  const currency = normalizeCurrency(transaction.originalCurrency);
  return {
    date: toDate(transaction.date),
    amount: actual.utils.amountToInteger(
      currency === 'ILS'
        ? transaction.chargedAmount
        : transaction.originalAmount,
    ),
    currency,
  };
}

async function buildFields(
  context: SourceTransactionWithContext,
  exchangeRateProvider: 'frankfurter' | 'bank-of-israel',
  importedId: string,
) {
  const currency = await mapCurrency(context.transaction, exchangeRateProvider);
  return {
    date: toDate(context.transaction.date),
    amount: currency.amount,
    original_amount: currency.original_amount ?? null,
    original_currency: currency.original_currency ?? null,
    exchange_rate: currency.exchange_rate ?? null,
    exchange_rate_date: currency.exchange_rate_date ?? null,
    payee_name: context.transaction.description,
    imported_payee: context.transaction.description,
    ...(currency.notes === undefined ? {} : { notes: currency.notes }),
    imported_id: importedId,
    cleared: context.transaction.status === 'completed',
  };
}

type BankImportAccount = {
  bankAmounts: BankAmount[];
  transactions: TransactionEntity[];
  visiblePendingIds: Set<string>;
  records: Record<string, PendingRecord>;
  seenPending: Set<string>;
};

async function importBankTransaction(
  context: SourceTransactionWithContext,
  importedId: string,
  account: BankImportAccount,
  exchangeRateProvider: 'frankfurter' | 'bank-of-israel',
  config: ImporterConfig,
): Promise<void> {
  const isPending = context.transaction.status === 'pending';
  const exact = account.transactions.find(
    transaction => transaction.imported_id === importedId,
  );
  if (exact && !isPending) {
    return;
  }

  const pendingPrefix = `pending:${context.companyId}:${context.sourceAccountNumber}:`;
  const completedPrefix = `israeli-importer:${context.companyId}:${context.sourceAccountNumber}:`;
  const candidates = account.transactions.filter(
    transaction =>
      !transaction.imported_id ||
      (transaction.imported_id.startsWith(pendingPrefix) &&
        (!isPending ||
          !account.visiblePendingIds.has(transaction.imported_id))) ||
      (isPending &&
        transaction.cleared &&
        transaction.imported_id.startsWith(completedPrefix)),
  );
  const pendingRecord = findPendingMatch(
    context,
    Object.values(account.records),
  );
  const direct =
    exact ??
    (pendingRecord &&
      candidates.find(
        transaction => transaction.imported_id === pendingRecord.fingerprint,
      ));
  const match = direct
    ? { kind: 'match' as const, transaction: direct }
    : matchByBankAmount(
        sourceBankAmount(context.transaction),
        account.bankAmounts,
        candidates,
        context.companyId === CompanyTypes.visaCal ? 7 : 3,
        config.importFromDate,
        transaction => {
          const amount = actualBankAmount(transaction);
          const record = account.records[transaction.imported_id ?? ''];
          if (record && !transaction.original_currency) {
            const currency = normalizeCurrency(record.originalCurrency);
            if (currency !== 'ILS') {
              return {
                ...amount,
                amount: actual.utils.amountToInteger(record.originalAmount),
                currency,
              };
            }
          }
          return amount;
        },
      );

  const existing = match.kind === 'match' ? match.transaction : undefined;
  const previousId = existing?.imported_id;
  if (previousId?.startsWith(pendingPrefix)) {
    account.seenPending.add(previousId);
  }
  if (
    isPending &&
    direct?.imported_id === importedId &&
    (direct.cleared || direct.reconciled)
  ) {
    return;
  }
  // Manual entries can be linked once posted without subjecting them to pending expiry.
  if (
    match.kind === 'review' ||
    (existing && (!canUpdateBankMatch(existing) || (isPending && !previousId)))
  ) {
    const review = match.kind === 'review' ? match.candidates : [existing];
    for (const transaction of review) {
      if (transaction?.imported_id?.startsWith(pendingPrefix)) {
        account.seenPending.add(transaction.imported_id);
      }
    }
    log('bank_match_requires_review', {
      companyId: context.companyId,
      status: context.transaction.status,
      date: toDate(context.transaction.date),
      candidates: review.map(transaction => transaction?.id),
      dryRun: config.dryRun,
    });
    return;
  }
  if (config.dryRun) {
    log('bank_transaction_dry_run', {
      companyId: context.companyId,
      status: context.transaction.status,
      matchedTransactionId: existing?.id,
    });
    return;
  }

  const fields = await buildFields(context, exchangeRateProvider, importedId);
  let transactionId = existing?.id;
  if (existing) {
    const { payee_name: _payeeName, notes: _notes, ...updateFields } = fields;
    await actual.updateTransaction(existing.id, updateFields);
    Object.assign(existing, updateFields);
    log('bank_transaction_matched', {
      companyId: context.companyId,
      status: context.transaction.status,
      transactionId: existing.id,
    });
  } else {
    const options = {
      defaultCleared: !isPending,
      dryRun: false,
      matchByImportedIdOnly: true,
    };
    const result = await actual.importTransactions(
      context.actualAccountId,
      [fields],
      options,
    );
    if (result.errors.length > 0) {
      throw new Error('Actual rejected a bank transaction import');
    }
    if (!isPending) {
      log('completed_imported', {
        companyId: context.companyId,
        sourceAccountNumber: context.sourceAccountNumber,
        added: result.added.length,
        updated: result.updated.length,
      });
    }
    transactionId = result.added[0] ?? result.updated[0];
    if (transactionId) {
      account.transactions.push({
        ...fields,
        id: transactionId,
        account: context.actualAccountId,
      });
    }
  }

  const firstSeenAt = previousId
    ? account.records[previousId]?.firstSeenAt
    : undefined;
  if (previousId?.startsWith(pendingPrefix)) {
    delete account.records[previousId];
  }
  if (isPending && transactionId) {
    const now = new Date().toISOString();
    account.seenPending.add(importedId);
    account.records[importedId] = {
      fingerprint: importedId,
      actualTransactionId: transactionId,
      actualAccountId: context.actualAccountId,
      companyId: context.companyId,
      sourceAccountNumber: context.sourceAccountNumber,
      firstSeenAt: firstSeenAt ?? now,
      lastSeenAt: now,
      transactionDate: toDate(context.transaction.date),
      description: context.transaction.description,
      originalAmount: context.transaction.originalAmount,
      originalCurrency: context.transaction.originalCurrency,
      sourceIdentifier: sourceIdentifier(context),
    };
  }
}

async function cleanUpStalePending(
  records: Record<string, PendingRecord>,
  seenPending: Set<string>,
  successfulBanks: Set<PendingRecord['companyId']>,
  config: ImporterConfig,
): Promise<void> {
  const now = new Date();
  const accountTransactions = new Map<string, TransactionEntity[]>();
  for (const [fingerprint, record] of Object.entries(records)) {
    if (
      !successfulBanks.has(record.companyId) ||
      seenPending.has(fingerprint) ||
      !isPastGracePeriod(record, now, config.pendingGraceDays)
    ) {
      continue;
    }

    let transactions = accountTransactions.get(record.actualAccountId);
    if (!transactions) {
      const current: TransactionEntity[] = await actual.getTransactions(
        record.actualAccountId,
        '',
        '',
      );
      accountTransactions.set(record.actualAccountId, current);
      transactions = current;
    }
    const transaction = transactions.find(
      row => row.imported_id === fingerprint,
    );
    if (!transaction || transaction.cleared || transaction.reconciled) {
      delete records[fingerprint];
      continue;
    }

    if (!config.dryRun) {
      await actual.deleteTransaction(transaction.id);
      delete records[fingerprint];
    }
    log('pending_expired', {
      transactionId: transaction.id,
      fingerprint,
      dryRun: config.dryRun,
    });
  }
}

async function scrapeBank(
  config: ImporterConfig,
  bank: ImporterConfig['banks'][number],
  records: Record<string, PendingRecord>,
  seenPending: Set<string>,
  retrieveOtpCode: OtpCodeRetriever,
): Promise<void> {
  const startDate = toScrapeStartDate(config.importFromDate);
  log('scrape_started', {
    companyId: bank.companyId,
    startDate: startDate.toISOString(),
    importFromDate: config.importFromDate ?? null,
  });
  const scraper = createScraper({
    companyId: bank.companyId,
    startDate,
    timeout: 15 * 60_000,
    additionalTransactionInformation: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      `--user-data-dir=${path.join(config.storageDir, 'chrome-data')}`,
    ],
  });
  scraper.onProgress((_companyId, payload) => {
    log('scraper_progress', {
      companyId: bank.companyId,
      status: payload.type,
    });
  });

  const credentials =
    bank.companyId === CompanyTypes.hapoalim
      ? { ...bank.credentials, otpCodeRetriever: retrieveOtpCode }
      : bank.credentials;
  const result = await scraper.scrape(credentials as ScraperCredentials);
  if (!result.success) {
    throw new Error(
      `${bank.companyId} scrape failed (${result.errorType}): ${result.errorMessage}`,
    );
  }

  const accounts = (result.accounts ?? []) as SourceAccount[];
  const actualAccounts = await actual.getAccounts();
  for (const sourceAccount of accounts) {
    const sourceAccountNumber = String(sourceAccount.accountNumber);
    const target = selectTarget(sourceAccountNumber, bank.targets);
    if (!target) {
      log('source_account_unmapped', {
        companyId: bank.companyId,
        sourceAccountNumber,
      });
      continue;
    }
    const actualAccount = actualAccounts.find(
      (account: AccountEntity) => account.id === target.actualAccountId,
    );
    if (!actualAccount) {
      throw new Error(
        `Actual account ${target.actualAccountId} does not exist`,
      );
    }
    const exchangeRateProvider =
      actualAccount.exchange_rate_provider ?? 'bank-of-israel';
    const sourceTransactions = sourceAccount.txns as SourceTransaction[];
    const datedTransactions = transactionsOnOrAfter(
      sourceTransactions,
      config.importFromDate,
    );
    if (
      config.importFromDate &&
      datedTransactions.length !== sourceTransactions.length
    ) {
      log('transactions_before_import_from_date', {
        companyId: bank.companyId,
        sourceAccountNumber,
        importFromDate: config.importFromDate,
        skipped: sourceTransactions.length - datedTransactions.length,
      });
    }
    const transactions = selectTransactionsForImport(
      bank.companyId,
      datedTransactions,
    );
    const contexts = transactions.map(transaction => ({
      companyId: bank.companyId,
      sourceAccountNumber,
      actualAccountId: target.actualAccountId,
      transaction,
    }));

    if (contexts.length === 0) {
      continue;
    }
    const completedReferences = new Set(
      sourceTransactions
        .filter(
          transaction =>
            transaction.status === 'completed' &&
            transaction.identifier != null,
        )
        .map(transaction => String(transaction.identifier)),
    );
    const isAlreadyPosted = (transaction: SourceTransaction) =>
      transaction.status === 'pending' &&
      transaction.identifier != null &&
      completedReferences.has(String(transaction.identifier));
    const account = {
      bankAmounts: sourceTransactions
        .filter(transaction => !isAlreadyPosted(transaction))
        .map(sourceBankAmount),
      transactions: await actual.getTransactions(
        target.actualAccountId,
        '',
        '',
      ),
      visiblePendingIds: new Set<string>(),
      records,
      seenPending,
    };

    const occurrenceCounts = new Map<string, number>();
    for (const context of contexts.filter(
      context => context.transaction.status === 'completed',
    )) {
      const baseId = completedImportedId(context);
      const occurrence = occurrenceCounts.get(baseId) ?? 0;
      occurrenceCounts.set(baseId, occurrence + 1);
      await importBankTransaction(
        context,
        completedImportedId(context, occurrence),
        account,
        exchangeRateProvider,
        config,
      );
    }

    const pending = contexts
      .filter(
        context =>
          context.transaction.status === 'pending' &&
          !isAlreadyPosted(context.transaction),
      )
      .map(context => {
        const baseFingerprint = pendingFingerprint(context);
        const occurrence = occurrenceCounts.get(baseFingerprint) ?? 0;
        occurrenceCounts.set(baseFingerprint, occurrence + 1);
        const fingerprint = pendingFingerprint(context, occurrence);
        account.visiblePendingIds.add(fingerprint);
        return { context, fingerprint };
      });
    for (const { context, fingerprint } of pending) {
      await importBankTransaction(
        context,
        fingerprint,
        account,
        exchangeRateProvider,
        config,
      );
    }
  }
}

export async function runImport(
  config: ImporterConfig,
  retrieveOtpCode: OtpCodeRetriever,
): Promise<void> {
  const { actualDataDir } = await prepareStorage(config.storageDir);
  const stateStore = new PendingStateStore(config.storageDir);
  const state = await stateStore.load();
  const seenPending = new Set<string>();
  const successfulBanks = new Set<PendingRecord['companyId']>();

  await actual.init({
    dataDir: actualDataDir,
    serverURL: config.actual.serverURL,
    password: config.actual.password,
    sessionToken: config.actual.sessionToken,
  });

  try {
    await actual.downloadBudget(config.actual.syncId, {
      password: config.actual.budgetPassword,
    });
    const failures: Error[] = [];
    if (config.n26) {
      try {
        const result = await importN26(config.n26, config.dryRun);
        log('n26_import_result', result);
      } catch (error) {
        const failure =
          error instanceof Error ? error : new Error(String(error));
        failures.push(failure);
        log('bank_import_failed', { companyId: 'n26', error: failure.message });
      }
    }
    for (const bank of config.banks) {
      try {
        await scrapeBank(
          config,
          bank,
          state.records,
          seenPending,
          retrieveOtpCode,
        );
        successfulBanks.add(bank.companyId);
        await stateStore.save(state);
      } catch (error) {
        const failure =
          error instanceof Error ? error : new Error(String(error));
        failures.push(failure);
        log('bank_import_failed', {
          companyId: bank.companyId,
          error: failure.message,
        });
      }
    }
    await cleanUpStalePending(
      state.records,
      seenPending,
      successfulBanks,
      config,
    );
    await stateStore.save(state);
    if (!config.dryRun) {
      await actual.sync();
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, 'One or more bank imports failed');
    }
  } finally {
    await actual.shutdown();
  }
}
