import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { hashPassword } from '../server/auth.js';
import { createServer } from '../server/http.js';
import { openVault } from '../server/vault.js';

let root, outside, vault, server, base, cookie, config;

const put = async (rel, text) => {
  await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await fs.writeFile(path.join(root, rel), text);
};
const read = rel => fs.readFile(path.join(root, rel), 'utf8');

async function call(method, url, body, headers = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { cookie, 'x-homevault': '1', ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: res.status, data, headers: res.headers };
}

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'hv-'));
  outside = await fs.mkdtemp(path.join(os.tmpdir(), 'hv-out-'));
  await fs.writeFile(path.join(outside, 'secret.md'), 'secret');
  await fs.symlink(outside, path.join(root, 'escape'));
  await put('Home.md', 'See [[Plan]] and [[Projects/Plan|p]]');
  await put('Projects/Plan.md', '#work [home](../Home.md)');
  await put('.obsidian/daily-notes.json', '{"folder":"Daily"}');
  await put('latin1.md', Buffer.from([0x63, 0xe9]));
  await put('clip.mp4', '0123456789');
  await put('page.svg', '<svg onload="x"/>');
  vault = await openVault(root);
  config = { passwordHash: await hashPassword('correct horse'), secret: 's' };
  server = createServer({ vault, config });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const res = await call('POST', '/api/login', { password: 'correct horse' }, { cookie: '' });
  cookie = res.headers.get('set-cookie').split(';')[0];
});

after(async () => {
  server.close();
  server.closeStreams();
  server.closeAllConnections();
  await vault.close();
  await fs.rm(root, { recursive: true });
  await fs.rm(outside, { recursive: true });
});

test('needs a valid session', async () => {
  for (const url of ['/api/vault', '/api/note?path=Home.md', '/files/clip.mp4', '/api/events']) {
    assert.equal((await call('GET', url, undefined, { cookie: '' })).status, 401);
    const forged = `homevault=9999999999.${'0'.repeat(64)}`;
    assert.equal((await call('GET', url, undefined, { cookie: forged })).status, 401);
  }
});

test('refuses writes without the anti-forgery header', async () => {
  const res = await call('POST', '/api/trash', { path: 'Home.md' }, { 'x-homevault': '' });
  assert.equal(res.status, 403);
});

test('stays inside the vault', async () => {
  for (const p of ['../x.md', '/etc/passwd.md', 'a/../../x.md', '.obsidian/x.md', 'a\\..\\x.md', '']) {
    assert.equal((await call('GET', `/api/note?path=${encodeURIComponent(p)}`)).status, 400, p);
  }
  assert.equal((await call('GET', '/api/note?path=escape/secret.md')).status, 403);
  assert.equal((await call('GET', '/files/escape%2Fsecret.md')).status, 403);
  assert.equal((await call('GET', '/files/..%2F..%2Fetc%2Fpasswd')).status, 400);
  const put = await call('PUT', '/api/note', { path: 'escape/new.md', content: 'x', baseVersion: null });
  assert.equal(put.status, 403);
});

test('lists the vault with Obsidian settings', async () => {
  const { data } = await call('GET', '/api/vault');
  assert.equal(data.daily.folder, 'Daily');
  assert.ok(!data.files.some(f => f.path.startsWith('.') || f.path.startsWith('escape')));
  assert.equal(data.files.find(f => f.path === 'latin1.md').version, undefined);
});

test('saving detects edits made elsewhere', async () => {
  const { data: note } = await call('GET', '/api/note?path=Home.md');
  await put('Home.md', `${note.content}\nfrom Obsidian`);
  const stale = await call('PUT', '/api/note', { path: 'Home.md', content: 'mine', baseVersion: note.version });
  assert.equal(stale.status, 409);
  assert.match(stale.data.content, /from Obsidian/);
  assert.match(await read('Home.md'), /from Obsidian/);
  const ok = await call('PUT', '/api/note', { path: 'Home.md', content: note.content, baseVersion: stale.data.version });
  assert.equal(ok.status, 200);
});

