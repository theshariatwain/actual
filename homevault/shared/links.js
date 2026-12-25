import { basename, dirname, isNote, joinPath, parseLinks } from './parse.js';

// Macs may hand over decomposed Unicode names; compare in one form.
const key = s => s.normalize('NFC').toLowerCase();

function normalize(path) {
  const out = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!out.length) return null;
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out.join('/');
}

export function createResolver(paths) {
  const byPath = new Map();
  const byName = new Map();
  const add = (name, path) => {
    const k = key(name);
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(path);
  };
  for (const path of paths) {
    byPath.set(key(path), path);
    add(basename(path), path);
  }

  function exact(path) {
    if (!path) return null;
    return byPath.get(key(`${path}.md`)) ?? byPath.get(key(path)) ?? null;
  }

  function relative(target, from) {
    if (target.startsWith('/')) return null;
    return exact(normalize(joinPath(dirname(from), target)));
  }

  function resolve(target, from, kind = 'wiki') {
    const dir = dirname(from);
    if (/^\.\.?\//.test(target)) return relative(target, from);
    const near = kind === 'md' ? relative(target, from) : null;
    if (near) return near;

    const clean = normalize(target);
    if (!clean) return null;
    const direct = exact(clean);
    if (direct) return direct;

    const name = key(basename(clean));
    const suffix = key(`/${clean}`);
    const candidates = [
      ...(byName.get(`${name}.md`) ?? []),
      ...(byName.get(name) ?? []),
    ].filter(p => {
      const full = key(`/${p}`);
      return full.endsWith(suffix) || full.endsWith(`${suffix}.md`);
    });
    if (candidates.length < 2) return candidates[0] ?? null;
    return candidates.sort(
      (a, b) =>
        (dirname(b) === dir) - (dirname(a) === dir) ||
        a.split('/').length - b.split('/').length ||
        a.length - b.length ||
        (a < b ? -1 : 1),
    )[0];
  }

  return { resolve, relative };
}

function relativePath(fromDir, to) {
  const a = fromDir ? fromDir.split('/') : [];
  const b = to.split('/');
  while (a.length && b.length > 1 && a[0] === b[0]) {
    a.shift();
    b.shift();
  }
  return [...a.map(() => '..'), ...b].join('/');
}

function encodeTarget(path) {
  return path.replace(/[%\s()#?<>"]/g, c =>
    c === '(' ? '%28' : c === ')' ? '%29' : encodeURIComponent(c),
  );
}

function formatTarget(link, dest, source, resolver) {
  if (link.kind === 'md') {
    const path = relativePath(dirname(source), dest);
    return link.angled ? path : encodeTarget(path);
  }
  const stripped = isNote(dest) ? dest.replace(/\.md$/i, '') : dest;
  const short = basename(stripped);
  if (
    !link.target.includes('/') &&
    resolver.resolve(short, source) === dest
  ) {
    return short;
  }
  return stripped;
}

/**
 * Rewrites a note's links after files moved. `relocate` maps a pre-move path
 * to its post-move path. Links that still land on the right file are left as
 * they were written.
 */
export function rewriteLinks(text, { oldSource, newSource, before, after, relocate }) {
  let out = '';
  let pos = 0;
  for (const link of parseLinks(text)) {
    const oldDest = before.resolve(link.target, oldSource, link.kind);
    if (!oldDest) continue;
    const dest = relocate(oldDest);
    // A true relative link must stay one, or other Markdown tools lose it.
    const wasRelative =
      link.kind === 'md' && before.relative(link.target, oldSource) === oldDest;
    const lookup = wasRelative ? after.relative : after.resolve;
    if (lookup(link.target, newSource, link.kind) === dest) continue;
    out += text.slice(pos, link.start) + formatTarget(link, dest, newSource, after);
    pos = link.end;
  }
  return pos ? out + text.slice(pos) : text;
}
