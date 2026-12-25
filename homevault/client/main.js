import './app.css';

import { basename, dirname, isNote, joinPath, noteTitle, parseHeadings, parseLinks } from '../shared/parse.js';

import { fileUrl, OfflineError } from './api.js';
import { createEditor } from './editor.js';
import { openGraph } from './graph.js';
import { findAnchor, noteHref, renderNote } from './markdown.js';
import * as store from './store.js';
import { confirm, h, icon, iconButton, menu, pick, prompt, toast } from './ui.js';

const { state } = store;
const $ = id => document.getElementById(id);
const local = {
  get: (k, fallback) => {
    try {
      return JSON.parse(localStorage.getItem(`hv.${k}`)) ?? fallback;
    } catch {
      return fallback;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem(`hv.${k}`, JSON.stringify(v));
    } catch {
      // Preferences only; the app works without them.
    }
  },
};

const expanded = new Set(local.get('expanded', []));
let current = null; // {path, content, base}
let mode = local.get('mode', 'read');
let tab = 'files';
let closeGraph = null;
let editor = null;
let openToken = 0;

const report = fn => async (...args) => {
  try {
    return await fn(...args);
  } catch (err) {
    if (err.status !== 401) toast(err.message);
    if (!(err instanceof OfflineError) && !err.status) console.error(err);
  }
};

// ---------- Layout ----------

const el = {
  tabs: h('div', { class: 'tabs', role: 'tablist' }),
  panel: h('div', { class: 'panel' }),
  crumb: h('button', { class: 'crumb', type: 'button', onclick: () => current && report(renameEntry)(current.path) }),
  status: h('span', { class: 'status', role: 'status' }),
  banner: h('div', { class: 'banner', role: 'alert', hidden: true }),
  reader: h('div', { class: 'reader', tabindex: '-1' }),
  editor: h('div', { class: 'editor' }),
  format: h('div', { class: 'format', role: 'toolbar', 'aria-label': 'Formatting' }),
  empty: h('div', { class: 'empty-state' }),
  graph: h('div', { class: 'graph' }),
  modeButton: iconButton('edit', 'Edit', () => setMode(mode === 'read' ? 'edit' : 'read')),
};
const searchInput = h('input', {
  type: 'search', placeholder: 'Search notes', 'aria-label': 'Search notes', autocapitalize: 'off', autocomplete: 'off',
  oninput: () => scheduleSearch(),
});
const searchResults = h('div', { class: 'results' });

