import { createResolver } from '../shared/links.js';
import { dirname, isNote, noteTitle, joinPath, parseNote } from '../shared/parse.js';
import { searchNotes } from '../shared/search.js';

import { api, ApiError, OfflineError } from './api.js';
import * as db from './db.js';

const SAVE_DELAY = 700;

export const state = {
  ready: false,
  online: true,
  name: 'Vault',
  attachmentFolder: '',
  daily: { folder: '', format: 'YYYY-MM-DD' },
  files: new Map(),
  folders: new Set(),
};

const listeners = new Map();
export function on(event, fn) {
  listeners.set(event, [...(listeners.get(event) ?? []), fn]);
}
function emit(event, data) {
  for (const fn of listeners.get(event) ?? []) fn(data);
}

let resolver = null;
let backlinkIndex = null;
let openPath = null;

// path -> {content, base, edited, sent, saving, timer, conflict}
const drafts = new Map();

export const setOpenPath = path => (openPath = path);
export const hasDrafts = () => drafts.size > 0;
export const hasDraft = path => drafts.has(path);

function invalidate() {
  resolver = null;
  backlinkIndex = null;
  emit('vault');
}

export function resolveLink(target, from, kind) {
  resolver ??= createResolver(state.files.keys());
  return resolver.resolve(target, from, kind);
}

export function outgoing(path) {
  const found = new Set();
  for (const l of state.files.get(path)?.links ?? []) {
    const dest = resolveLink(l.target, path, l.kind);
    if (dest && dest !== path) found.add(dest);
  }
  return [...found];
}

export function backlinks(path) {
  if (!backlinkIndex) {
    backlinkIndex = new Map();
    for (const source of state.files.keys()) {
      for (const dest of outgoing(source)) {
        if (!backlinkIndex.has(dest)) backlinkIndex.set(dest, []);
        backlinkIndex.get(dest).push(source);
      }
    }
  }
  return backlinkIndex.get(path) ?? [];
}

function setOnline(online) {
  if (state.online === online) return;
  state.online = online;
  emit('status');
}

async function request(...args) {
  try {
    const result = await api(...args);
    setOnline(true);
    return result;
  } catch (err) {
    if (err instanceof OfflineError) setOnline(false);
    else setOnline(true);
    if (err.status === 401) emit('auth');
    throw err;
  }
}

function localEntry(path, content, version) {
  const meta = parseNote(content);
  return { path, version, mtime: Date.now(), size: content.length, ...meta };
}

function applySnapshot(snap) {
  state.name = snap.name;
  state.attachmentFolder = snap.attachmentFolder;
  state.daily = snap.daily;
  state.files = new Map(snap.files.map(f => [f.path, f]));
  state.folders = new Set(snap.folders);
  for (const [path, d] of drafts) {
    if (!state.files.has(path)) {
      state.files.set(path, localEntry(path, d.content, undefined));
    }
  }
  state.ready = true;
}

let persistTimer;
function persistSnapshot() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    const { name, attachmentFolder, daily, files, folders } = state;
    db.write([
      [
        'kv',
        'vault',
        { name, attachmentFolder, daily, files: [...files.values()], folders: [...folders] },
      ],
    ]).catch(console.error);
    syncOffline().catch(() => {});
  }, 1500);
}

let syncing = false;
/** Keeps a copy of every note on the device, fetching only what changed. */
async function syncOffline() {
  if (syncing || !state.online) return;
  syncing = true;
  try {
    const have = new Map(await db.entries('versions'));
    const gone = [...have.keys()].filter(p => !state.files.has(p));
    await db.write(gone.flatMap(p => [['notes', p], ['versions', p]]));
    const want = [...state.files.values()]
      .filter(f => f.version && have.get(f.path) !== f.version)
      .map(f => f.path);
    for (let i = 0; i < want.length; i += 100) {
      const notes = await request(
        'POST',
        '/api/notes',
        { paths: want.slice(i, i + 100) },
        { timeout: 60_000 },
      );
      await db.write(notes.flatMap(cacheOps));
    }
  } finally {
    syncing = false;
  }
}

const cacheOps = n => [
  ['notes', n.path, { path: n.path, version: n.version, content: n.content }],
  ['versions', n.path, n.version],
];

export async function loadCached() {
  for (const [path, d] of await db.entries('drafts')) {
    drafts.set(path, { ...d, edited: d.edited ?? 0 });
  }
  const snap = await db.get('kv', 'vault');
  if (!snap) return false;
  applySnapshot(snap);
  invalidate();
  return true;
}

export async function refresh() {
  applySnapshot(await request('GET', '/api/vault'));
  invalidate();
  if (openPath) emit('note', openPath);
  persistSnapshot();
  for (const path of drafts.keys()) scheduleSave(path, 0);
}

