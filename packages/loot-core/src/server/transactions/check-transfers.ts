// Finds transfers that went wrong and offers a fix for each:
//
// - duplicate: Actual created one side of a transfer (from a rule or a
//   manual transfer) and the bank's own copy of that transaction was later
//   imported next to it instead of merging into it.
// - missing: a transaction marked as a transfer whose other side is gone.
// - self: a transfer from an account to itself.
// - broken: the other side exists but doesn't point back.
// - mismatch: both sides are linked but their amounts don't cancel out, or
//   their dates are far apart.
//
// Nothing changes until the user picks a fix.
import * as monthUtils from '#shared/months';
import * as db from '#server/db';

import {
  AUTO_LINK_MAX_DAYS,
  findTransferPartners,
  linkLoadedPair,
} from './find-transfers';
import { mergeTransactions } from './merge';

export const CHECK_DISMISSED_PREF_ID = 'transfer-check-dismissed';

// How far apart a created transfer side and the bank's copy may be to count
// as a likely duplicate. Wider than the import matching window (7 days),
// because a duplicate only exists when the import missed it.
export const DUPLICATE_MAX_DAYS = 30;

export type TransferProblemType =
  | 'duplicate'
  | 'missing'
  | 'self'
  | 'broken'
  | 'mismatch';

export type TransferProblemFix =
  // duplicate: keep the transfer, take the bank's details, delete the copy
  | 'merge'
  // missing / self / broken: link to an existing transaction
  | 'link'
  // missing: create the other side again
  | 'recreate'
  // missing / self / broken: make it an ordinary transaction
  | 'unmark'
  // broken: make the other side point back
  | 'repair'
  // mismatch: copy this side's amount and date to the other side
  | 'keep-transaction'
  | 'keep-other';

export type TransferProblemSide = {
  id: string;
  account: string;
  account_name: string;
  date: string;
  amount: number;
  payee_name: string | null;
  imported_payee: string | null;
  notes: string | null;
};

export type TransferProblem = {
  key: string;
  type: TransferProblemType;
  // The transaction marked as a transfer
  transaction: TransferProblemSide;
  // duplicate: the bank's copy; missing/self: a suggested partner;
  // broken/mismatch: the other side
  other: TransferProblemSide | null;
  // The account the transfer goes to, according to its payee
  target_account_name: string | null;
  dayDifference: number | null;
  amountDifference: number | null;
  fixes: TransferProblemFix[];
};

type TransferRow = {
  id: string;
  account: string;
  account_name: string;
  date: number;
  amount: number;
  payee_name: string | null;
  imported_id: string | null;
  imported_payee: string | null;
  notes: string | null;
  cleared: number;
  transfer_id: string | null;
  target_acct: string;
  target_name: string | null;
  target_alive: number | null;
  o_id: string | null;
  o_account: string | null;
  o_transfer_id: string | null;
  o_amount: number | null;
  o_date: number | null;
  o_imported: number | null;
};

type SideRow = {
  id: string;
  account: string;
  account_name: string;
  date: number;
  amount: number;
  payee_name: string | null;
  imported_id?: string | null;
  imported_payee: string | null;
  notes: string | null;
  cleared?: number;
  transfer_id?: string | null;
};

// Every live transaction whose payee is a transfer payee, with the
// transaction its transfer_id points to (if that is alive).
const TRANSFER_SQL = `
  SELECT t.id, t.account, a.name AS account_name, t.date, t.amount,
         p.name AS payee_name, t.imported_id, t.imported_payee, t.notes,
         t.cleared, t.transfer_id,
         p.transfer_acct AS target_acct, ta.name AS target_name,
         (ta.tombstone = 0) AS target_alive,
         o.id AS o_id, o.account AS o_account, o.transfer_id AS o_transfer_id,
         o.amount AS o_amount, o.date AS o_date,
         (o.imported_id IS NOT NULL OR o.imported_payee IS NOT NULL)
           AS o_imported
  FROM v_transactions_internal_alive t
  JOIN accounts a ON a.id = t.account AND a.tombstone = 0
  JOIN payees p ON p.id = t.payee AND p.transfer_acct IS NOT NULL
  LEFT JOIN accounts ta ON ta.id = p.transfer_acct
  LEFT JOIN v_transactions_internal_alive o ON o.id = t.transfer_id
  WHERE t.is_parent = 0
    AND t.date >= ?
`;

