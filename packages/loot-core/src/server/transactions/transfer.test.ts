// @ts-strict-ignore
import { expectSnapshotWithDiffer } from '../../mocks/util';
import * as db from '../db';
import { handlers } from '../main';

import * as transfer from './transfer';

import { batchUpdateTransactions } from '.';

beforeEach(global.emptyDatabase());

function getAllTransactions() {
  return db.all<db.DbViewTransaction & { payee_name: db.DbPayee['name'] }>(
    `SELECT t.*, p.name as payee_name
       FROM v_transactions t
       LEFT JOIN payees p ON p.id = t.payee
       ORDER BY date DESC, amount DESC, id
     `,
  );
}

async function prepareDatabase() {
  await db.insertCategoryGroup({ id: 'group1', name: 'group1', is_income: 0 });
  await db.insertCategory({
    id: '1',
    name: 'cat1',
    cat_group: 'group1',
    is_income: 0,
  });
  await db.insertAccount({ id: 'one', name: 'one' });
  await db.insertAccount({ id: 'two', name: 'two' });
  await db.insertAccount({ id: 'three', name: 'three', offbudget: 1 });
  await db.insertPayee({ name: '', transfer_acct: 'one' });
  await db.insertPayee({ name: '', transfer_acct: 'two' });
  await db.insertPayee({
    name: '',
    transfer_acct: 'three',
  });
}

type Transaction = {
  account: string;
  amount: number;
  category?: string;
  date: string;
  id?: string;
  notes?: string;
  payee: string;
  transfer_id?: string;
  is_parent?: boolean;
  is_child?: boolean;
  parent_id?: string;
};

