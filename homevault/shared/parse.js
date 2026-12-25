// Markdown/Obsidian syntax extraction, shared by the server and the client so
// that both always agree about what is a link and where it points.

const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;

export function isNote(path) {
  return /\.md$/i.test(path);
}

export function dirname(path) {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
}

export function basename(path) {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function noteTitle(path) {
  return basename(path).replace(/\.md$/i, '');
}

export function joinPath(dir, name) {
  return dir ? `${dir}/${name}` : name;
}

export function splitFrontmatter(text) {
  const match = FRONTMATTER.exec(text);
  if (!match) return { raw: '', body: text, props: {} };
  return {
    raw: match[0],
    body: text.slice(match[0].length),
    props: parseProps(match[1] ?? ''),
  };
}

function unquote(value) {
  const v = value.trim();
  if (v.length > 1 && /^(".*"|'.*')$/s.test(v)) return v.slice(1, -1);
  return v;
}

// Covers the YAML subset Obsidian's own property editor writes.
function parseProps(yaml) {
  const props = {};
  let key = null;
  for (const line of yaml.split(/\r?\n/)) {
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && key) {
      if (!Array.isArray(props[key])) props[key] = props[key] ? [props[key]] : [];
      props[key].push(unquote(item[1]));
      continue;
    }
    const pair = /^([^\s:#][^:]*):(?:\s+(.*)|\s*)$/.exec(line);
    if (!pair) continue;
    key = pair[1].trim();
    const value = (pair[2] ?? '').trim();
    const list = /^\[(?!\[)(.*)\]$/.exec(value);
    Object.defineProperty(props, key, {
      value: list
        ? list[1].split(',').map(unquote).filter(Boolean)
        : unquote(value),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return props;
}

const blank = s => s.replace(/[^\n]/g, ' ');

// Blanks out code while keeping every offset, so matches map onto the source.
export function maskCode(text) {
  let fence = null;
  const lines = text.split('\n').map(line => {
    const mark = /^[\s>]*(?:[-*+]\s+)?(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (
        mark &&
        mark[1][0] === fence[0] &&
        mark[1].length >= fence.length &&
        !mark[2].trim()
      ) {
        fence = null;
      }
      return blank(line);
    }
    if (mark && !(mark[1][0] === '`' && mark[2].includes('`'))) {
      fence = mark[1];
      return blank(line);
    }
    return line;
  });
  return lines
    .join('\n')
    .replace(/(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g, blank);
}

const WIKI = /(!?)\[\[([^[\]\n|#^]*)((?:[#^][^[\]\n|]*)?)(?:\|([^[\]\n]*))?\]\]/g;
const MD =
  /(!?)\[([^\]\n]*)\]\((<[^>\n]+>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"\n]*")?\)/g;

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Links in a note. `start`/`end` bound the replaceable target text. */
export function parseLinks(text, masked = maskCode(text)) {
  const links = [];
  for (const m of masked.matchAll(WIKI)) {
    // Inside tables the pipe is escaped, leaving a backslash on the target.
    const target = m[2].replace(/\\$/, '');
    if (!target.trim()) continue;
    const start = m.index + m[1].length + 2;
    links.push({
      kind: 'wiki',
      embed: m[1] === '!',
      target: target.trim(),
      start,
      end: start + target.length,
      at: m.index,
    });
  }
  for (const m of masked.matchAll(MD)) {
    const angled = m[3].startsWith('<');
    const url = angled ? m[3].slice(1, -1) : m[3];
    if (/^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(url)) continue;
    const target = url.split('#')[0];
    if (!target) continue;
    const start =
      m.index + m[1].length + 1 + m[2].length + 2 + (angled ? 1 : 0);
    links.push({
      kind: 'md',
      embed: m[1] === '!',
      angled,
      target: safeDecode(target),
      start,
      end: start + target.length,
      at: m.index,
    });
  }
  return links.sort((a, b) => a.at - b.at);
}

export const TAG = /(^|[\s(,;>])#([\p{L}\p{N}_\-/]+)/gu;

export function isTag(name) {
  return !/^[\d/]+$/.test(name);
}

function toList(value) {
  if (Array.isArray(value)) return value;
  return value ? String(value).split(/[,\s]+/) : [];
}

export function parseNote(text) {
  const { raw, props } = splitFrontmatter(text);
  const masked = maskCode(text);
  const body = blank(raw) + masked.slice(raw.length);

  const tags = new Set();
  for (const t of [...toList(props.tags), ...toList(props.tag)]) {
    const name = t.replace(/^#/, '').trim();
    if (name) tags.add(name);
  }
  for (const m of body.matchAll(TAG)) {
    const name = m[2].replace(/\/+$/, '');
    if (name && isTag(name)) tags.add(name);
  }

  const aliases = [props.aliases ?? props.alias ?? []]
    .flat()
    .filter(Boolean);

  return { links: parseLinks(text, masked), tags: [...tags], aliases };
}

export function parseHeadings(text) {
  const { raw } = splitFrontmatter(text);
  const masked = blank(raw) + maskCode(text).slice(raw.length);
  const source = text.split('\n');
  const out = [];
  masked.split('\n').forEach((line, i) => {
    const m = /^(#{1,6})\s+\S/.exec(line);
    if (!m) return;
    out.push({
      level: m[1].length,
      line: i,
      text: source[i]
        .slice(m[1].length)
        .replace(/\s+#+\s*$/, '')
        .trim(),
    });
  });
  return out;
}

export function headingKey(text) {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}
