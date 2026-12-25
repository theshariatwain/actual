import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

import { createAuth } from './auth.js';
import { VaultError } from './vault.js';

const gzipAsync = promisify(gzip);
const DIST = fileURLToPath(new URL('../dist/', import.meta.url));
const MAX_JSON = 25 * 1024 * 1024;
const MAX_UPLOAD = 200 * 1024 * 1024;

const TYPES = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  webmanifest: 'application/manifest+json',
  json: 'application/json',
  txt: 'text/plain; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  heic: 'image/heic',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
};
const typeOf = file =>
  TYPES[path.extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream';

// Notes may contain HTML; no script but the app's own may ever run.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data: blob:",
  "media-src 'self' https: blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new VaultError(413, 'Too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  try {
    const value = JSON.parse((await readBody(req, MAX_JSON)).toString('utf8'));
    if (value && typeof value === 'object') return value;
  } catch (err) {
    if (err instanceof VaultError) throw err;
  }
  throw new VaultError(400, 'Invalid JSON');
}

async function send(req, res, status, type, body, headers = {}) {
  let data = Buffer.from(body);
  const out = { 'Content-Type': type, ...headers };
  if (data.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
    data = await gzipAsync(data);
    out['Content-Encoding'] = 'gzip';
    out.Vary = 'Accept-Encoding';
  }
  out['Content-Length'] = data.length;
  res.writeHead(status, out);
  res.end(req.method === 'HEAD' ? undefined : data);
}

const json = (req, res, value, status = 200, headers = {}) =>
  send(req, res, status, 'application/json', JSON.stringify(value), {
    'Cache-Control': 'no-store',
    ...headers,
  });

export function createServer({ vault, config }) {
  const auth = createAuth(config);
  const streams = new Set();

  function broadcast(event, data) {
    for (const res of streams) res.write(`event: ${event}\ndata: ${data}\n\n`);
  }
  const unsubscribe = vault.subscribe(c => broadcast('change', JSON.stringify(c)));
  const heartbeat = setInterval(() => broadcast('ping', '1'), 20_000);

  async function serveStatic(req, res, pathname) {
    const name = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (!/^[\w.-]+$/.test(name) || name.startsWith('.')) {
      throw new VaultError(404, 'Not found');
    }
    let body;
    try {
      body = await fs.readFile(path.join(DIST, name));
    } catch {
      if (name === 'index.html') {
        throw new VaultError(500, 'The app is not built yet: run "npm run build"');
      }
      throw new VaultError(404, 'Not found');
    }
    await send(req, res, 200, typeOf(name), body, {
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': CSP,
    });
  }

  async function serveFile(req, res, rel) {
    const full = await vault.abs(rel);
    const stat = await fs.stat(full).catch(() => null);
    if (!stat?.isFile()) throw new VaultError(404, 'Not found');
    const type = typeOf(full);
    const etag = `"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
    const headers = {
      'Content-Type': type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-cache',
      ETag: etag,
    };
    // Browsers' PDF viewers refuse to run sandboxed; everything else is.
    if (type !== 'application/pdf') {
      headers['Content-Security-Policy'] =
        "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
    }
    if (type === 'application/octet-stream') headers['Content-Disposition'] = 'attachment';
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }

    let start = 0;
    let end = stat.size - 1;
    let status = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(end, Number(range[2]));
      } else {
        start = Math.max(0, stat.size - Number(range[2]));
      }
      if (start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        return res.end();
      }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    }
    headers['Content-Length'] = end - start + 1;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || stat.size === 0) return res.end();
    pipeline(createReadStream(full, { start, end }), res, () => {});
  }

  function serveEvents(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\nevent: ping\ndata: 1\n\n');
    streams.add(res);
    res.on('close', () => streams.delete(res));
  }

  const api = {
    'GET /api/vault': async (req, res) => json(req, res, await vault.snapshot()),
    'GET /api/events': serveEvents,
    'GET /api/note': async (req, res, q) =>
      json(req, res, await vault.readNote(q.get('path'))),
    'GET /api/search': (req, res, q) =>
      json(req, res, vault.search(String(q.get('q') ?? '').slice(0, 500))),
    'POST /api/notes': async (req, res) => {
      const { paths } = await readJson(req);
      if (!Array.isArray(paths)) throw new VaultError(400, 'Invalid request');
      return json(req, res, vault.noteContents(paths.slice(0, 200)));
    },
    'PUT /api/note': async (req, res) => {
      const b = await readJson(req);
      if (typeof b.content !== 'string') throw new VaultError(400, 'Invalid request');
      return json(req, res, await vault.writeNote(b.path, b.content, b.baseVersion));
    },
    'POST /api/folder': async (req, res) => {
      await vault.createFolder((await readJson(req)).path);
      return json(req, res, {});
    },
    'POST /api/move': async (req, res) => {
      const b = await readJson(req);
      return json(req, res, await vault.move(b.from, b.to));
    },
    'POST /api/trash': async (req, res) => {
      await vault.trash((await readJson(req)).path);
      return json(req, res, {});
    },
    'POST /api/upload': async (req, res, q) =>
      json(
        req,
        res,
        await vault.addAttachment(q.get('path'), await readBody(req, MAX_UPLOAD)),
      ),
  };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');

    const isApi = pathname.startsWith('/api/');
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    // Other sites cannot set a custom header without a CORS grant.
    if (!isRead && req.headers['x-homevault'] !== '1') {
      throw new VaultError(403, 'Forbidden');
    }

    if (req.method === 'POST' && pathname === '/api/login') {
      const result = await auth.login(req, (await readJson(req)).password);
      if (result?.cookie) {
        return json(req, res, {}, 200, { 'Set-Cookie': result.cookie });
      }
      if (result?.retryAfter) {
        throw new VaultError(
          429,
          `Too many attempts. Try again in ${result.retryAfter} seconds.`,
        );
      }
      throw new VaultError(401, 'That password is not right');
    }

    if (isApi || pathname.startsWith('/files/')) {
      if (!auth.isAuthed(req)) throw new VaultError(401, 'Please sign in');
      if (pathname === '/api/logout' && req.method === 'POST') {
        return json(req, res, {}, 200, { 'Set-Cookie': auth.logoutCookie(req) });
      }
      if (!isApi && isRead) {
        let rel;
        try {
          rel = decodeURIComponent(pathname.slice('/files/'.length));
        } catch {
          throw new VaultError(400, 'Invalid path');
        }
        return serveFile(req, res, rel);
      }
      const route = Object.hasOwn(api, `${req.method} ${pathname}`)
        ? api[`${req.method} ${pathname}`]
        : null;
      if (!route) throw new VaultError(404, 'Not found');
      return route(req, res, url.searchParams);
    }
    if (!isRead) throw new VaultError(405, 'Method not allowed');
    return serveStatic(req, res, pathname);
  }

  const server = http.createServer(async (req, res) => {
    try {
      await handle(req, res);
    } catch (err) {
      const known = err instanceof VaultError;
      if (!known) console.error(err);
      if (res.headersSent) return res.destroy();
      const message = known ? err.message : `Server error (${err.code ?? 'unknown'})`;
      // An unread upload would otherwise be parsed as the next request.
      if (!req.complete) res.setHeader('Connection', 'close');
      await json(
        req,
        res,
        { error: message, ...(known ? err.extra : {}) },
        known ? err.status : 500,
      );
    }
  });
  server.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
  server.closeStreams = () => streams.forEach(s => s.end());
  return server;
}
