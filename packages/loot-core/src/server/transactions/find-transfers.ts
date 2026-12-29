// Finds pairs of ordinary transactions in two different accounts that look
// like the two sides of one transfer (for example, both sides imported from
// bank files), and links a confirmed pair into a real transfer without
// creating any new transactions.
import * as monthUtils from '#shared/months';
import * as db from '#server/db';
import { withMutatorContext } from '#server/mutators';

export const DISMISSED_PREF_ID = 'transfer-finder-dismissed';
export const DEFAULT_MAX_DAYS = 5;

export type TransferCandidateSide = {
  id: string;
  account: string;
  account_name: string;
  date: string;
  amount: number;
  payee_name: string | null;
  imported_payee: string | null;
  notes: string | null;
};

export type TransferCandidate = {
  // The side money leaves (negative amount)
  from: TransferCandidateSide;
  // The side money arrives (positive amount)
  to: TransferCandidateSide;
  dayDifference: number;
  // How many other possible partners either side had. Above 0 means the
  // suggestion is a best guess and is worth a closer look.
  alternatives: number;
};

type Row = {
  id: string;
  account: string;
  account_name: string;
  date: number;
  amount: number;
  payee_name: string | null;
  imported_payee: string | null;
  notes: string | null;
};

const CANDIDATE_SQL = `
  SELECT t.id, t.account, a.name AS account_name, t.date, t.amount,
         p.name AS payee_name, t.imported_payee, t.notes
  FROM v_transactions_internal_alive t
  JOIN accounts a ON a.id = t.account
  LEFT JOIN payees p ON p.id = t.payee
  WHERE t.transfer_id IS NULL
    AND t.is_parent = 0
    AND t.amount != 0
    AND COALESCE(t.starting_balance_flag, 0) = 0
    AND a.tombstone = 0
    AND a.closed = 0
    AND (p.transfer_acct IS NULL)
    AND t.date >= ?
`;

export function pairKey(idA: string, idB: string) {
  return [idA, idB].sort().join(':');
}

