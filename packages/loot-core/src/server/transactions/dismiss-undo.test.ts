import * as db from '#server/db';
import { mutator } from '#server/mutators';
import { undo, undoable } from '#server/undo';

import { CHECK_DISMISSED_PREF_ID, dismissTransferProblem } from './check-transfers';
import {
  DISMISSED_PREF_ID,
  dismissTransferCandidate,
  pairKey,
} from './find-transfers';

beforeEach(global.emptyDatabase());

async function readList(prefId: string) {
  const row = await db.first<Pick<db.DbPreference, 'value'>>(
    'SELECT value FROM preferences WHERE id = ?',
    [prefId],
  );
  return row ? JSON.parse(row.value) : null;
}

const dismissProblem = mutator(undoable(dismissTransferProblem));
const dismissCandidate = mutator(undoable(dismissTransferCandidate));

describe('undoing a dismissal', () => {
  it('undoes the first "This is fine" without an error', async () => {
    await dismissProblem({ key: 'missing:a' });
    expect(await readList(CHECK_DISMISSED_PREF_ID)).toEqual(['missing:a']);

    await undo();
    expect(await readList(CHECK_DISMISSED_PREF_ID)).toEqual([]);
  });

  it('undoes only the latest dismissal', async () => {
    await dismissProblem({ key: 'missing:a' });
    await dismissProblem({ key: 'missing:b' });

    await undo();
    expect(await readList(CHECK_DISMISSED_PREF_ID)).toEqual(['missing:a']);
  });

  it('undoes the first "Not a transfer" without an error', async () => {
    await dismissCandidate({ fromId: 'one', toId: 'two' });
    expect(await readList(DISMISSED_PREF_ID)).toEqual([pairKey('one', 'two')]);

    await undo();
    expect(await readList(DISMISSED_PREF_ID)).toEqual([]);
  });
});
