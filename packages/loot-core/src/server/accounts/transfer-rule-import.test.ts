import * as db from '#server/db';
import { loadMappings } from '#server/db/mappings';
import { batchUpdateTransactions } from '#server/transactions';
import { insertRule, loadRules } from '#server/transactions/transaction-rules';

import { reconcileTransactions } from './sync';

beforeEach(async () => {
  await global.emptyDatabase()();
  await loadMappings();
  await loadRules();
});

type Row = {
  id: string;
  account: string;
  amount: number;
  date: number;
  transfer_acct: string | null;
  transfer_id: string | null;
  imported_id: string | null;
  payee_name: string | null;
};

function getRows() {
  return db.all<Row>(
    `SELECT t.id, t.account, t.amount, t.date, p.transfer_acct, t.transfer_id,
            t.imported_id, p.name AS payee_name
     FROM v_transactions_internal t
     LEFT JOIN payees p ON p.id = t.payee
     ORDER BY t.account, t.amount`,
  );
}

async function setup() {
  await db.insertAccount({ id: 'checking', name: 'Checking' });
  await db.insertAccount({ id: 'savings', name: 'Savings' });
  await db.insertPayee({ name: '', transfer_acct: 'checking' });
  const savingsPayee = await db.insertPayee({
    name: '',
    transfer_acct: 'savings',
  });
  // "Anything from John Smith is a transfer to Savings"
  await insertRule({
    stage: null,
    conditionsOp: 'and',
    conditions: [
      { op: 'contains', field: 'imported_payee', value: 'john smith' },
    ],
    actions: [{ op: 'set', field: 'payee', value: savingsPayee }],
  });
}

function expectOneLinkedTransfer(rows: Row[]) {
  expect(rows).toHaveLength(2);
  const out = rows.find(r => r.account === 'checking')!;
  const into = rows.find(r => r.account === 'savings')!;
  expect(out.amount).toBe(-50000);
  expect(into.amount).toBe(50000);
  expect(out.transfer_acct).toBe('savings');
  expect(into.transfer_acct).toBe('checking');
  expect(out.transfer_id).toBe(into.id);
  expect(into.transfer_id).toBe(out.id);
}

const checkingFile = [
  {
    date: '2024-03-01',
    payee_name: 'JOHN SMITH',
    amount: -50000,
    imported_id: 'c1',
  },
];
const savingsFile = [
  {
    date: '2024-03-03',
    payee_name: 'JOHN SMITH',
    amount: 50000,
    imported_id: 's1',
  },
];

