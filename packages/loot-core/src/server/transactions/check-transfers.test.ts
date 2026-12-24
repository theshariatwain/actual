import * as db from '#server/db';

import {
  checkTransfers,
  dismissTransferProblem,
  fixTransferProblem,
} from './check-transfers';

import { batchUpdateTransactions } from '.';

beforeEach(global.emptyDatabase());

const startDate = '2024-01-01';
let payeeFor: Record<string, string> = {};

async function prepareDatabase() {
  await db.insertCategoryGroup({ id: 'group1', name: 'group1', is_income: 0 });
  await db.insertCategory({
    id: 'cat1',
    name: 'cat1',
    cat_group: 'group1',
    is_income: 0,
  });
  await db.insertAccount({ id: 'hsbc', name: 'HSBC' });
  await db.insertAccount({ id: 'bank2', name: 'Bank 2' });
  payeeFor = {
    hsbc: await db.insertPayee({ name: '', transfer_acct: 'hsbc' }),
    bank2: await db.insertPayee({ name: '', transfer_acct: 'bank2' }),
  };
}

async function get(id: string) {
  return db.getTransaction(id);
}

async function alive(account: string) {
  return db.all<{ id: string; amount: number; transfer_id: string | null }>(
    `SELECT id, amount, transfer_id FROM v_transactions_internal_alive
     WHERE account = ? ORDER BY date, id`,
    [account],
  );
}

// An imported HSBC payment that a rule turned into a transfer: Actual
// creates the Bank 2 side without any bank details.
async function importedTransferFromHsbc(amount = -30000, date = '2024-03-01') {
  await batchUpdateTransactions({
    added: [
      {
        id: 'hsbc-out',
        account: 'hsbc',
        amount,
        date,
        payee: payeeFor.bank2,
        imported_id: 'hsbc-1',
        imported_payee: 'JOHN SMITH HSBC',
      },
    ],
  });
  const created = await get('hsbc-out');
  return created.transfer_id as string;
}