function buildLayout() {
  $('left').append(
    h('div', { class: 'side-head' },
      h('strong', { id: 'vault-name' }),
      iconButton('newNote', 'New note', () => report(newNote)('')),
      iconButton('newFolder', 'New folder', () => report(newFolder)('')),
      iconButton('calendar', "Today's note", report(openDaily)),
      iconButton('graph', 'Graph view', () => { location.hash = '#/graph'; })),
    el.tabs,
    el.panel,
    h('div', { class: 'side-foot' },
      h('span', { id: 'connection' }),
      iconButton('settings', 'Settings', e => settingsMenu(e.currentTarget))),
  );
  $('main').append(
    h('header', {},
      iconButton('menu', 'Show or hide the sidebar', () => toggleSide('left')),
      iconButton('back', 'Back', () => window.history.back(), { class: 'icon-button wide-only' }),
      iconButton('forward', 'Forward', () => window.history.forward(), { class: 'icon-button wide-only' }),
      el.crumb,
      el.status,
      iconButton('search', 'Open a note (Ctrl or ⌘ O)', () => report(quickOpen)()),
      el.modeButton,
      iconButton('info', 'Show or hide outline and backlinks', () => toggleSide('right')),
      iconButton('more', 'More', e => current && menu(e.currentTarget, entryItems(current.path, false)))),
    el.banner, el.reader, el.editor, el.format, el.empty, el.graph,
  );
  for (const [id, name, label] of [['files', 'folder', 'Files'], ['search', 'search', 'Search'], ['tags', 'tag', 'Tags']]) {
    el.tabs.append(
      h('button', { type: 'button', role: 'tab', dataset: { tab: id }, onclick: () => showTab(id) }, icon(name), label),
    );
  }
  $('scrim').addEventListener('click', closeDrawers);

  editor = createEditor({
    parent: el.editor,
    onChange: content => {
      if (!current) return;
      current.content = content;
      store.edit(current.path, content, current.base);
      schedulePanel();
    },
    onOpenLink: raw => {
      const [target, sub = ''] = raw.split(/#(.*)/s);
      openTarget(target.trim(), sub);
    },
    onFiles: report(async (files, pos) => {
      const path = current.path;
      const names = [];
      for (const f of files) names.push(await store.upload(f, path));
      if (current?.path !== path) return;
      editor.insert(names.map(p => `![[${linkText(p)}]]`).join('\n'), pos);
    }),
    getLinks: () =>
      [...state.files.values()].flatMap(f => {
        const insert = linkText(f.path);
        const label = isNote(f.path) ? noteTitle(f.path) : basename(f.path);
        return [
          { label, insert, detail: dirname(f.path) },
          ...(f.aliases ?? []).map(a => ({ label: a, insert: `${insert}|${a}`, detail: label })),
        ];
      }),
    getTags: () => store.allTags().map(([t]) => t),
  });

  const filePicker = h('input', {
    type: 'file', multiple: true, hidden: true,
    onchange: report(async e => {
      const path = current?.path;
      const files = [...e.target.files];
      e.target.value = '';
      for (const f of files) {
        const saved = await store.upload(f, path);
        if (current?.path === path) editor.insert(`![[${linkText(saved)}]]\n`);
      }
    }),
  });
  const { commands } = editor;
  const tool = (label, content, run) =>
    h('button', {
      type: 'button', 'aria-label': label, title: label,
      // Keeps focus, and so the phone keyboard, in the editor.
      onpointerdown: e => e.preventDefault(),
      onmousedown: e => e.preventDefault(),
      onclick: run,
    }, content);
  el.format.append(
    tool('Link a note', '[[ ]]', commands.link),
    tool('Bold', h('b', {}, 'B'), commands.bold),
    tool('Checkbox', icon('check'), commands.task),
    tool('List', icon('list'), commands.bullet),
    tool('Outdent', '⇤', commands.outdent),
    tool('Indent', '⇥', commands.indent),
    tool('Add a file', icon('image'), () => filePicker.click()),
    filePicker,
  );
}

/** The shortest text that links to `path`: its name, or its full path if ambiguous. */
function linkText(path) {
  const full = isNote(path) ? path.replace(/\.md$/i, '') : path;
  const short = basename(full);
  return store.resolveLink(short, current?.path ?? '') === path ? short : full;
}

const narrow = matchMedia('(max-width: 760px)');
function toggleSide(side) {
  const { dataset } = document.body;
  if (narrow.matches) {
    dataset.drawer = dataset.drawer === side ? '' : side;
    return;
  }
  const key = side === 'left' ? 'hideLeft' : 'showRight';
  dataset[key] = dataset[key] === 'true' ? 'false' : 'true';
  local.set(key, dataset[key]);
}
function closeDrawers() {
  document.body.dataset.drawer = '';
}

function applyTheme() {
  const theme = local.get('theme', 'system');
  if (theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

function settingsMenu(anchor) {
  const theme = local.get('theme', 'system');
  const setTheme = value => () => {
    local.set('theme', value);
    applyTheme();
  };
  const sort = local.get('sort', 'name');
  const setSort = value => () => {
    local.set('sort', value);
    renderTab();
  };
  menu(anchor, [
    { label: 'Match system theme', checked: theme === 'system', action: setTheme('system') },
    { label: 'Light', checked: theme === 'light', action: setTheme('light') },
    { label: 'Dark', checked: theme === 'dark', action: setTheme('dark') },
    null,
    { label: 'Sort files by name', checked: sort === 'name', action: setSort('name') },
    { label: 'Sort files by last change', checked: sort === 'mtime', action: setSort('mtime') },
    null,
    { label: 'Sign out on this device', danger: true, action: report(signOut) },
  ]);
}

async function signOut() {
  const ok = await confirm({
    title: 'Sign out?',
    text: store.hasDrafts()
      ? 'Some edits have not reached your Linux machine yet. Signing out deletes them.'
      : 'The offline copy of your notes is removed from this device. The vault itself is not touched.',
    action: 'Sign out',
  });
  if (!ok) return;
  await store.logout();
  location.replace('/');
  location.reload();
}

// ---------- Sidebar ----------

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function showTab(id) {
  tab = id;
  renderTab();
  if (id === 'search') searchInput.focus();
}

function renderTab() {
  for (const b of el.tabs.children) b.setAttribute('aria-selected', b.dataset.tab === tab);
  const { scrollTop } = el.panel;
  if (tab === 'files') el.panel.replaceChildren(buildTree());
  if (tab === 'search') {
    if (!searchInput.isConnected) el.panel.replaceChildren(searchInput, searchResults);
  }
  if (tab === 'tags') {
    const tags = store.allTags();
    el.panel.replaceChildren(
      ...tags.map(([t, n]) =>
        h('button', { type: 'button', class: 'row', onclick: () => searchFor(`#${t}`) },
          h('span', { class: 'name' }, `#${t}`), h('small', {}, n))),
    );
    if (!tags.length) el.panel.append(h('p', { class: 'hint' }, 'Tags such as #idea in your notes show up here.'));
  }
  el.panel.scrollTop = scrollTop;
}

function buildTree() {
  const children = new Map([['', { folders: [], files: [] }]]);
  const node = p => {
    if (!children.has(p)) children.set(p, { folders: [], files: [] });
    return children.get(p);
  };
  for (const f of state.folders) node(dirname(f)).folders.push(f);
  for (const f of state.files.values()) node(dirname(f.path)).files.push(f);
  const byTime = local.get('sort', 'name') === 'mtime';

  const rows = [];
  (function walk(dir, depth) {
    const { folders, files } = node(dir);
    folders.sort((a, b) => collator.compare(basename(a), basename(b)));
    files.sort((a, b) => (byTime && b.mtime - a.mtime) || collator.compare(basename(a.path), basename(b.path)));
    for (const f of folders) {
      const open = expanded.has(f);
      rows.push(treeRow(f, depth, { folder: true, open }));
      if (open) walk(f, depth + 1);
    }
    for (const f of files) rows.push(treeRow(f.path, depth, {}));
  })('', 0);

  const tree = h('div', { class: 'tree' }, rows);
  if (!rows.length) tree.append(h('p', { class: 'hint' }, 'This vault is empty. Create your first note with the pencil button above.'));
  dropTarget(tree, '');
  return tree;
}

function treeRow(path, depth, { folder, open }) {
  const note = isNote(path);
  const ext = !folder && !note ? path.split('.').pop() : '';
  const name = folder ? basename(path) : note ? noteTitle(path) : basename(path);
  const row = h('div', {
    class: `row tree-row${current?.path === path ? ' active' : ''}`,
    style: `--depth:${depth}`, draggable: 'true',
    ondragstart: e => {
      e.dataTransfer.setData('application/x-homevault', path);
      e.dataTransfer.effectAllowed = 'move';
    },
    oncontextmenu: e => {
      e.preventDefault();
      menu({ x: e.clientX, y: e.clientY }, entryItems(path, folder));
    },
  },
  h('button', {
    type: 'button', class: 'name', 'aria-expanded': folder ? String(open) : null,
    'aria-current': current?.path === path ? 'page' : null,
    onclick: () => {
      if (folder) toggleFolder(path);
      else if (note) go(path);
      else window.open(fileUrl(path), '_blank', 'noopener');
    },
  }, folder ? icon('chevron') : h('span', { class: 'gap' }), h('span', { class: 'label' }, name), ext && h('small', {}, ext.toUpperCase().slice(0, 5))),
  iconButton('more', `Actions for ${name}`, e => menu(e.currentTarget, entryItems(path, folder))));
  if (folder) dropTarget(row, path);
  return row;
}

function toggleFolder(path, open = !expanded.has(path)) {
  if (open) expanded.add(path);
  else expanded.delete(path);
  local.set('expanded', [...expanded]);
  renderTab();
}

function dropTarget(node, folder) {
  const accepts = e => e.dataTransfer.types.includes('application/x-homevault');
  node.addEventListener('dragover', e => {
    if (!accepts(e)) return;
    e.preventDefault();
    e.stopPropagation();
    document.querySelector('.drop')?.classList.remove('drop');
    node.classList.add('drop');
  });
  node.addEventListener('dragleave', () => node.classList.remove('drop'));
  node.addEventListener('drop', e => {
    if (!accepts(e)) return;
    e.preventDefault();
    e.stopPropagation();
    node.classList.remove('drop');
    report(moveTo)(e.dataTransfer.getData('application/x-homevault'), folder);
  });
}

// ---------- Search ----------

let searchTimer;
let searchToken = 0;
function scheduleSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(report(runSearch), 180);
}

async function runSearch() {
  const query = searchInput.value.trim();
  const token = ++searchToken;
  const results = query ? await store.search(query) : [];
  if (token !== searchToken) return;
  if (!query) {
    return searchResults.replaceChildren(
      h('p', { class: 'hint' }, 'Try "an exact phrase", #tag, path:folder, or -word to leave something out.'),
    );
  }
  searchResults.replaceChildren(
    h('p', { class: 'hint' }, results.length ? `${results.length}${results.length === 100 ? '+' : ''} ${results.length === 1 ? 'note' : 'notes'}` : 'Nothing found'),
    ...results.map(r => mentionCard(r.path, r.snippets)),
  );
}

function searchFor(query) {
  if (narrow.matches) document.body.dataset.drawer = 'left';
  else document.body.dataset.hideLeft = 'false';
  tab = 'search';
  renderTab();
  searchInput.value = query;
  report(runSearch)();
}

function mentionCard(path, snippets) {
  return h('div', { class: 'mention' },
    h('button', { type: 'button', class: 'title', onclick: () => go(path) }, noteTitle(path)),
    dirname(path) && h('small', {}, dirname(path)),
    snippets.map(s => h('button', { type: 'button', class: 'snippet', onclick: () => go(path, `:${s.line}`) }, s.text)));
}

// ---------- Actions on entries ----------

const BAD_NAME = /[\\:*?"<>|#^[\]]/;
function checkName(name, { slashes = false } = {}) {
  if (!name) return 'Enter a name';
  if (BAD_NAME.test(name) || (!slashes && name.includes('/'))) {
    return `A name cannot contain ${slashes ? '' : '/ '}\\ : * ? " < > | # ^ [ ]`;
  }
  if (name.split('/').some(p => !p.trim() || p.startsWith('.'))) return 'A name cannot be empty or start with a dot';
  if (name.split('/').some(p => p.length > 80 && new Blob([p]).size > 240)) return 'That name is too long';
}

const taken = path => {
  const k = path.toLowerCase();
  return [...state.files.keys(), ...state.folders].some(p => p.toLowerCase() === k);
};

function entryItems(path, folder) {
  return [
    ...(folder
      ? [
          { label: 'New note here', action: () => report(newNote)(path) },
          { label: 'New folder here', action: () => report(newFolder)(path) },
          null,
        ]
      : []),
    { label: 'Rename', action: () => report(renameEntry)(path, folder) },
    { label: 'Move to…', action: () => report(chooseFolder)(path) },
    ...(isNote(path) && !folder
      ? [{ label: 'Copy link', action: () => report(copyLink)(path) }]
      : []),
    null,
    { label: 'Delete', danger: true, action: () => report(deleteEntry)(path, folder) },
  ];
}

async function copyLink(path) {
  try {
    await navigator.clipboard.writeText(`[[${linkText(path)}]]`);
    toast('Link copied');
  } catch {
    // Browsers only allow the clipboard over https.
    toast(`[[${linkText(path)}]]`);
  }
}

async function newNote(folder) {
  const name = await prompt({
    title: folder ? `New note in ${basename(folder)}` : 'New note',
    value: basename(store.freePath(joinPath(folder, 'Untitled.md'))).replace(/\.md$/, ''),
    action: 'Create',
    check: v => checkName(v, { slashes: true }) ?? (taken(joinPath(folder, `${v}.md`)) ? 'That name is taken' : undefined),
  });
  if (name) createAndOpen(joinPath(folder, `${name}.md`));
}

function createAndOpen(path, content = '') {
  store.createNote(path, content);
  if (dirname(path)) expandTo(path);
  go(path, '', 'edit');
}

function expandTo(path) {
  for (let d = dirname(path); d; d = dirname(d)) expanded.add(d);
  local.set('expanded', [...expanded]);
}

async function newFolder(parent) {
  const name = await prompt({
    title: parent ? `New folder in ${basename(parent)}` : 'New folder',
    action: 'Create',
    check: v => checkName(v, { slashes: true }) ?? (taken(joinPath(parent, v)) ? 'That name is taken' : undefined),
  });
  if (!name) return;
  await store.createFolder(joinPath(parent, name));
  if (parent) toggleFolder(parent, true);
}

async function renameEntry(path, folder = state.folders.has(path)) {
  const note = !folder && isNote(path);
  const old = note ? noteTitle(path) : basename(path);
  const suffix = note ? '.md' : '';
  const name = await prompt({
    title: 'Rename',
    value: old,
    action: 'Rename',
    check: v =>
      checkName(v) ??
      (v.toLowerCase() !== old.toLowerCase() && taken(joinPath(dirname(path), v + suffix)) ? 'That name is taken' : undefined),
  });
  if (name && name !== old) await relocate(path, joinPath(dirname(path), name + suffix));
}

async function chooseFolder(path) {
  const options = ['', ...state.folders].filter(
    f => f !== dirname(path) && f !== path && !f.startsWith(`${path}/`),
  );
  const choice = await pick({
    placeholder: `Move "${isNote(path) ? noteTitle(path) : basename(path)}" to…`,
    items: options
      .sort(collator.compare)
      .map(f => ({ label: f || `${state.name} (top level)`, value: f })),
  });
  if (choice) await moveTo(path, choice.value);
}

async function moveTo(path, folder) {
  const to = joinPath(folder, basename(path));
  if (to === path || folder === path) return;
  await relocate(path, to);
}

async function relocate(from, to) {
  const open = current?.path;
  const { updated } = await store.move(from, to);
  for (const f of [...expanded]) {
    if (f === from || f.startsWith(`${from}/`)) {
      expanded.delete(f);
      expanded.add(to + f.slice(from.length));
    }
  }
  expandTo(to);
  if (open && (open === from || open.startsWith(`${from}/`))) {
    history.replaceState(null, '', noteHref(to + open.slice(from.length)));
    await route();
  }
  renderTab();
  if (updated) toast(`Links updated in ${updated} ${updated === 1 ? 'note' : 'notes'}`);
}

async function deleteEntry(path, folder) {
  const ok = await confirm({
    title: `Delete "${folder || !isNote(path) ? basename(path) : noteTitle(path)}"?`,
    text: `It moves to the vault's .trash folder${folder ? ' with everything in it' : ''}, where you can still get it back.`,
    action: 'Delete',
  });
  if (!ok) return;
  await store.trash(path);
  if (current && (current.path === path || current.path.startsWith(`${path}/`))) {
    history.replaceState(null, '', '#/');
    await route();
  }
}

function formatDate(date, format) {
  const pad = n => String(n).padStart(2, '0');
  const name = opts => date.toLocaleDateString('en', opts);
  const tokens = {
    YYYY: () => date.getFullYear(),
    YY: () => pad(date.getFullYear() % 100),
    MMMM: () => name({ month: 'long' }),
    MMM: () => name({ month: 'short' }),
    MM: () => pad(date.getMonth() + 1),
    M: () => date.getMonth() + 1,
    DD: () => pad(date.getDate()),
    D: () => date.getDate(),
    dddd: () => name({ weekday: 'long' }),
    ddd: () => name({ weekday: 'short' }),
  };
  return format.replace(/\[([^\]]*)\]|YYYY|YY|M{1,4}|DD?|d{3,4}/g, (m, literal) => literal ?? tokens[m]());
}

async function openDaily() {
  const { folder, format } = state.daily;
  const path = joinPath(folder.replace(/^\/+|\/+$/g, ''), `${formatDate(new Date(), format)}.md`);
  if (state.files.has(path)) go(path);
  else createAndOpen(path);
}

async function quickOpen() {
  const items = [...state.files.values()]
    .filter(f => isNote(f.path))
    .sort((a, b) => b.mtime - a.mtime)
    .map(f => ({
      label: noteTitle(f.path),
      detail: [dirname(f.path), ...(f.aliases ?? [])].filter(Boolean).join(' · '),
      search: [noteTitle(f.path), dirname(f.path), ...(f.aliases ?? [])].join(' '),
      value: f.path,
    }));
  const choice = await pick({
    placeholder: 'Open or create a note',
    items,
    createLabel: q => `Create "${q}"`,
  });
  if (choice?.create) {
    const problem = checkName(choice.create, { slashes: true });
    if (problem) return toast(problem);
    const path = `${choice.create}.md`;
    if (taken(path)) go(path);
    else createAndOpen(path);
  } else if (choice) go(choice.value);
}

function openTarget(target, sub = '') {
  const path = target ? store.resolveLink(target, current.path) : current.path;
  if (path && isNote(path)) return go(path, sub);
  if (path) return window.open(fileUrl(path), '_blank', 'noopener');
  const name = target.replace(/\.md$/i, '');
  const problem = checkName(name, { slashes: true });
  if (problem) return toast(problem);
  createAndOpen(`${name}.md`);
}

// ---------- Opening notes ----------

function go(path, sub = '', nextMode) {
  closeDrawers();
  if (nextMode) setMode(nextMode);
  const href = noteHref(path, sub);
  if (location.hash === href) report(route)();
  else location.hash = href;
}

async function route() {
  const token = ++openToken;
  const [, view, rawPath, rawSub] = location.hash.split('/');
  let path = null;
  let sub = '';
  try {
    path = rawPath ? decodeURIComponent(rawPath) : null;
    sub = rawSub ? decodeURIComponent(rawSub) : '';
  } catch {
    // A mangled address opens the start screen.
  }
  closeGraph?.();
  closeGraph = null;

  if (view === 'graph') {
    show('graph');
    const canvas = h('canvas', { 'aria-label': 'Graph of linked notes', role: 'img' });
    el.graph.replaceChildren(canvas);
    closeGraph = openGraph(canvas, { current: current?.path, onOpen: p => go(p) });
    return;
  }
  if (view !== 'note' || !path) {
    setCurrent(null);
    show('empty');
    el.empty.replaceChildren(
      h('p', {}, 'No note is open.'),
      h('button', { type: 'button', class: 'primary', onclick: () => report(quickOpen)() }, 'Open a note'),
    );
    return;
  }
  if (!state.files.has(path)) return showMissing(path);

  if (current?.path !== path) {
    let note;
    try {
      note = await store.getNote(path);
    } catch (err) {
      if (token !== openToken) return;
      if (err.status === 404) return showMissing(path);
      setCurrent(null);
      show('empty');
      el.empty.replaceChildren(
        h('p', {}, err.message),
        h('button', { type: 'button', class: 'primary', onclick: () => report(route)() }, 'Try again'),
      );
      return;
    }
    if (token !== openToken) return;
    if (current) store.save(current.path);
    setCurrent({ path, content: note.content, base: note.version });
    editor.load(note.content);
    renderReader();
    el.reader.scrollTop = 0;
  }
  show('note');
  local.set('last', path);
  if (sub) jump(sub);
  else if (mode === 'edit' && !matchMedia('(pointer: coarse)').matches) editor.view.focus();
}

function showMissing(path) {
  setCurrent(null);
  show('empty');
  el.empty.replaceChildren(
    h('p', {}, `"${noteTitle(path)}" is not in the vault. It may have been moved or deleted.`),
  );
}

function setCurrent(next) {
  current = next;
  store.setOpenPath(next?.path ?? null);
  document.title = next ? `${noteTitle(next.path)} · ${state.name}` : state.name;
  renderTab();
  renderPanel();
  renderStatus();
}

function show(view) {
  $('main').dataset.view = view;
  $('main').dataset.mode = mode;
  el.modeButton.replaceChildren(icon(mode === 'read' ? 'edit' : 'read'));
  const label = mode === 'read' ? 'Edit' : 'Read';
  el.modeButton.title = label;
  el.modeButton.setAttribute('aria-label', label);
  const path = view === 'note' ? current.path : null;
  el.crumb.replaceChildren(
    ...(path
      ? [dirname(path) && h('span', { class: 'dir' }, `${dirname(path)} / `), h('span', {}, noteTitle(path))].filter(Boolean)
      : [view === 'graph' ? 'Graph' : state.name]),
  );
  el.crumb.disabled = !path;
}

function firstVisibleLine() {
  const top = el.reader.getBoundingClientRect().top;
  for (const node of el.reader.querySelectorAll('[data-l]')) {
    if (!node.closest('.embed') && node.getBoundingClientRect().bottom > top + 10) return Number(node.dataset.l);
  }
  return 0;
}

function setMode(next) {
  if (mode === next) return;
  const line = mode === 'read' && el.reader.scrollTop > 40 ? firstVisibleLine() : 0;
  const { view } = editor;
  const top = view.lineBlockAtHeight(view.scrollDOM.scrollTop).from;
  const editLine = view.scrollDOM.scrollTop > 40 ? view.state.doc.lineAt(top).number - 1 : 0;
  mode = next;
  local.set('mode', mode);
  if ($('main').dataset.view !== 'note' || !current) return;
  if (mode === 'read') renderReader();
  show('note');
  if (mode === 'read') {
    if (editLine) jump(`:${editLine}`);
  } else {
    if (line) editor.goToLine(line);
    view.focus();
  }
}

function renderReader() {
  if (!current || mode !== 'read') return;
  const { scrollTop } = el.reader;
  const title = noteTitle(current.path);
  const heading = parseHeadings(current.content)[0];
  const same = heading?.level === 1 && heading.text === title;
  el.reader.replaceChildren(
    h('article', {}, !same && h('h1', { class: 'note-title' }, title), renderNote(current.content, current.path)),
  );
  el.reader.scrollTop = scrollTop;
}

/** sub is a heading, a ^block, or ":<line>" for a search hit. */
function jump(sub) {
  const at = /^:(\d+)$/.exec(sub);
  if (mode === 'edit') {
    const heads = parseHeadings(current.content);
    const key = sub.split('#').pop().toLowerCase();
    const line = at ? Number(at[1]) : heads.find(x => x.text.toLowerCase() === key)?.line;
    if (line !== undefined) editor.goToLine(line);
    return;
  }
  let node = null;
  if (at) {
    for (const n of el.reader.querySelectorAll('[data-l]')) {
      if (!n.closest('.embed') && Number(n.dataset.l) <= Number(at[1])) node = n;
    }
  } else node = findAnchor(el.reader, sub);
  node?.scrollIntoView({ block: 'start' });
}

el.reader.addEventListener('click', e => {
  const a = e.target.closest('a');
  if (!a) return;
  const href = a.getAttribute('href') ?? '';
  if (a.dataset.tag) {
    e.preventDefault();
    searchFor(`#${a.dataset.tag}`);
  } else if (a.dataset.create !== undefined) {
    e.preventDefault();
    if (current) openTarget(a.dataset.create);
  } else if (href.startsWith('#') && !href.startsWith('#/')) {
    // Footnotes; the address bar hash belongs to the router.
    e.preventDefault();
    if (href.length > 1) el.reader.querySelector(`#${CSS.escape(href.slice(1))}`)?.scrollIntoView({ block: 'center' });
  } else if (href === location.hash) {
    e.preventDefault();
    report(route)();
  }
});

el.reader.addEventListener('change', e => {
  const line = e.target.dataset?.line;
  if (line === undefined || !current) return;
  const lines = current.content.split('\n');
  const next = lines[line]?.replace(
    /^(\s*(?:>\s*)*(?:(?:[-*+]|\d+[.)])\s+)+\[)[^\]](\])/,
    (_m, a, b) => a + (e.target.checked ? 'x' : ' ') + b,
  );
  if (next === undefined || next === lines[line]) return;
  lines[line] = next;
  current.content = lines.join('\n');
  editor.sync(current.content);
  store.edit(current.path, current.content, current.base);
});

