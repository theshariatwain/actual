import { createHash, randomBytes } from 'node:crypto';
import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { createResolver, rewriteLinks } from '../shared/links.js';
import { basename, dirname, isNote, joinPath, parseNote } from '../shared/parse.js';
import { searchNotes } from '../shared/search.js';

const MAX_NOTE_BYTES = 5 * 1024 * 1024;

export class VaultError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function versionOf(content) {
  return createHash('sha256').update(content).digest('hex').slice(0, 20);
}

function decode(buffer) {
  // ignoreBOM keeps the BOM in the text, so saving does not alter the file.
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
}

export function checkPath(input) {
  if (typeof input !== 'string' || !input || input.length > 1000) {
    throw new VaultError(400, 'Invalid path');
  }
  const parts = input.split('/');
  // Dot-names cover "..", and also keep .obsidian, .git and .trash private.
  if (parts.some(p => !p.trim() || p.startsWith('.')) || /[\0\\]/.test(input)) {
    throw new VaultError(400, 'Invalid path');
  }
  return input;
}

export async function openVault(rootInput, { pollMs = 30_000 } = {}) {
  const root = await fs.realpath(rootInput);
  let files = new Map();
  let folders = new Set();
  const listeners = new Set();
  let queue = Promise.resolve();

  // Every disk mutation and rescan goes through here, one at a time.
  function locked(fn) {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  }

  async function abs(rel) {
    const full = path.join(root, checkPath(rel));
    // A symlink inside the vault must not lead outside of it.
    let probe = full;
    for (;;) {
      try {
        const real = await fs.realpath(probe);
        if (real !== root && !real.startsWith(root + path.sep)) {
          throw new VaultError(403, 'Path leads outside the vault');
        }
        return full;
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
        probe = path.dirname(probe);
      }
    }
  }

  function summary(entry) {
    const { path: p, mtime, size, version, meta } = entry;
    if (!meta) return { path: p, mtime, size };
    return {
      path: p,
      mtime,
      size,
      version,
      tags: meta.tags,
      aliases: meta.aliases,
      links: meta.links.map(({ target, kind }) => ({ target, kind })),
    };
  }

  async function readEntry(rel, stat) {
    const entry = { path: rel, mtime: stat.mtimeMs, size: stat.size };
    if (!isNote(rel) || stat.size > MAX_NOTE_BYTES) return entry;
    try {
      entry.content = decode(await fs.readFile(path.join(root, rel)));
    } catch (err) {
      // Not UTF-8: list it as a plain file rather than corrupt it on save.
      if (err instanceof TypeError) return entry;
      throw err;
    }
    entry.version = versionOf(entry.content);
    entry.meta = parseNote(entry.content);
    return entry;
  }

  async function walk(dir, nextFiles, nextFolders) {
    let dirents;
    try {
      dirents = await fs.readdir(path.join(root, dir), { withFileTypes: true });
    } catch (err) {
      if (dir && err.code === 'ENOENT') return;
      throw err;
    }
    for (const d of dirents) {
      if (d.name.startsWith('.') || d.name.includes('\\')) continue;
      const rel = joinPath(dir, d.name);
      if (d.isDirectory()) {
        nextFolders.add(rel);
        await walk(rel, nextFiles, nextFolders);
      } else if (d.isFile()) {
        try {
          const stat = await fs.stat(path.join(root, rel));
          const old = files.get(rel);
          const same = old && old.mtime === stat.mtimeMs && old.size === stat.size;
          nextFiles.set(rel, same ? old : await readEntry(rel, stat));
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
      }
    }
  }

  function emit(change) {
    for (const fn of listeners) fn(change);
  }

  async function rescan() {
    const nextFiles = new Map();
    const nextFolders = new Set();
    await walk('', nextFiles, nextFolders);
    const changed = [...nextFiles.values()].filter(e => files.get(e.path) !== e);
    const removed = [...files.keys()].filter(p => !nextFiles.has(p));
    const foldersChanged =
      nextFolders.size !== folders.size ||
      [...nextFolders].some(f => !folders.has(f));
    files = nextFiles;
    folders = nextFolders;
    await watchFolders();
    if (changed.length || removed.length || foldersChanged) {
      emit({
        changed: changed.map(summary),
        removed,
        folders: foldersChanged ? [...folders] : null,
      });
    }
  }

  async function reindex(rel) {
    const entry = await readEntry(rel, await fs.stat(path.join(root, rel)));
    files.set(rel, entry);
    emit({ changed: [summary(entry)], removed: [], folders: null });
  }

  async function writeAtomic(full, data) {
    const tmp = path.join(
      path.dirname(full),
      `.homevault-${randomBytes(6).toString('hex')}.tmp`,
    );
    const mode = await fs.stat(full).then(s => s.mode, () => undefined);
    try {
      const handle = await fs.open(tmp, 'wx', 0o644);
      try {
        await handle.writeFile(data);
        if (mode !== undefined) await handle.chmod(mode & 0o777);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(tmp, full);
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    }
  }

  const exists = full => fs.lstat(full).then(() => true, () => false);

  async function readCurrent(full) {
    try {
      const content = decode(await fs.readFile(full));
      return { content, version: versionOf(content) };
    } catch (err) {
      if (err.code === 'ENOENT') return { content: null, version: null };
      if (err instanceof TypeError) {
        throw new VaultError(415, 'This file is not UTF-8 text');
      }
      throw err;
    }
  }

  function requireNote(rel) {
    if (!isNote(checkPath(rel))) throw new VaultError(400, 'Not a Markdown file');
  }

  async function readNote(rel) {
    requireNote(rel);
    const current = await readCurrent(await abs(rel));
    if (current.content === null) throw new VaultError(404, 'Note not found');
    return { path: rel, ...current };
  }

  /** baseVersion is the version the edit started from; null means "new note". */
  function writeNote(rel, content, baseVersion) {
    return locked(async () => {
      requireNote(rel);
      const full = await abs(rel);
      const current = await readCurrent(full);
      if (current.version !== (baseVersion ?? null)) {
        throw new VaultError(409, 'The note changed elsewhere', current);
      }
      await fs.mkdir(path.dirname(full), { recursive: true });
      await writeAtomic(full, content);
      await reindex(rel);
      if (!folders.has(dirname(rel)) && dirname(rel)) await rescan();
      // Not the indexed version: another program may have written since, and
      // claiming its text as this client's base would let it be overwritten.
      return { path: rel, version: versionOf(content) };
    });
  }

  function createFolder(rel) {
    return locked(async () => {
      const full = await abs(rel);
      if (await exists(full)) throw new VaultError(409, 'That name is taken');
      await fs.mkdir(full, { recursive: true });
      await rescan();
    });
  }

  function move(from, to) {
    return locked(async () => {
      const src = await abs(from);
      const dest = await abs(to);
      if (from === to) return { updated: 0 };
      if (to.startsWith(`${from}/`)) {
        throw new VaultError(400, 'A folder cannot be moved into itself');
      }
      if (!(await exists(src))) throw new VaultError(404, 'Not found');
      if (await exists(dest)) {
        const [a, b] = await Promise.all([fs.lstat(src), fs.lstat(dest)]);
        // The same inode means a case-only rename on a case-insensitive disk.
        if (a.ino !== b.ino || a.dev !== b.dev) {
          throw new VaultError(409, 'That name is taken');
        }
      }
      await rescan();
      const oldPaths = [...files.keys()];
      const relocate = p =>
        p === from
          ? to
          : p.startsWith(`${from}/`)
            ? to + p.slice(from.length)
            : p;

      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.rename(src, dest);

      const before = createResolver(oldPaths);
      const after = createResolver(oldPaths.map(relocate));
      let updated = 0;
      for (const oldSource of oldPaths) {
        const entry = files.get(oldSource);
        if (!entry.meta?.links.length) continue;
        const newSource = relocate(oldSource);
        const args = { oldSource, newSource, before, after, relocate };
        if (rewriteLinks(entry.content, args) === entry.content) continue;
        const full = path.join(root, newSource);
        const { content } = await readCurrent(full);
        if (content === null) continue;
        await writeAtomic(full, rewriteLinks(content, args));
        updated++;
      }
      await rescan();
      return { updated };
    });
  }

  function trash(rel) {
    return locked(async () => {
      const full = await abs(rel);
      if (!(await exists(full))) throw new VaultError(404, 'Not found');
      let dest = path.join(root, '.trash', rel);
      if (await exists(dest)) {
        const { dir, name, ext } = path.parse(dest);
        dest = path.join(dir, `${name} ${Date.now()}${ext}`);
      }
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.rename(full, dest);
      await rescan();
    });
  }

  function addAttachment(rel, data) {
    return locked(async () => {
      if (isNote(checkPath(rel))) throw new VaultError(400, 'Use the note API');
      const ext = path.extname(rel);
      const stem = rel.slice(0, rel.length - ext.length);
      let target = rel;
      for (let i = 1; await exists(await abs(target)); i++) {
        target = `${stem} ${i}${ext}`;
      }
      const full = await abs(target);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await writeAtomic(full, data);
      await rescan();
      return { path: target };
    });
  }

  async function obsidianConfig(name) {
    try {
      const file = path.join(root, '.obsidian', name);
      return JSON.parse(await fs.readFile(file, 'utf8')) ?? {};
    } catch {
      return {};
    }
  }

  async function snapshot() {
    const [app, daily] = await Promise.all([
      obsidianConfig('app.json'),
      obsidianConfig('daily-notes.json'),
    ]);
    return {
      name: basename(root),
      files: [...files.values()].map(summary),
      folders: [...folders],
      attachmentFolder: String(app.attachmentFolderPath ?? ''),
      daily: {
        folder: String(daily.folder ?? ''),
        format: String(daily.format || 'YYYY-MM-DD'),
      },
    };
  }

  function search(query) {
    const notes = [];
    for (const e of files.values()) {
      if (e.meta) notes.push({ path: e.path, content: e.content, tags: e.meta.tags });
    }
    return searchNotes(notes, query);
  }

  function noteContents(paths) {
    return paths.flatMap(p => {
      const e = files.get(p);
      return e?.meta ? [{ path: p, version: e.version, content: e.content }] : [];
    });
  }

  let timer = null;
  const watchers = new Map();
  const onEvent = (_event, name) => {
    if (name && String(name).startsWith('.')) return;
    clearTimeout(timer);
    timer = setTimeout(refresh, 250);
  };

  // One watcher per folder: Node's recursive mode follows inodes on Linux and
  // loses a file once an atomic save has replaced it.
  async function watchFolders() {
    const unwatch = dir => {
      watchers.get(dir)?.watcher.close();
      watchers.delete(dir);
    };
    for (const dir of [...watchers.keys()]) {
      if (dir && !folders.has(dir)) unwatch(dir);
    }
    for (const dir of ['', ...folders]) {
      const full = path.join(root, dir);
      try {
        // A recreated folder needs a new watcher. It may even get the old
        // inode number back, so the creation time has to match as well.
        const { ino, birthtimeMs } = await fs.stat(full);
        const id = `${ino}:${birthtimeMs}`;
        if (watchers.get(dir)?.id === id) continue;
        unwatch(dir);
        if (closed) return;
        const watcher = watch(full, onEvent);
        watcher.on('error', () => unwatch(dir));
        watchers.set(dir, { id, watcher });
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        if (!watchWarned) {
          console.error(`Cannot watch every folder, so some changes show up late: ${err.message}`);
        }
        watchWarned = true;
        break;
      }
    }
  }
  let closed = false;
  let watchWarned = false;

  const refresh = () =>
    locked(rescan).catch(err => {
      // E.g. an unmounted disk: keep the last good index rather than
      // telling every client that the whole vault was deleted.
      console.error(`Could not scan the vault: ${err.message}`);
    });

  await locked(rescan);
  // Watchers miss events on network disks and when inotify limits are hit.
  const poll = setInterval(refresh, pollMs);

  return {
    root,
    abs,
    snapshot,
    search,
    noteContents,
    readNote,
    writeNote,
    createFolder,
    move,
    trash,
    addAttachment,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    close() {
      closed = true;
      clearTimeout(timer);
      clearInterval(poll);
      for (const { watcher } of watchers.values()) watcher.close();
      return queue;
    },
  };
}