async function getDismissed(): Promise<Set<string>> {
  const row = await db.first<Pick<db.DbPreference, 'value'>>(
    'SELECT value FROM preferences WHERE id = ?',
    [DISMISSED_PREF_ID],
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

function toSide(row: Row): TransferCandidateSide {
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

export async function findTransferCandidates({
  maxDays = DEFAULT_MAX_DAYS,
  startDate,
}: { maxDays?: number; startDate?: string } = {}): Promise<
  TransferCandidate[]
> {
  const since = startDate ?? monthUtils.subDays(monthUtils.currentDay(), 365);
  const rows = await db.all<Row>(CANDIDATE_SQL, [db.toDateRepr(since)]);
  const dismissed = await getDismissed();

  // Bucket the incoming side by amount so each outgoing transaction only
  // looks at transactions of the exact opposite amount.
  const incomingByAmount = new Map<number, Row[]>();
  for (const row of rows) {
    if (row.amount > 0) {
      const list = incomingByAmount.get(row.amount) ?? [];
      list.push(row);
      incomingByAmount.set(row.amount, list);
    }
  }

  type Pair = { from: Row; to: Row; days: number };
  const pairs: Pair[] = [];
  const partnerCount = new Map<string, number>();
  const bump = (id: string) =>
    partnerCount.set(id, (partnerCount.get(id) ?? 0) + 1);

  for (const from of rows) {
    if (from.amount >= 0) continue;
    const fromDate = db.fromDateRepr(from.date);
    for (const to of incomingByAmount.get(-from.amount) ?? []) {
      if (to.account === from.account) continue;
      if (dismissed.has(pairKey(from.id, to.id))) continue;
      const days = Math.abs(
        monthUtils.differenceInCalendarDays(
          db.fromDateRepr(to.date),
          fromDate,
        ),
      );
      if (days > maxDays) continue;
      pairs.push({ from, to, days });
      bump(from.id);
      bump(to.id);
    }
  }

  // Greedy one-to-one assignment, closest dates first, so a transaction is
  // never suggested in two pairs at once.
  pairs.sort(
    (a, b) =>
      a.days - b.days ||
      b.from.date - a.from.date ||
      a.from.id.localeCompare(b.from.id) ||
      a.to.id.localeCompare(b.to.id),
  );
  const used = new Set<string>();
  const result: TransferCandidate[] = [];
  for (const pair of pairs) {
    if (used.has(pair.from.id) || used.has(pair.to.id)) continue;
    used.add(pair.from.id);
    used.add(pair.to.id);
    result.push({
      from: toSide(pair.from),
      to: toSide(pair.to),
      dayDifference: pair.days,
      alternatives:
        (partnerCount.get(pair.from.id) ?? 1) -
        1 +
        ((partnerCount.get(pair.to.id) ?? 1) - 1),
    });
  }

  result.sort((a, b) => (a.from.date < b.from.date ? 1 : -1));
  return result;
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

type LinkableTransaction = Pick<
  db.DbViewTransaction,
  'id' | 'account' | 'amount' | 'transfer_id' | 'is_parent'
>;

// Writes the link between two transactions that are already loaded. It
// reads nothing about the transactions themselves, so it is safe to call
// inside a batch, where earlier writes are not visible yet.
export async function linkLoadedPair(
  a: LinkableTransaction,
  b: LinkableTransaction,
) {
  if (a.account === b.account) {
    throw new Error('A transfer must be between two different accounts');
  }
  if (a.amount !== -b.amount || a.amount === 0) {
    throw new Error('Transfer sides must have opposite, non-zero amounts');
  }
  if (a.transfer_id || b.transfer_id) {
    throw new Error('One of these transactions is already a transfer');
  }
  if (a.is_parent || b.is_parent) {
    throw new Error('Split transactions cannot be linked as a whole');
  }

  const accountA = await db.getAccount(a.account);
  const accountB = await db.getAccount(b.account);
  const payeeForA = await getTransferPayeeId(b.account);
  const payeeForB = await getTransferPayeeId(a.account);

  // Same rule as transfer.ts: a transfer between two on-budget (or two
  // off-budget) accounts doesn't touch the budget, so it has no category.
  // An off-budget account never has categories.
  const sameBudgetStatus = !!accountA?.offbudget === !!accountB?.offbudget;
  const clearA = sameBudgetStatus || !!accountA?.offbudget;
  const clearB = sameBudgetStatus || !!accountB?.offbudget;

  await db.updateTransaction({
    id: a.id,
    payee: payeeForA,
    transfer_id: b.id,
    ...(clearA ? { category: null } : {}),
  });
  await db.updateTransaction({
    id: b.id,
    payee: payeeForB,
    transfer_id: a.id,
    ...(clearB ? { category: null } : {}),
  });

  return { payeeForA, payeeForB, clearA, clearB };
}

// Turns two existing transactions into the two sides of one transfer. Unlike
// setting a transfer payee in the UI, this keeps both transactions (with
// their imported ids, cleared state and notes) instead of creating a new one.
export async function linkTransactionsAsTransfer({
  fromId,
  toId,
}: {
  fromId: string;
  toId: string;
}) {
  const a = await db.getTransaction(fromId);
  const b = await db.getTransaction(toId);

  if (!a || !b) {
    throw new Error('Both transactions must exist to link them as a transfer');
  }
  await linkLoadedPair(a, b);
  return { fromId: a.id, toId: b.id };
}

export async function linkTransferCandidates({
  pairs,
}: {
  pairs: Array<{ fromId: string; toId: string }>;
}) {
  const linked: string[] = [];
  const errors: Array<{ fromId: string; toId: string; message: string }> = [];
  for (const pair of pairs) {
    try {
      await linkTransactionsAsTransfer(pair);
      linked.push(pairKey(pair.fromId, pair.toId));
    } catch (e) {
      errors.push({ ...pair, message: (e as Error).message });
    }
  }
  return { linked, errors };
}

// Remembers that a suggested pair is not a transfer, so it isn't suggested
// again. Stored as a synced preference so it applies on every device.
export async function dismissTransferCandidate({
  fromId,
  toId,
}: {
  fromId: string;
  toId: string;
}) {
  const dismissed = await getDismissed();
  dismissed.add(pairKey(fromId, toId));
  await saveDismissedList(DISMISSED_PREF_ID, dismissed);
}

// Saves a list of dismissed keys in the preferences table. Undo can only put
// back an earlier value of a preference, not remove the row (preferences have
// no tombstone column), so the first save creates the row empty outside undo
// tracking. Undoing a dismissal then restores the earlier list.
export async function saveDismissedList(prefId: string, keys: Set<string>) {
  const existing = await db.first<Pick<db.DbPreference, 'id'>>(
    'SELECT id FROM preferences WHERE id = ?',
    [prefId],
  );
  if (!existing) {
    await withMutatorContext({ undoListening: false }, () =>
      db.update('preferences', { id: prefId, value: '[]' }),
    );
  }
  await db.update('preferences', {
    id: prefId,
    value: JSON.stringify([...keys]),
  });
}

// How far apart (in days) the two sides of a transfer may be when a rule or
// a manual payee change links them automatically. Matches the window Actual
// already uses to match imported transactions.
export const AUTO_LINK_MAX_DAYS = 7;

// Transactions currently being linked inside the running batch. Writes in a
// batch are not visible until it ends, so this stops two transactions from
// claiming the same partner. Cleared by batchUpdateTransactions.
const claimed = new Set<string>();

export function isClaimedForTransfer(id: string) {
  return claimed.has(id);
}

export function claimForTransfer(...ids: string[]) {
  ids.forEach(id => claimed.add(id));
}

export function resetTransferClaims() {
  claimed.clear();
}

type PartnerRow = Pick<
  db.DbViewTransaction,
  'id' | 'account' | 'amount' | 'transfer_id' | 'is_parent' | 'date'
>;

// Finds unlinked transactions that could be the other side of `transaction`:
// the opposite amount, within AUTO_LINK_MAX_DAYS, closest date first. With
// `accountId` it only looks in that account; otherwise in every other open
// account.
export async function findTransferPartners(
  transaction: Pick<db.DbViewTransaction, 'id' | 'account' | 'amount'> & {
    date: string | number;
  },
  accountId: string | null,
): Promise<PartnerRow[]> {
  const date =
    typeof transaction.date === 'number'
      ? db.fromDateRepr(transaction.date)
      : transaction.date;
  const rows = await db.all<PartnerRow>(
    `SELECT t.id, t.account, t.amount, t.transfer_id, t.is_parent, t.date
     FROM v_transactions_internal_alive t
     JOIN accounts a ON a.id = t.account
     LEFT JOIN payees p ON p.id = t.payee
     WHERE t.amount = ?
       AND t.id != ?
       AND t.account != ?
       AND (? IS NULL OR t.account = ?)
       AND t.transfer_id IS NULL
       AND t.is_parent = 0
       AND COALESCE(t.starting_balance_flag, 0) = 0
       AND a.tombstone = 0
       AND a.closed = 0
       AND p.transfer_acct IS NULL
       AND t.date >= ? AND t.date <= ?`,
    [
      -transaction.amount,
      transaction.id,
      transaction.account,
      accountId,
      accountId,
      db.toDateRepr(monthUtils.subDays(date, AUTO_LINK_MAX_DAYS)),
      db.toDateRepr(monthUtils.addDays(date, AUTO_LINK_MAX_DAYS)),
    ],
  );
  const distance = (row: PartnerRow) =>
    Math.abs(
      monthUtils.differenceInCalendarDays(db.fromDateRepr(row.date), date),
    );
  return rows
    .filter(row => !claimed.has(row.id))
    .sort((a, b) => distance(a) - distance(b) || a.id.localeCompare(b.id));
}
