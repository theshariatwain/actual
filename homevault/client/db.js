// Small IndexedDB wrapper. Falls back to memory where storage is blocked
// (private windows), which only costs offline use.

const STORES = ['kv', 'notes', 'versions', 'drafts'];

function openDb() {
  return new Promise(resolve => {
    try {
      const req = indexedDB.open('homevault', 1);
      req.onupgradeneeded = () => {
        for (const s of STORES) req.result.createObjectStore(s);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

const dbPromise = openDb();
const memory = Object.fromEntries(STORES.map(s => [s, new Map()]));

const done = req =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

export async function get(store, key) {
  const db = await dbPromise;
  if (!db) return memory[store].get(key);
  return done(db.transaction(store).objectStore(store).get(key));
}

export async function entries(store) {
  const db = await dbPromise;
  if (!db) return [...memory[store]];
  const s = db.transaction(store).objectStore(store);
  const [keys, values] = await Promise.all([done(s.getAllKeys()), done(s.getAll())]);
  return keys.map((k, i) => [k, values[i]]);
}

/** Applies [store, key, value] writes together; an undefined value deletes. */
export async function write(ops) {
  if (!ops.length) return;
  const db = await dbPromise;
  if (!db) {
    for (const [store, key, value] of ops) {
      if (value === undefined) memory[store].delete(key);
      else memory[store].set(key, value);
    }
    return;
  }
  const tx = db.transaction([...new Set(ops.map(o => o[0]))], 'readwrite');
  for (const [store, key, value] of ops) {
    if (value === undefined) tx.objectStore(store).delete(key);
    else tx.objectStore(store).put(value, key);
  }
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}

export async function clearAll() {
  const db = await dbPromise;
  for (const s of STORES) memory[s].clear();
  if (!db) return;
  const tx = db.transaction(STORES, 'readwrite');
  for (const s of STORES) tx.objectStore(s).clear();
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}