// Ordinary imported transactions: possible bank copies of a created side.
const IMPORTED_SQL = `
  SELECT t.id, t.account, a.name AS account_name, t.date, t.amount,
         p.name AS payee_name, t.imported_id, t.imported_payee, t.notes,
         t.cleared, t.transfer_id
  FROM v_transactions_internal_alive t
  JOIN accounts a ON a.id = t.account AND a.tombstone = 0
  LEFT JOIN payees p ON p.id = t.payee
  WHERE t.transfer_id IS NULL
    AND t.is_parent = 0
    AND t.is_child = 0
    AND (t.imported_id IS NOT NULL OR t.imported_payee IS NOT NULL)
    AND p.transfer_acct IS NULL
    AND COALESCE(t.starting_balance_flag, 0) = 0
    AND t.date >= ?
`;

function toSide(row: SideRow): TransferProblemSide {
  return {
    id: row.id,
    account: row.account,
    account_name: row.account_name,
    date: db.fromDateRepr(row.date),
    amount: row.amount,
    payee_name: row.payee_name || null,
    imported_payee: row.imported_payee || null,
    notes: row.notes || null,
  };
}

function daysBetween(a: number, b: number) {
  return Math.abs(
    monthUtils.differenceInCalendarDays(db.fromDateRepr(a), db.fromDateRepr(b)),
  );
}

async function getDismissed(): Promise<Set<string>> {
  const row = await db.first<Pick<db.DbPreference, 'value'>>(
    'SELECT value FROM preferences WHERE id = ?',
    [CHECK_DISMISSED_PREF_ID],
  );
  if (!row?.value) {
    return new Set();
  }
  try {
    const parsed = JSON.parse(row.value);
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    return new Set();
  }
}

async function getSide(id: string): Promise<SideRow | null> {
  return db.first<SideRow>(
    `SELECT t.id, t.account, a.name AS account_name, t.date, t.amount,
            p.name AS payee_name, t.imported_id, t.imported_payee, t.notes,
            t.cleared, t.transfer_id
     FROM v_transactions_internal_alive t
     JOIN accounts a ON a.id = t.account
     LEFT JOIN payees p ON p.id = t.payee
     WHERE t.id = ?`,
    [id],
  );
}