test('a save never claims text another program wrote right after it', async () => {
  const { data: made } = await call('PUT', '/api/note', { path: 'Race.md', content: 'a', baseVersion: null });
  let base = made.version;
  for (let i = 0; i < 15; i++) {
    const target = `mine ${i}`;
    const saving = call('PUT', '/api/note', { path: 'Race.md', content: target, baseVersion: base });
    while ((await read('Race.md')) !== target);
    await put('Race.md', `theirs ${i}`);
    const { data } = await saving;
    const next = await call('PUT', '/api/note', { path: 'Race.md', content: 'later', baseVersion: data.version });
    assert.equal(next.status, 409);
    base = next.data.version;
  }
});

test('creating never overwrites', async () => {
  const res = await call('PUT', '/api/note', { path: 'Home.md', content: 'x', baseVersion: null });
  assert.equal(res.status, 409);
});

test('renames update links in other notes and in the moved note', async () => {
  const res = await call('POST', '/api/move', { from: 'Projects/Plan.md', to: 'Archive/Old/Roadmap.md' });
  assert.deepEqual(res.data, { updated: 2 });
  assert.equal(await read('Home.md'), 'See [[Roadmap]] and [[Archive/Old/Roadmap|p]]');
  assert.equal(await read('Archive/Old/Roadmap.md'), '#work [home](../../Home.md)');
  assert.equal((await call('POST', '/api/move', { from: 'Home.md', to: 'clip.mp4' })).status, 409);
  assert.equal((await call('POST', '/api/move', { from: 'Archive', to: 'Archive/x' })).status, 400);
});

test('deleting moves to .trash and never overwrites there', async () => {
  for (const text of ['one', 'two']) {
    await call('PUT', '/api/note', { path: 'Tmp.md', content: text, baseVersion: null });
    assert.equal((await call('POST', '/api/trash', { path: 'Tmp.md' })).status, 200);
  }
  assert.equal((await fs.readdir(path.join(root, '.trash'))).length, 2);
});

test('uploads get a free name', async () => {
  const a = await call('POST', '/api/upload?path=pic.png', 'one');
  const b = await call('POST', '/api/upload?path=pic.png', 'two');
  assert.deepEqual([a.data.path, b.data.path], ['pic.png', 'pic 1.png']);
});

test('serves byte ranges and sandboxes vault files', async () => {
  const part = await call('GET', '/files/clip.mp4', undefined, { range: 'bytes=2-4' });
  assert.equal(part.status, 206);
  assert.equal(String(part.data), '234');
  const svg = await call('GET', '/files/page.svg');
  assert.match(svg.headers.get('content-security-policy'), /sandbox/);
});

test('notices outside edits after a save, in new folders and after a folder is replaced', async () => {
  const seen = [];
  const stop = vault.subscribe(c => seen.push(...c.changed.map(f => f.path)));
  const noticed = async rel => {
    for (let i = 0; i < 40 && !seen.includes(rel); i++) await new Promise(r => setTimeout(r, 50));
    assert.ok(seen.includes(rel), rel);
  };
  const rel = 'Deep/er/Saved.md';
  await call('PUT', '/api/note', { path: rel, content: 'a', baseVersion: null });
  await new Promise(r => setTimeout(r, 400));
  for (const text of ['outside', 'outside again']) {
    seen.length = 0;
    await fs.writeFile(path.join(root, rel), text);
    await noticed(rel);
  }
  await fs.rm(path.join(root, 'Deep/er'), { recursive: true });
  await put(rel, 'recreated');
  await new Promise(r => setTimeout(r, 400));
  seen.length = 0;
  await put(rel, 'edited after recreation');
  await noticed(rel);
  stop();
});

test('pushes outside changes to clients', async () => {
  const res = await fetch(`${base}/api/events`, { headers: { cookie } });
  const reader = res.body.getReader();
  await put('Fresh.md', '#new');
  let seen = '';
  while (!seen.includes('Fresh.md')) {
    seen += new TextDecoder().decode((await reader.read()).value);
  }
  await reader.cancel();
  assert.match(seen, /event: change/);
});

test('slows down password guessing', async () => {
  const statuses = [];
  for (let i = 0; i < 7; i++) {
    const res = await call('POST', '/api/login', { password: randomBytes(8).toString('hex') });
    statuses.push(res.status);
  }
  assert.ok(statuses.includes(429));
});