function applyChange({ changed, removed, folders }) {
  for (const p of removed) if (!drafts.has(p)) state.files.delete(p);
  for (const f of changed) state.files.set(f.path, f);
  if (folders) state.folders = new Set(folders);
  invalidate();
  for (const p of [...removed, ...changed.map(f => f.path)]) {
    if (p === openPath) emit('note', p);
  }
  persistSnapshot();
}

let events = null;
let lastEvent = 0;

export function connect() {
  events?.close();
  lastEvent = Date.now();
  events = new EventSource('/api/events');
  // Changes may have been missed while disconnected, so always reload.
  events.onopen = () => {
    lastEvent = Date.now();
    refresh().catch(() => {});
  };
  events.addEventListener('ping', () => (lastEvent = Date.now()));
  events.addEventListener('change', e => {
    lastEvent = Date.now();
    applyChange(JSON.parse(e.data));
  });
  events.onerror = () => {
    // Tells an expired session apart from an unreachable server.
    refresh().catch(() => {});
  };
}

export function disconnect() {
  events?.close();
  events = null;
}

// Phones suspend the page and can leave the stream silently dead.
function wake() {
  if (events && (events.readyState === 2 || Date.now() - lastEvent > 45_000)) connect();
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') wake();
  else for (const p of drafts.keys()) scheduleSave(p, 0);
});
window.addEventListener('online', () => events && connect());
setInterval(wake, 15_000);

export async function getNote(path) {
  const draft = drafts.get(path);
  if (draft) return { content: draft.content, version: draft.base };
  const known = state.files.get(path)?.version;
  const cached = await db.get('notes', path);
  if (cached && cached.version === known) return cached;
  try {
    const note = await request('GET', `/api/note?path=${encodeURIComponent(path)}`);
    db.write(cacheOps(note)).catch(() => {});
    return note;
  } catch (err) {
    if (err instanceof OfflineError && cached) return cached;
    throw err;
  }
}

export function saveStatus(path) {
  const d = drafts.get(path);
  if (d?.conflict) return 'conflict';
  if (d?.failed) return 'failed';
  if (d) return state.online ? 'saving' : 'local';
  return state.online ? 'saved' : 'offline';
}

function persistDraft(path) {
  const { content, base, edited } = drafts.get(path);
  return db.write([['drafts', path, { content, base, edited }]]).catch(console.error);
}

/** Records an edit. It is on this device at once and on the server shortly after. */
export function edit(path, content, base) {
  let d = drafts.get(path);
  if (!d) drafts.set(path, (d = { base }));
  d.content = content;
  d.edited = Date.now();
  d.failed = false;
  persistDraft(path);
  emit('status');
  scheduleSave(path);
}

function scheduleSave(path, delay = SAVE_DELAY) {
  const d = drafts.get(path);
  if (!d || d.conflict) return;
  clearTimeout(d.timer);
  d.timer = setTimeout(() => save(path), delay);
}

/** Resolves once this path has nothing left to save, or saving is blocked. */
export function save(path) {
  const d = drafts.get(path);
  if (!d || d.conflict) return Promise.resolve();
  clearTimeout(d.timer);
  d.saving ??= saveLoop(path, d).finally(() => (d.saving = null));
  return d.saving;
}

async function saveLoop(path, d) {
  while (drafts.get(path) === d && !d.conflict) {
    const content = d.content;
    d.sent = content;
    try {
      const { version } = await request('PUT', '/api/note', {
        path,
        content,
        baseVersion: d.base ?? null,
      });
      await saved(path, d, content, version);
    } catch (err) {
      if (err.status !== 409 || !('version' in (err.data ?? {}))) {
        d.failed = err instanceof ApiError && err.status !== 401;
        emit('status');
        return;
      }
      const server = err.data;
      if (server.content === d.sent) {
        // The save did arrive and only its answer was lost.
        await saved(path, d, server.content, server.version);
      } else if (server.content === null) {
        d.base = null;
        emit('toast', `"${noteTitle(path)}" was removed elsewhere; your edit was kept.`);
      } else {
        d.conflict = server;
        if (path !== openPath) await resolveConflict(path, 'both');
        emit('status');
        return;
      }
    }
  }
}

async function saved(path, d, content, version) {
  const known = state.files.get(path)?.version;
  const previous = d.base;
  d.base = version;
  const entry = localEntry(path, content, version);
  if (known === undefined || known === previous || known === null) {
    state.files.set(path, entry);
    invalidate();
  }
  const ops = cacheOps({ path, version, content });
  if (d.content === content) {
    drafts.delete(path);
    ops.push(['drafts', path]);
  }
  emit('saved', { path, version });
  emit('status');
  await db.write(ops).catch(console.error);
  if (drafts.has(path)) persistDraft(path);
  // Someone saved again right after us while our answer was in flight.
  if (!drafts.has(path) && ![undefined, previous, version].includes(known)) {
    emit('note', path);
  }
}