export async function checkTransfers({
  startDate,
}: { startDate?: string } = {}): Promise<TransferProblem[]> {
  const since = startDate ?? monthUtils.subDays(monthUtils.currentDay(), 365);
  // Look a little further back for the bank copies of duplicates, so a
  // transfer at the start of the window can still find its copy.
  const importedSince = monthUtils.subDays(since, DUPLICATE_MAX_DAYS);
  const transfers = await db.all<TransferRow>(TRANSFER_SQL, [
    db.toDateRepr(since),
  ]);
  const imported = await db.all<SideRow>(IMPORTED_SQL, [
    db.toDateRepr(importedSince),
  ]);
  const dismissed = await getDismissed();

  const problems: TransferProblem[] = [];
  const seenPairs = new Set<string>();
  const add = (problem: TransferProblem) => {
    if (!dismissed.has(problem.key)) {
      problems.push(problem);
    }
  };

  for (const row of transfers) {
    const base = {
      transaction: toSide(row),
      target_account_name: row.target_name,
    };

    if (row.target_acct === row.account) {
      const [partner] = await findTransferPartners(
        { id: row.id, account: row.account, amount: row.amount, date: row.date },
        null,
      );
      const other = partner ? await getSide(partner.id) : null;
      add({
        ...base,
        key: `self:${row.id}`,
        type: 'self',
        other: other ? toSide(other) : null,
        dayDifference: other ? daysBetween(other.date, row.date) : null,
        amountDifference: null,
        fixes: other ? ['link', 'unmark'] : ['unmark'],
      });
      continue;
    }

    if (!row.o_id) {
      // The other side is gone (or was never created).
      const [partner] = row.target_alive
        ? await findTransferPartners(
            {
              id: row.id,
              account: row.account,
              amount: row.amount,
              date: row.date,
            },
            row.target_acct,
          )
        : [];
      const other = partner ? await getSide(partner.id) : null;
      const fixes: TransferProblemFix[] = [];
      if (other) fixes.push('link');
      if (row.target_alive) fixes.push('recreate');
      fixes.push('unmark');
      add({
        ...base,
        key: `missing:${row.id}`,
        type: 'missing',
        other: other ? toSide(other) : null,
        dayDifference: other ? daysBetween(other.date, row.date) : null,
        amountDifference: null,
        fixes,
      });
      continue;
    }

    const pair = [row.id, row.o_id].sort().join(':');
    if (row.o_transfer_id !== row.id || row.o_account !== row.target_acct) {
      const other = await getSide(row.o_id);
      // The other side can be repaired when it isn't part of another
      // transfer and is in the account this transfer goes to.
      const otherIsFree =
        !row.o_transfer_id ||
        !(await db.first(
          'SELECT id FROM v_transactions_internal_alive WHERE id = ?',
          [row.o_transfer_id],
        ));
      const canRepair =
        otherIsFree &&
        row.o_account === row.target_acct &&
        row.o_amount === -row.amount;
      add({
        ...base,
        key: `broken:${row.id}`,
        type: 'broken',
        other: other ? toSide(other) : null,
        dayDifference: other ? daysBetween(other.date, row.date) : null,
        amountDifference: null,
        fixes: canRepair ? ['repair', 'unmark'] : ['unmark'],
      });
      continue;
    }

    // A properly linked pair: report it once.
    if (seenPairs.has(pair)) continue;
    seenPairs.add(pair);

    const amountDifference = row.amount + (row.o_amount ?? 0);
    const dayDifference = daysBetween(row.date, row.o_date ?? row.date);
    // A date from a bank file is the bank's own record, so a gap is only
    // worth a look when both dates were typed in by hand.
    const eitherImported =
      !!(row.imported_id || row.imported_payee) || !!row.o_imported;
    const datesFarApart =
      dayDifference > AUTO_LINK_MAX_DAYS && !eitherImported;
    if (amountDifference !== 0 || datesFarApart) {
      const other = await getSide(row.o_id);
      add({
        ...base,
        key: `mismatch:${pair}`,
        type: 'mismatch',
        other: other ? toSide(other) : null,
        dayDifference,
        amountDifference,
        fixes: ['keep-transaction', 'keep-other'],
      });
    }
  }

  // Sides of a properly linked transfer that Actual created itself (no bank
  // details) may have a bank copy that was imported next to them.
  const createdSides = await db.all<TransferRow>(
    `SELECT t.id, t.account, a.name AS account_name, t.date, t.amount,
            p.name AS payee_name, t.imported_id, t.imported_payee, t.notes,
            t.cleared, t.transfer_id, p.transfer_acct AS target_acct,
            ta.name AS target_name, 1 AS target_alive,
            NULL AS o_id, NULL AS o_account, NULL AS o_transfer_id,
            NULL AS o_amount, NULL AS o_date, NULL AS o_imported
     FROM v_transactions_internal_alive t
     JOIN accounts a ON a.id = t.account AND a.tombstone = 0
     JOIN payees p ON p.id = t.payee AND p.transfer_acct IS NOT NULL
     LEFT JOIN accounts ta ON ta.id = p.transfer_acct
     JOIN v_transactions_internal_alive o ON o.id = t.transfer_id
       AND o.transfer_id = t.id
     WHERE t.is_parent = 0 AND t.is_child = 0
       AND t.imported_id IS NULL AND t.imported_payee IS NULL
       AND t.date >= ?`,
    [db.toDateRepr(since)],
  );

  // Pair each created side with the closest ordinary imported transaction
  // of the same amount in the same account, one-to-one.
  type Candidate = { side: TransferRow; copy: SideRow; days: number };
  const candidates: Candidate[] = [];
  for (const side of createdSides) {
    for (const copy of imported) {
      if (copy.account !== side.account || copy.amount !== side.amount) {
        continue;
      }
      const days = daysBetween(copy.date, side.date);
      if (days > DUPLICATE_MAX_DAYS) continue;
      candidates.push({ side, copy, days });
    }
  }
  candidates.sort(
    (a, b) =>
      a.days - b.days ||
      a.side.id.localeCompare(b.side.id) ||
      a.copy.id.localeCompare(b.copy.id),
  );
  const used = new Set<string>();
  for (const { side, copy, days } of candidates) {
    if (used.has(side.id) || used.has(copy.id)) continue;
    used.add(side.id);
    used.add(copy.id);
    add({
      key: `duplicate:${side.id}:${copy.id}`,
      type: 'duplicate',
      transaction: toSide(side),
      other: toSide(copy),
      target_account_name: side.target_name,
      dayDifference: days,
      amountDifference: 0,
      fixes: ['merge'],
    });
  }

  const order: Record<TransferProblemType, number> = {
    duplicate: 0,
    missing: 1,
    self: 2,
    broken: 3,
    mismatch: 4,
  };
  problems.sort(
    (a, b) =>
      order[a.type] - order[b.type] ||
      (a.transaction.date < b.transaction.date ? 1 : -1),
  );
  return problems;
}

async function getTransferPayeeId(accountId: string) {
  const payee = await db.first<Pick<db.DbPayee, 'id'>>(
    'SELECT id FROM payees WHERE transfer_acct = ? AND tombstone = 0',
    [accountId],
  );
  if (!payee) {
    throw new Error(`No transfer payee exists for account ${accountId}`);
  }
  return payee.id;
}

// The payee an ordinary transaction would have had: the bank's payee name.
export async function payeeFromImportedName(transaction: {
  imported_payee?: string | null;
}): Promise<string | null> {
  const name = transaction.imported_payee?.trim();
  if (!name) {
    return null;
  }
  const existing = await db.getPayeeByName(name);
  return existing ? existing.id : db.insertPayee({ name });
}