describe('transfer rules on import', () => {
  test('paying account imported first', async () => {
    await setup();
    await reconcileTransactions('checking', checkingFile);
    await reconcileTransactions('savings', savingsFile);
    const rows = await getRows();
    expectOneLinkedTransfer(rows);
    expect(rows.map(r => r.imported_id).sort()).toEqual(['c1', 's1']);
  });

  test('receiving account imported first: no self-transfer, then links', async () => {
    await setup();
    await reconcileTransactions('savings', savingsFile);

    // The rule points at Savings itself, so the row stays an ordinary
    // transaction from John Smith instead of a Savings -> Savings transfer.
    let rows = await getRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].transfer_id).toBeNull();
    expect(rows[0].payee_name?.toLowerCase()).toBe('john smith');

    await reconcileTransactions('checking', checkingFile);
    rows = await getRows();
    expectOneLinkedTransfer(rows);
    expect(rows.map(r => r.imported_id).sort()).toEqual(['c1', 's1']);
  });

  test('rule pointing at own account links to an existing other side', async () => {
    await setup();
    // Checking side already there as a plain transaction
    await db.insertTransaction({
      id: 'existing-out',
      account: 'checking',
      amount: -50000,
      date: '2024-03-01',
    });
    await reconcileTransactions('savings', savingsFile);
    expectOneLinkedTransfer(await getRows());
  });

  test('marking a transaction as a transfer links instead of duplicating', async () => {
    await setup();
    await db.insertTransaction({
      id: 'out',
      account: 'checking',
      amount: -50000,
      date: '2024-03-01',
    });
    await db.insertTransaction({
      id: 'in',
      account: 'savings',
      amount: 50000,
      date: '2024-03-02',
    });
    const savingsPayee = await db.first<{ id: string }>(
      "SELECT id FROM payees WHERE transfer_acct = 'savings'",
    );
    await batchUpdateTransactions({
      updated: [{ id: 'out', payee: savingsPayee!.id }],
    });
    const rows = await getRows();
    expectOneLinkedTransfer(rows);
    expect(rows.map(r => r.id).sort()).toEqual(['in', 'out']);
  });

  test('two transfers of the same amount in one import each get their own partner', async () => {
    await setup();
    await db.insertTransaction({
      id: 'in1',
      account: 'savings',
      amount: 50000,
      date: '2024-03-01',
    });
    await db.insertTransaction({
      id: 'in2',
      account: 'savings',
      amount: 50000,
      date: '2024-03-08',
    });
    await reconcileTransactions('checking', [
      { date: '2024-03-01', payee_name: 'JOHN SMITH', amount: -50000 },
      { date: '2024-03-08', payee_name: 'JOHN SMITH', amount: -50000 },
    ]);
    const rows = await getRows();
    expect(rows).toHaveLength(4);
    const linkedTo = rows
      .filter(r => r.account === 'checking')
      .map(r => r.transfer_id)
      .sort();
    expect(linkedTo).toEqual(['in1', 'in2']);
  });

  test('creates the other side when it has not been imported yet', async () => {
    await setup();
    await reconcileTransactions('checking', checkingFile);
    const rows = await getRows();
    expectOneLinkedTransfer(rows);
    expect(rows.find(r => r.account === 'savings')!.imported_id).toBeNull();
  });

  describe('HSBC and Bank 2 with a "John Smith HSBC" rule', () => {
    async function setupHsbc() {
      await db.insertAccount({ id: 'hsbc', name: 'HSBC' });
      await db.insertAccount({ id: 'bank2', name: 'Bank 2' });
      await db.insertPayee({ name: '', transfer_acct: 'hsbc' });
      const bank2Payee = await db.insertPayee({
        name: '',
        transfer_acct: 'bank2',
      });
      await insertRule({
        stage: null,
        conditionsOp: 'and',
        conditions: [
          { op: 'contains', field: 'imported_payee', value: 'john smith hsbc' },
        ],
        actions: [{ op: 'set', field: 'payee', value: bank2Payee }],
      });
    }

    test.each([
      ['HSBC sends', -30000],
      ['HSBC receives', 30000],
    ])(
      '%s: creates the Bank 2 side, then merges the Bank 2 import into it',
      async (_label, hsbcAmount) => {
        await setupHsbc();
        await reconcileTransactions('hsbc', [
          {
            date: '2024-05-01',
            payee_name: 'JOHN SMITH HSBC',
            amount: hsbcAmount,
            imported_id: 'h1',
          },
        ]);

        // Before Bank 2 is imported, the transfer already shows in Bank 2
        let rows = await getRows();
        expect(rows).toHaveLength(2);
        const created = rows.find(r => r.account === 'bank2')!;
        expect(created.amount).toBe(-hsbcAmount);
        expect(created.imported_id).toBeNull();

        // Bank 2's own file describes it differently, two days later
        await reconcileTransactions('bank2', [
          {
            date: '2024-05-03',
            payee_name: 'FASTER PAYMENT J SMITH',
            amount: -hsbcAmount,
            imported_id: 'b1',
          },
        ]);

        rows = await getRows();
        expect(rows).toHaveLength(2);
        const hsbc = rows.find(r => r.account === 'hsbc')!;
        const bank2 = rows.find(r => r.account === 'bank2')!;
        expect(bank2.id).toBe(created.id);
        expect(bank2.imported_id).toBe('b1');
        expect(hsbc.transfer_id).toBe(bank2.id);
        expect(bank2.transfer_id).toBe(hsbc.id);
        expect(hsbc.transfer_acct).toBe('bank2');
        expect(bank2.transfer_acct).toBe('hsbc');
      },
    );

    test('Bank 2 imported first: the HSBC import links to it', async () => {
      await setupHsbc();
      await reconcileTransactions('bank2', [
        {
          date: '2024-05-03',
          payee_name: 'FASTER PAYMENT J SMITH',
          amount: 30000,
          imported_id: 'b1',
        },
      ]);
      await reconcileTransactions('hsbc', [
        {
          date: '2024-05-01',
          payee_name: 'JOHN SMITH HSBC',
          amount: -30000,
          imported_id: 'h1',
        },
      ]);
      const rows = await getRows();
      expect(rows).toHaveLength(2);
      expect(rows.map(r => r.imported_id).sort()).toEqual(['b1', 'h1']);
      expect(rows.every(r => r.transfer_id)).toBe(true);
    });
  });
});