// ---------- Right panel ----------

let panelTimer;
let panelToken = 0;
function schedulePanel() {
  clearTimeout(panelTimer);
  panelTimer = setTimeout(renderPanel, 500);
}

async function renderPanel() {
  const token = ++panelToken;
  if (!current) return $('right').replaceChildren(h('p', { class: 'hint' }, 'Open a note to see its outline and backlinks.'));
  const { path, content } = current;
  const heads = parseHeadings(content);
  const sources = store.backlinks(path).sort(collator.compare);
  const mentions = await Promise.all(
    sources.slice(0, 50).map(async source => {
      try {
        const text = (await store.getNote(source)).content;
        const lines = text.split('\n');
        const snippets = parseLinks(text)
          .filter(l => store.resolveLink(l.target, source, l.kind) === path)
          .slice(0, 3)
          .map(l => {
            const line = text.slice(0, l.at).split('\n').length - 1;
            return { line, text: lines[line].trim().slice(0, 200) };
          });
        return mentionCard(source, snippets);
      } catch {
        return mentionCard(source, []);
      }
    }),
  );
  if (token !== panelToken) return;
  const { scrollTop } = $('right');
  $('right').replaceChildren(
    h('h2', {}, 'Outline'),
    heads.length
      ? h('nav', { class: 'outline' }, heads.map(x =>
          h('button', { type: 'button', style: `--depth:${x.level - 1}`, onclick: () => { closeDrawers(); jump(`:${x.line}`); } }, x.text)))
      : h('p', { class: 'hint' }, 'No headings'),
    h('h2', {}, `Backlinks${sources.length ? ` (${sources.length})` : ''}`),
    ...(mentions.length ? mentions : [h('p', { class: 'hint' }, 'No other note links here')]),
  );
  $('right').scrollTop = scrollTop;
}