describe('Transfer', () => {
  test.each([
    ['two', 'EUR', 'EUR'],
    ['three', 'EUR', 'EUR'],
    ['two', 'USD', 'USD'],
    ['two', 'EUR', null],
  ])(
    'mirrors foreign currency transfers to %s in %s (account currency %s)',
    async (account, currency, destinationCurrency) => {
      await prepareDatabase();
      await db.update('accounts', { id: 'one', currency });
      await db.update('accounts', {
        id: account,
        currency: destinationCurrency,
      });
      const payee = await db.first<db.DbPayee>(
        'SELECT * FROM payees WHERE transfer_acct = ?',
        [account],
      );
      await batchUpdateTransactions({
        added: [
          {
            id: 'foreign-transfer',
            account: 'one',
            payee: payee.id,
            date: '2017-01-01',
            amount: -42500,
            original_amount: -10000,
            original_currency: currency,
            exchange_rate: '4.25',
            exchange_rate_date: '2016-12-30',
          },
        ],
      });
      const outgoing = await db.getTransaction('foreign-transfer');
      expect(await db.getTransaction(outgoing.transfer_id)).toMatchObject({
        account,
        amount: 42500,
        original_amount: 10000,
        original_currency: currency,
        exchange_rate: '4.25',
        exchange_rate_date: '2016-12-30',
      });

      if (destinationCurrency === currency) {
        const accounts = await handlers['accounts-get']();
        expect(accounts.find(item => item.id === 'one')).toMatchObject({
          currency_native_balance: -10000,
        });
        expect(accounts.find(item => item.id === account)).toMatchObject({
          currency_native_balance: 10000,
        });
      }

      // Simulate a transfer created before currency metadata was mirrored.
      await db.updateTransaction({
        id: outgoing.transfer_id,
        original_amount: null,
        original_currency: null,
        exchange_rate: null,
        exchange_rate_date: null,
      });
      await batchUpdateTransactions({
        updated: [{ id: outgoing.transfer_id, notes: 'Existing transfer' }],
      });
      expect(await db.getTransaction(outgoing.transfer_id)).toMatchObject({
        original_amount: 10000,
        original_currency: currency,
        exchange_rate: '4.25',
        exchange_rate_date: '2016-12-30',
      });

      await batchUpdateTransactions({
        updated: [
          {
            id: outgoing.transfer_id,
            amount: 90000,
            original_amount: 20000,
            exchange_rate: '4.5',
            exchange_rate_date: '2017-01-02',
            date: '2017-01-02',
          },
        ],
      });
      expect(await db.getTransaction(outgoing.id)).toMatchObject({
        amount: -90000,
        original_amount: -20000,
        original_currency: currency,
        exchange_rate: '4.5',
        exchange_rate_date: '2017-01-02',
        date: '2017-01-02',
      });

      await batchUpdateTransactions({
        updated: [
          {
            id: outgoing.id,
            original_amount: null,
            original_currency: null,
            exchange_rate: null,
            exchange_rate_date: null,
          },
        ],
      });
      expect(await db.getTransaction(outgoing.transfer_id)).toMatchObject({
        amount: 90000,
        original_amount: null,
        original_currency: null,
        exchange_rate: null,
        exchange_rate_date: null,
      });
    },
  );

  test('converts an existing foreign-currency deposit into a transfer', async () => {
    await prepareDatabase();
    const payee = await db.first<db.DbPayee>(
      'SELECT * FROM payees WHERE transfer_acct = ?',
      ['two'],
    );
    const id = await db.insertTransaction({
      account: 'one',
      date: '2017-01-01',
      amount: 42500,
      original_amount: 10000,
      original_currency: 'EUR',
      exchange_rate: '4.25',
      exchange_rate_date: '2016-12-30',
    });
    await batchUpdateTransactions({ updated: [{ id, payee: payee.id }] });
    const incoming = await db.getTransaction(id);
    expect(await db.getTransaction(incoming.transfer_id)).toMatchObject({
      account: 'two',
      amount: -42500,
      original_amount: -10000,
      original_currency: 'EUR',
      exchange_rate: '4.25',
      exchange_rate_date: '2016-12-30',
    });
  });

  test('keeps both transfer amounts balanced when conversion fees change', async () => {
    await prepareDatabase();
    const payee = await db.first<db.DbPayee>(
      'SELECT * FROM payees WHERE transfer_acct = ?',
      ['two'],
    );
    await batchUpdateTransactions({
      added: [
        {
          id: 'foreign-transfer',
          account: 'one',
          payee: payee.id,
          date: '2017-01-01',
          amount: -40000,
          original_amount: -10000,
          original_currency: 'EUR',
          exchange_rate: '4',
          exchange_rate_date: '2016-12-30',
        },
      ],
    });
    await handlers['account-update']({
      id: 'one',
      name: 'one',
      conversion_fee_percent: 5,
    });
    const outgoing = await db.getTransaction('foreign-transfer');
    expect(outgoing).toMatchObject({ amount: -42000, original_amount: -10000 });
    await handlers['account-update']({
      id: 'two',
      name: 'two',
      conversion_fee_percent: 10,
      exchange_rate_provider: 'frankfurter',
    });
    expect(await db.getTransaction(outgoing.id)).toMatchObject({
      amount: -42000,
      original_amount: -10000,
    });
    expect(await db.getTransaction(outgoing.transfer_id)).toMatchObject({
      amount: 42000,
      original_amount: 10000,
      original_currency: 'EUR',
      exchange_rate: '4',
      exchange_rate_date: '2016-12-30',
    });
  });

  test('transfers are properly inserted/updated/deleted', async () => {
    await prepareDatabase();

    let transaction: Transaction = {
      account: 'one',
      amount: 5000,
      payee: await db.insertPayee({ name: 'Non-transfer' }),
      date: '2017-01-01',
    };
    await db.insertTransaction(transaction);
    await transfer.onInsert(transaction);

    const differ = expectSnapshotWithDiffer(await getAllTransactions());

    const transferTwo = await db.first<db.DbPayee>(
      "SELECT * FROM payees WHERE transfer_acct = 'two'",
    );
    const transferThree = await db.first<db.DbPayee>(
      "SELECT * FROM payees WHERE transfer_acct = 'three'",
    );

    transaction = {
      account: 'one',
      amount: 5000,
      payee: transferTwo.id,
      date: '2017-01-01',
    };
    transaction.id = await db.insertTransaction(transaction);
    await transfer.onInsert(transaction);
    differ.expectToMatchDiff(await getAllTransactions());

    // Fill the transaction out
    transaction = await db.getTransaction(transaction.id);
    expect(transaction.transfer_id).toBeDefined();

    transaction = {
      ...transaction,
      date: '2017-01-05',
      notes: 'This is a note',
    };
    await db.updateTransaction(transaction);
    await transfer.onUpdate(transaction);
    differ.expectToMatchDiff(await getAllTransactions());

    transaction = {
      ...transaction,
      payee: transferThree.id,
    };
    await db.updateTransaction(transaction);
    await transfer.onUpdate(transaction);
    differ.expectToMatchDiff(await getAllTransactions());

    transaction = {
      ...transaction,
      payee: await db.insertPayee({ name: 'Not transferred anymore' }),
    };
    await db.updateTransaction(transaction);
    await transfer.onUpdate(transaction);
    differ.expectToMatchDiff(await getAllTransactions());

    // Make sure it's not a linked transaction anymore
    transaction = await db.getTransaction(transaction.id);
    expect(transaction.transfer_id).toBeNull();

    // Re-transfer it
    transaction = {
      ...transaction,
      payee: transferTwo.id,
    };
    await db.updateTransaction(transaction);
    await transfer.onUpdate(transaction);
    differ.expectToMatchDiff(await getAllTransactions());

    transaction = await db.getTransaction(transaction.id);
    expect(transaction.transfer_id).toBeDefined();

    await db.deleteTransaction(transaction);
    await transfer.onDelete(transaction);
    differ.expectToMatchDiff(await getAllTransactions());
  });

  test('transfers are properly de-categorized', async () => {
    await prepareDatabase();

    const transferTwo = await db.first<db.DbPayee>(
      "SELECT * FROM payees WHERE transfer_acct = 'two'",
    );
    const transferThree = await db.first<db.DbPayee>(
      "SELECT * FROM payees WHERE transfer_acct = 'three'",
    );

    let transaction: Transaction = {
      account: 'one',
      amount: 5000,
      payee: await db.insertPayee({ name: 'Non-transfer' }),
      date: '2017-01-01',
      category: '1',
    };
    transaction.id = await db.insertTransaction(transaction);
    await transfer.onInsert(transaction);

    const differ = expectSnapshotWithDiffer(await getAllTransactions());

    transaction = {
      ...(await db.getTransaction(transaction.id)),
      payee: transferThree.id,
      notes: 'hi',
    };
    await db.updateTransaction(transaction);
    await transfer.onUpdate(transaction);
    differ.expectToMatchDiff(await getAllTransactions());

    transaction = {
      ...(await db.getTransaction(transaction.id)),
      payee: transferTwo.id,
    };
    await db.updateTransaction(transaction);
    await transfer.onUpdate(transaction);
    differ.expectToMatchDiff(await getAllTransactions());
  });

  test('split transfers are retained on child transactions', async () => {
    // test: first add a txn having a transfer acct payee
    // then mark it as `is_parent` and add a child txn
    // the child txn should have a different transfer acct payee
    // and `is_child` set to true
    await prepareDatabase();

    const [transferOne, transferTwo] = await Promise.all([
      db.first<db.DbPayee>("SELECT * FROM payees WHERE transfer_acct = 'one'"),
      db.first<db.DbPayee>("SELECT * FROM payees WHERE transfer_acct = 'two'"),
    ]);

    let parent: Transaction = {
      account: 'one',
      amount: 5000,
      payee: transferTwo.id,
      date: '2017-01-01',
    };
    parent.id = await db.insertTransaction(parent);
    await transfer.onInsert(parent);
    parent = await db.getTransaction(parent.id);

    const differ = expectSnapshotWithDiffer(await getAllTransactions());

    // mark the txn as parent
    await db.updateTransaction({ id: parent.id, is_parent: true });
    await transfer.onUpdate(parent);
    differ.expectToMatchDiff(await getAllTransactions());

    // add a child txn
    let child: Transaction = {
      account: 'one',
      amount: 2000,
      payee: transferOne.id,
      date: '2017-01-01',
      is_child: true,
      parent_id: parent.id,
    };
    child.id = await db.insertTransaction(child);
    await transfer.onInsert(child);
    differ.expectToMatchDiff(await getAllTransactions());

    // ensure that the child txn has the correct transfer acct payee
    child = await db.getTransaction(child.id);
    expect(child.transfer_id).not.toBe(parent.transfer_id);
    expect(child.payee).toBe(transferOne.id);
  });
});