export function freePath(path) {
  if (!state.files.has(path)) return path;
  const dot = path.lastIndexOf('.');
  const [stem, ext] = dot > path.lastIndexOf('/') ? [path.slice(0, dot), path.slice(dot)] : [path, ''];
  let i = 1;
  while (state.files.has(`${stem} ${i}${ext}`)) i++;
  return `${stem} ${i}${ext}`;
}

/** choice: 'mine' | 'theirs' | 'both' */
export async function resolveConflict(path, choice) {
  const d = drafts.get(path);
  if (!d?.conflict) return;
  const server = d.conflict;
  if (choice === 'mine') {
    d.base = server.version;
    d.conflict = null;
    persistDraft(path);
    emit('status');
    return save(path);
  }
  if (choice === 'both') {
    const day = new Date().toISOString().slice(0, 10);
    const copy = freePath(path.replace(/\.md$/i, ` (conflict ${day}).md`));
    createNote(copy, d.content);
    emit('toast', `Your version was kept as "${noteTitle(copy)}".`);
  }
  drafts.delete(path);
  await db.write([['drafts', path], ...cacheOps({ path, ...server })]);
  const entry = localEntry(path, server.content, server.version);
  state.files.set(path, entry);
  invalidate();
  emit('note', path);
  emit('status');
}

/** Works offline too: the note is sent once the server is back. */
export function createNote(path, content = '') {
  state.files.set(path, localEntry(path, content, undefined));
  for (let dir = dirname(path); dir; dir = dirname(dir)) state.folders.add(dir);
  edit(path, content, null);
  save(path);
  invalidate();
}

async function settleDrafts(path) {
  const affected = [...drafts.keys()].filter(p => p === path || p.startsWith(`${path}/`));
  await Promise.all(affected.map(save));
  if (affected.some(p => drafts.has(p))) {
    throw new Error('Some edits here are not saved yet. Try again once they are.');
  }
}

export async function createFolder(path) {
  await request('POST', '/api/folder', { path });
  state.folders.add(path);
  invalidate();
}

export async function move(from, to) {
  // Every draft: a rename may rewrite links in any note.
  await Promise.all([...drafts.keys()].map(save));
  await settleDrafts(from);
  const result = await request('POST', '/api/move', { from, to }, { timeout: 60_000 });
  if (openPath === from) openPath = to;
  else if (openPath?.startsWith(`${from}/`)) openPath = to + openPath.slice(from.length);
  await refresh();
  return result;
}

export async function trash(path) {
  await settleDrafts(path);
  await request('POST', '/api/trash', { path });
  await refresh();
}

export async function upload(file, notePath) {
  const set = state.attachmentFolder.replace(/\/+$/, '');
  const noteDir = dirname(notePath);
  let dir = set;
  if (set === '.' || set === './') dir = noteDir;
  else if (set.startsWith('./')) dir = joinPath(noteDir, set.slice(2));
  dir = dir.replace(/^\/+/, '');
  let name = file.name.replace(/[\\/:*?"<>|#^[\]]/g, '-').replace(/^\.+/, '');
  if (!name || /^image\.\w+$/i.test(name)) {
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
    name = `Pasted image ${stamp}.${file.type.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png'}`;
  }
  const { path } = await request(
    'POST',
    `/api/upload?path=${encodeURIComponent(joinPath(dir, name))}`,
    file,
    { timeout: 180_000 },
  );
  if (!state.files.has(path)) {
    state.files.set(path, { path, mtime: Date.now(), size: file.size });
    invalidate();
  }
  return path;
}

export async function search(query) {
  try {
    return await request('GET', `/api/search?q=${encodeURIComponent(query)}`);
  } catch (err) {
    if (!(err instanceof OfflineError)) throw err;
    const notes = (await db.entries('notes'))
      .map(([, n]) => n)
      .filter(n => state.files.has(n.path))
      .map(n => ({ ...n, tags: state.files.get(n.path).tags ?? [] }));
    return searchNotes(notes, query);
  }
}

export async function login(password) {
  await api('POST', '/api/login', { password });
}

export async function logout() {
  await request('POST', '/api/logout');
  disconnect();
  clearTimeout(persistTimer);
  await db.clearAll();
  await globalThis.caches?.delete('homevault-files');
}

export function allTags() {
  const counts = new Map();
  for (const f of state.files.values()) {
    for (const t of f.tags ?? []) counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => a[0].localeCompare(b[0]));
}

export const notePaths = () => [...state.files.keys()].filter(isNote);