describe('checkTransfers', () => {
  test('a healthy transfer has no problems', async () => {
    await prepareDatabase();
    await importedTransferFromHsbc();
    expect(await checkTransfers({ startDate })).toEqual([]);
  });

  test('finds and merges a bank copy imported next to a created side', async () => {
    await prepareDatabase();
    const createdId = await importedTransferFromHsbc();
    // Bank 2's file arrives 12 days later, outside the import matching
    // window, so it was imported as an ordinary transaction.
    await db.insertTransaction({
      id: 'bank2-copy',
      account: 'bank2',
      amount: 30000,
      date: '2024-03-13',
      imported_id: 'bank2-1',
      imported_payee: 'FASTER PAYMENT J SMITH',
    });

    const problems = await checkTransfers({ startDate });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      type: 'duplicate',
      transaction: { id: createdId, account_name: 'Bank 2' },
      other: { id: 'bank2-copy' },
      dayDifference: 12,
      fixes: ['merge'],
    });

    await fixTransferProblem({ key: problems[0].key, fix: 'merge' });

    // One transaction left in Bank 2: the bank's copy, now the transfer.
    const bank2 = await alive('bank2');
    expect(bank2).toEqual([
      { id: 'bank2-copy', amount: 30000, transfer_id: 'hsbc-out' },
    ]);
    expect((await get('hsbc-out')).transfer_id).toBe('bank2-copy');
    const kept = await get('bank2-copy');
    expect(kept.payee).toBe(payeeFor.hsbc);
    expect(kept.imported_payee).toBe('FASTER PAYMENT J SMITH');
    expect(kept.date).toBe('2024-03-13');
    // The bank's date stays even though it is 12 days after HSBC's.
    expect(await checkTransfers({ startDate })).toEqual([]);
  });

  test('does not call a different amount a duplicate', async () => {
    await prepareDatabase();
    await importedTransferFromHsbc();
    await db.insertTransaction({
      id: 'bank2-fee',
      account: 'bank2',
      amount: 29800,
      date: '2024-03-02',
      imported_id: 'bank2-1',
      imported_payee: 'FASTER PAYMENT J SMITH',
    });
    expect(await checkTransfers({ startDate })).toEqual([]);
  });

  test('finds a transfer whose other side is missing and recreates it', async () => {
    await prepareDatabase();
    await db.insertTransaction({
      id: 'lonely',
      account: 'hsbc',
      amount: -5000,
      date: '2024-03-01',
      payee: payeeFor.bank2,
      transfer_id: 'deleted-long-ago',
    });

    const [problem, ...rest] = await checkTransfers({ startDate });
    expect(rest).toEqual([]);
    expect(problem).toMatchObject({
      type: 'missing',
      transaction: { id: 'lonely' },
      other: null,
      target_account_name: 'Bank 2',
      fixes: ['recreate', 'unmark'],
    });

    await fixTransferProblem({ key: problem.key, fix: 'recreate' });
    const [created] = await alive('bank2');
    expect(created).toMatchObject({ amount: 5000, transfer_id: 'lonely' });
    expect((await get('lonely')).transfer_id).toBe(created.id);
    expect(await checkTransfers({ startDate })).toEqual([]);
  });

  test('offers to link a missing side to a matching transaction', async () => {
    await prepareDatabase();
    await db.insertTransaction({
      id: 'lonely',
      account: 'hsbc',
      amount: -5000,
      date: '2024-03-01',
      payee: payeeFor.bank2,
    });
    await db.insertTransaction({
      id: 'match',
      account: 'bank2',
      amount: 5000,
      date: '2024-03-03',
      imported_payee: 'FROM HSBC',
    });

    const [problem] = await checkTransfers({ startDate });
    expect(problem).toMatchObject({
      type: 'missing',
      other: { id: 'match' },
      fixes: ['link', 'recreate', 'unmark'],
    });
    await fixTransferProblem({ key: problem.key, fix: 'link' });
    expect((await get('lonely')).transfer_id).toBe('match');
    expect((await get('match')).transfer_id).toBe('lonely');
    expect((await get('match')).payee).toBe(payeeFor.hsbc);
    expect(await checkTransfers({ startDate })).toEqual([]);
  });

  test('turns a self-transfer back into an ordinary transaction', async () => {
    await prepareDatabase();
    await db.insertTransaction({
      id: 'self',
      account: 'hsbc',
      amount: 7000,
      date: '2024-03-01',
      payee: payeeFor.hsbc,
      imported_payee: 'JOHN SMITH',
    });

    const [problem] = await checkTransfers({ startDate });
    expect(problem).toMatchObject({ type: 'self', fixes: ['unmark'] });
    await fixTransferProblem({ key: problem.key, fix: 'unmark' });

    const fixed = await get('self');
    expect(fixed.transfer_id).toBeFalsy();
    const payee = await db.getPayee(fixed.payee as string);
    expect(payee?.name).toBe('JOHN SMITH');
    expect(payee?.transfer_acct).toBeFalsy();
  });

  test('repairs a side that does not point back', async () => {
    await prepareDatabase();
    await db.insertTransaction({
      id: 'a',
      account: 'hsbc',
      amount: -1000,
      date: '2024-03-01',
      payee: payeeFor.bank2,
      transfer_id: 'b',
    });
    await db.insertTransaction({
      id: 'b',
      account: 'bank2',
      amount: 1000,
      date: '2024-03-01',
    });

    const [problem, ...rest] = await checkTransfers({ startDate });
    expect(rest).toEqual([]);
    expect(problem).toMatchObject({
      type: 'broken',
      fixes: ['repair', 'unmark'],
    });
    await fixTransferProblem({ key: problem.key, fix: 'repair' });
    expect((await get('b')).transfer_id).toBe('a');
    expect((await get('b')).payee).toBe(payeeFor.hsbc);
    expect(await checkTransfers({ startDate })).toEqual([]);
  });

  test('reports mismatched amounts once and fixes the chosen side', async () => {
    await prepareDatabase();
    await db.insertTransaction({
      id: 'a',
      account: 'hsbc',
      amount: -1000,
      date: '2024-03-01',
      payee: payeeFor.bank2,
      transfer_id: 'b',
      imported_payee: 'X',
    });
    await db.insertTransaction({
      id: 'b',
      account: 'bank2',
      amount: 900,
      date: '2024-03-20',
      payee: payeeFor.hsbc,
      transfer_id: 'a',
      imported_payee: 'Y',
    });

    const problems = await checkTransfers({ startDate });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      type: 'mismatch',
      amountDifference: -100,
      dayDifference: 19,
    });
    const keepA =
      problems[0].transaction.id === 'a' ? 'keep-transaction' : 'keep-other';
    await fixTransferProblem({ key: problems[0].key, fix: keepA });
    expect((await get('b')).amount).toBe(1000);
    expect((await get('b')).date).toBe('2024-03-01');
    expect(await checkTransfers({ startDate })).toEqual([]);
  });

  test('flags far-apart dates only when both sides were typed in', async () => {
    await prepareDatabase();
    // Typed in by hand, 20 days apart: worth a look
    await db.insertTransaction({
      id: 'a',
      account: 'hsbc',
      amount: -1000,
      date: '2024-03-01',
      payee: payeeFor.bank2,
      transfer_id: 'b',
    });
    await db.insertTransaction({
      id: 'b',
      account: 'bank2',
      amount: 1000,
      date: '2024-03-21',
      payee: payeeFor.hsbc,
      transfer_id: 'a',
    });
    // Both from bank files: the banks' own dates, left alone
    await db.insertTransaction({
      id: 'c',
      account: 'hsbc',
      amount: -2000,
      date: '2024-03-01',
      payee: payeeFor.bank2,
      transfer_id: 'd',
      imported_id: 'c1',
    });
    await db.insertTransaction({
      id: 'd',
      account: 'bank2',
      amount: 2000,
      date: '2024-03-21',
      payee: payeeFor.hsbc,
      transfer_id: 'c',
      imported_id: 'd1',
    });

    const problems = await checkTransfers({ startDate });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      key: 'mismatch:a:b',
      amountDifference: 0,
      dayDifference: 20,
    });
  });

  test('a dismissed problem is not reported again', async () => {
    await prepareDatabase();
    await db.insertTransaction({
      id: 'self',
      account: 'hsbc',
      amount: 7000,
      date: '2024-03-01',
      payee: payeeFor.hsbc,
    });
    const [problem] = await checkTransfers({ startDate });
    await dismissTransferProblem({ key: problem.key });
    expect(await checkTransfers({ startDate })).toEqual([]);
  });

  test('refuses a fix for a problem that no longer exists', async () => {
    await prepareDatabase();
    await expect(
      fixTransferProblem({ key: 'missing:nope', fix: 'unmark' }),
    ).rejects.toThrow('no longer exists');
  });
});