async function accountIsOffBudget(accountId: string) {
  const account = await db.getAccount(accountId);
  return !!account?.offbudget;
}

async function unmark(id: string) {
  const row = await getSide(id);
  if (!row) throw new Error('The transaction no longer exists');
  const payee = await payeeFromImportedName(row);
  await db.updateTransaction({ id, payee, transfer_id: null });
}

async function recreate(problem: TransferProblem, targetAccount: string) {
  const t = problem.transaction;
  const fromPayee = await getTransferPayeeId(t.account);
  const id = await db.insertTransaction({
    account: targetAccount,
    amount: -t.amount,
    payee: fromPayee,
    date: t.date,
    transfer_id: t.id,
    notes: t.notes,
    cleared: false,
  });
  const sameBudgetStatus =
    (await accountIsOffBudget(t.account)) ===
    (await accountIsOffBudget(targetAccount));
  await db.updateTransaction({
    id: t.id,
    transfer_id: id,
    ...(sameBudgetStatus ? { category: null } : {}),
  });
  if (sameBudgetStatus) {
    await db.updateTransaction({ id, category: null });
  }
}

// Uses Actual's own merge, which keeps the imported copy (with the bank's
// date, payee name and imported id) and moves the transfer link onto it.
async function merge(problem: TransferProblem) {
  const side = await getSide(problem.transaction.id);
  const copy = problem.other ? await getSide(problem.other.id) : null;
  if (!side || !copy) {
    throw new Error('One of these transactions no longer exists');
  }
  if (copy.transfer_id || side.amount !== copy.amount) {
    throw new Error('These transactions changed since the check ran');
  }
  await mergeTransactions([{ id: side.id }, { id: copy.id }]);
}

async function keepSide(keepId: string, otherId: string) {
  const keep = await getSide(keepId);
  const other = await getSide(otherId);
  if (!keep || !other) {
    throw new Error('One of these transactions no longer exists');
  }
  await db.updateTransaction({
    id: other.id,
    amount: -keep.amount,
    date: db.fromDateRepr(keep.date),
  });
}

export async function fixTransferProblem({
  key,
  fix,
}: {
  key: string;
  fix: TransferProblemFix;
}) {
  // Look the problem up again rather than trusting the client's copy, so a
  // fix is never applied to data that changed in the meantime.
  const problems = await checkTransfers({ startDate: '1900-01-01' });
  const problem = problems.find(p => p.key === key);
  if (!problem) {
    throw new Error('This problem no longer exists. Run the check again.');
  }
  if (!problem.fixes.includes(fix)) {
    throw new Error(`"${fix}" does not apply to this problem`);
  }
  const t = problem.transaction;

  switch (fix) {
    case 'merge':
      await merge(problem);
      break;
    case 'unmark':
      await unmark(t.id);
      break;
    case 'link': {
      if (!problem.other) throw new Error('There is nothing to link to');
      await db.updateTransaction({ id: t.id, transfer_id: null });
      const a = await db.getTransaction(t.id);
      const b = await db.getTransaction(problem.other.id);
      if (!a || !b) throw new Error('One of these transactions is gone');
      await linkLoadedPair({ ...a, transfer_id: null }, b);
      break;
    }
    case 'recreate': {
      const row = await db.first<{ transfer_acct: string }>(
        `SELECT p.transfer_acct FROM v_transactions_internal_alive t
         JOIN payees p ON p.id = t.payee WHERE t.id = ?`,
        [t.id],
      );
      if (!row?.transfer_acct) throw new Error('This is not a transfer');
      await recreate(problem, row.transfer_acct);
      break;
    }
    case 'repair': {
      if (!problem.other) throw new Error('The other side is gone');
      await db.updateTransaction({
        id: problem.other.id,
        transfer_id: t.id,
        payee: await getTransferPayeeId(t.account),
      });
      break;
    }
    case 'keep-transaction':
    case 'keep-other': {
      if (!problem.other) throw new Error('The other side is gone');
      const [keepId, otherId] =
        fix === 'keep-transaction'
          ? [t.id, problem.other.id]
          : [problem.other.id, t.id];
      await keepSide(keepId, otherId);
      break;
    }
    default:
      throw new Error(`Unknown fix: ${fix satisfies never}`);
  }
  return { key, fix };
}

// Hides a problem the user says is fine, on every device.
export async function dismissTransferProblem({ key }: { key: string }) {
  const dismissed = await getDismissed();
  dismissed.add(key);
  await db.update('preferences', {
    id: CHECK_DISMISSED_PREF_ID,
    value: JSON.stringify([...dismissed]),
  });
}