// ---------- Store events ----------

function renderStatus() {
  $('connection').textContent = state.online ? 'Connected' : 'Offline';
  $('connection').dataset.online = state.online;
  const status = current ? store.saveStatus(current.path) : '';
  el.status.dataset.state = status;
  el.status.textContent =
    { saving: 'Saving…', saved: 'Saved', local: 'Saved on this device', offline: 'Offline', conflict: 'Not saved', failed: 'Not saved' }[status] ?? '';

  el.banner.hidden = !['conflict', 'failed'].includes(status);
  if (status === 'conflict') {
    const choose = choice => report(() => store.resolveConflict(current.path, choice));
    el.banner.replaceChildren(
      h('span', {}, 'This note was also changed somewhere else.'),
      h('button', { type: 'button', onclick: choose('both') }, 'Keep both'),
      h('button', { type: 'button', onclick: choose('mine') }, 'Use mine'),
      h('button', { type: 'button', onclick: choose('theirs') }, 'Use theirs'),
    );
  } else if (status === 'failed') {
    el.banner.replaceChildren(
      h('span', {}, 'The server could not save this note. Your text is kept on this device.'),
      h('button', { type: 'button', onclick: () => store.save(current.path) }, 'Try again'),
    );
  }
}

let vaultFrame = 0;
store.on('vault', () => {
  vaultFrame ||= requestAnimationFrame(() => {
    vaultFrame = 0;
    $('vault-name').textContent = state.name;
    renderTab();
    schedulePanel();
  });
});
store.on('status', renderStatus);
store.on('toast', toast);
store.on('saved', ({ path, version }) => {
  if (current?.path === path) current.base = version;
});
store.on('note', report(async path => {
  if (current?.path !== path || store.hasDraft(path)) return;
  if (!state.files.has(path)) return showMissing(path);
  const note = await store.getNote(path);
  if (current?.path !== path || store.hasDraft(path) || note.version === current.base) return;
  current.base = note.version;
  current.content = note.content;
  editor.sync(note.content);
  renderReader();
  schedulePanel();
}));
store.on('auth', () => showLogin());

