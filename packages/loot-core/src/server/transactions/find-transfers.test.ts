import * as db from '#server/db';

import {
  dismissTransferCandidate,
  findTransferCandidates,
  linkTransactionsAsTransfer,
  linkTransferCandidates,
} from './find-transfers';

beforeEach(global.emptyDatabase());

async function prepareDatabase() {
  await db.insertCategoryGroup({ id: 'group1', name: 'group1', is_income: 0 });
  await db.insertCategory({
    id: 'cat1',
    name: 'cat1',
    cat_group: 'group1',
    is_income: 0,
  });
  await db.insertAccount({ id: 'checking', name: 'Checking' });
  await db.insertAccount({ id: 'savings', name: 'Savings' });
  await db.insertAccount({ id: 'broker', name: 'Broker', offbudget: 1 });
  await db.insertPayee({ name: '', transfer_acct: 'checking' });
  await db.insertPayee({ name: '', transfer_acct: 'savings' });
  await db.insertPayee({ name: '', transfer_acct: 'broker' });
}

async function add(
  id: string,
  account: string,
  amount: number,
  date: string,
  extra: Record<string, unknown> = {},
) {
  await db.insertTransaction({ id, account, amount, date, ...extra });
}

const startDate = '2024-01-01';

describe('findTransferCandidates', () => {
  test('pairs opposite amounts in different accounts within the window', async () => {
    await prepareDatabase();
    await add('out', 'checking', -50000, '2024-03-01', {
      imported_payee: 'TRANSFER TO SAVINGS',
    });
    await add('in', 'savings', 50000, '2024-03-03');
    // Same account: never a transfer
    await add('same-acct', 'checking', 50000, '2024-03-02');
    // Too far apart
    await add('late', 'savings', 70000, '2024-03-20');
    await add('early', 'checking', -70000, '2024-03-01');

    const result = await findTransferCandidates({ startDate });
    expect(result).toHaveLength(1);
    expect(result[0].from.id).toBe('out');
    expect(result[0].to.id).toBe('in');
    expect(result[0].from.account_name).toBe('Checking');
    expect(result[0].from.imported_payee).toBe('TRANSFER TO SAVINGS');
    expect(result[0].dayDifference).toBe(2);
    expect(result[0].alternatives).toBe(0);
  });

  test('skips existing transfers, splits parents and closed accounts', async () => {
    await prepareDatabase();
    await db.insertAccount({ id: 'old', name: 'Old', closed: 1 });
    await add('a', 'checking', -1000, '2024-03-01', { transfer_id: 'b' });
    await add('b', 'savings', 1000, '2024-03-01', { transfer_id: 'a' });
    await add('parent', 'checking', -2000, '2024-03-01', { is_parent: true });
    await add('c', 'savings', 2000, '2024-03-01');
    await add('closed', 'old', -3000, '2024-03-01');
    await add('d', 'savings', 3000, '2024-03-01');

    expect(await findTransferCandidates({ startDate })).toEqual([]);
  });

  test('assigns each transaction once, nearest date first, and flags ambiguity', async () => {
    await prepareDatabase();
    await add('out1', 'checking', -10000, '2024-03-01');
    await add('out2', 'checking', -10000, '2024-03-05');
    await add('in1', 'savings', 10000, '2024-03-02');
    await add('in2', 'savings', 10000, '2024-03-05');

    const result = await findTransferCandidates({ startDate });
    const pairs = result.map(c => `${c.from.id}>${c.to.id}`).sort();
    expect(pairs).toEqual(['out1>in1', 'out2>in2']);
    expect(result.every(c => c.alternatives > 0)).toBe(true);
  });

  test('dismissed pairs are not suggested again', async () => {
    await prepareDatabase();
    await add('out', 'checking', -50000, '2024-03-01');
    await add('in', 'savings', 50000, '2024-03-01');

    await dismissTransferCandidate({ fromId: 'out', toId: 'in' });
    expect(await findTransferCandidates({ startDate })).toEqual([]);
  });
});

describe('linkTransactionsAsTransfer', () => {
  test('links both sides without creating new transactions', async () => {
    await prepareDatabase();
    await add('out', 'checking', -50000, '2024-03-01', {
      category: 'cat1',
      imported_id: 'bank-1',
      cleared: 1,
    });
    await add('in', 'savings', 50000, '2024-03-02', { imported_id: 'bank-2' });

    await linkTransactionsAsTransfer({ fromId: 'out', toId: 'in' });

    const rows = await db.all<db.DbViewTransaction>(
      'SELECT * FROM v_transactions ORDER BY id',
    );
    expect(rows).toHaveLength(2);
    const out = rows.find(r => r.id === 'out')!;
    const into = rows.find(r => r.id === 'in')!;
    const savingsPayee = await db.first<db.DbPayee>(
      "SELECT * FROM payees WHERE transfer_acct = 'savings'",
    );
    const checkingPayee = await db.first<db.DbPayee>(
      "SELECT * FROM payees WHERE transfer_acct = 'checking'",
    );

    expect(out.transfer_id).toBe('in');
    expect(into.transfer_id).toBe('out');
    expect(out.payee).toBe(savingsPayee!.id);
    expect(into.payee).toBe(checkingPayee!.id);
    // On-budget to on-budget: category cleared
    expect(out.category).toBeNull();
    // Imported details are kept
    expect(out.imported_id).toBe('bank-1');
    expect(into.imported_id).toBe('bank-2');
    expect(out.cleared).toBe(1);
    expect(into.date).toBe(20240302);
  });

  test('keeps the category when moving money off budget', async () => {
    await prepareDatabase();
    await add('out', 'checking', -50000, '2024-03-01', { category: 'cat1' });
    await add('in', 'broker', 50000, '2024-03-01');

    await linkTransactionsAsTransfer({ fromId: 'out', toId: 'in' });
    const out = await db.getTransaction('out');
    expect(out.category).toBe('cat1');
  });

  test('rejects pairs that are not opposite or are already transfers', async () => {
    await prepareDatabase();
    await add('a', 'checking', -100, '2024-03-01');
    await add('b', 'savings', 200, '2024-03-01');
    await add('c', 'checking', 100, '2024-03-01');

    await expect(
      linkTransactionsAsTransfer({ fromId: 'a', toId: 'b' }),
    ).rejects.toThrow();
    await expect(
      linkTransactionsAsTransfer({ fromId: 'a', toId: 'c' }),
    ).rejects.toThrow();

    const result = await linkTransferCandidates({
      pairs: [{ fromId: 'a', toId: 'b' }],
    });
    expect(result.linked).toEqual([]);
    expect(result.errors).toHaveLength(1);
  });
});