// ---------- Start ----------

function showLogin() {
  store.disconnect();
  if (!$('login').hidden) return;
  const error = h('p', { class: 'error', role: 'alert' });
  const password = h('input', { type: 'password', autocomplete: 'current-password', id: 'password', required: true });
  const submit = h('button', { type: 'submit', class: 'primary' }, 'Open vault');
  $('login').replaceChildren(
    h('form', {
      onsubmit: async e => {
        e.preventDefault();
        submit.disabled = true;
        error.textContent = '';
        try {
          await store.login(password.value);
          await store.refresh();
          $('login').hidden = true;
          await enter();
          store.connect();
        } catch (err) {
          error.textContent = err.message;
        }
        submit.disabled = false;
      },
    },
    h('img', { src: '/icon.svg', alt: '', width: 56, height: 56 }),
    h('h1', {}, 'Homevault'),
    h('label', { for: 'password' }, 'Password'),
    password,
    error,
    submit),
  );
  $('login').hidden = false;
  $('app').hidden = true;
  password.focus();
}

async function enter() {
  $('app').hidden = false;
  if (!location.hash || location.hash === '#/') {
    const last = local.get('last');
    if (last && state.files.has(last)) history.replaceState(null, '', noteHref(last));
  }
  renderStatus();
  report(runSearch)();
  await route();
}

document.addEventListener('keydown', e => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || $('app').hidden || document.querySelector('dialog')) return;
  const key = e.key.toLowerCase();
  const run = {
    o: () => report(quickOpen)(),
    p: () => report(quickOpen)(),
    e: () => setMode(mode === 'read' ? 'edit' : 'read'),
    s: () => current && store.save(current.path),
    f: e.shiftKey && (() => searchFor(searchInput.value)),
  }[key];
  if (!run || (e.shiftKey && key !== 'f')) return;
  e.preventDefault();
  run();
  if (key === 'f') searchInput.select();
});

// iOS lays the keyboard over the page instead of shrinking it.
function fitViewport() {
  const v = window.visualViewport;
  if (!v || v.scale > 1.01) return;
  const open = matchMedia('(pointer: coarse)').matches && innerHeight - v.height > 120;
  document.body.classList.toggle('keyboard', open);
  if (open) document.documentElement.style.setProperty('--app-height', `${v.height}px`);
  else document.documentElement.style.removeProperty('--app-height');
  if (v.offsetTop) window.scrollTo(0, 0);
}
window.visualViewport?.addEventListener('resize', fitViewport);
window.visualViewport?.addEventListener('scroll', fitViewport);

window.addEventListener('beforeunload', () => current && store.save(current.path));

async function start() {
  applyTheme();
  document.body.dataset.hideLeft = local.get('hideLeft', 'false');
  document.body.dataset.showRight = local.get('showRight', innerWidth > 1100 ? 'true' : 'false');
  buildLayout();
  window.addEventListener('hashchange', () => state.ready && report(route)());
  navigator.serviceWorker?.register('/sw.js').catch(console.error);
  navigator.storage?.persist?.().catch(() => {});

  const cached = await store.loadCached().catch(() => false);
  if (cached) await enter();
  try {
    await store.refresh();
    if (!cached) await enter();
    else if (!current) await route();
    store.connect();
  } catch (err) {
    if (err.status === 401) return;
    store.connect();
    if (cached) return;
    document.body.append(h('p', { class: 'fatal' }, `${err.message}. This page retries by itself.`));
    setTimeout(() => location.reload(), 5000);
  }
}
start();
