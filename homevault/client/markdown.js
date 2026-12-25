import DOMPurify from 'dompurify';
import MarkdownIt from 'markdown-it';
import footnote from 'markdown-it-footnote';

import {
  basename,
  headingKey,
  isNote,
  isTag,
  maskCode,
  noteTitle,
  parseHeadings,
  splitFrontmatter,
} from '../shared/parse.js';

import { fileUrl } from './api.js';
import { getNote, resolveLink } from './store.js';
import { h } from './ui.js';

const IMAGE = /\.(png|jpe?g|gif|webp|avif|svg|bmp|heic)$/i;
const AUDIO = /\.(mp3|m4a|wav|ogg|flac)$/i;
const VIDEO = /\.(mp4|mov|webm)$/i;

export const noteHref = (path, sub = '') =>
  `#/note/${encodeURIComponent(path)}${sub ? `/${encodeURIComponent(sub)}` : ''}`;

const md = new MarkdownIt({ html: true, linkify: true, breaks: true });
md.use(footnote);
const esc = md.utils.escapeHtml;

function linkHtml(target, sub, label, env, kind) {
  const path = target ? resolveLink(target, env.path, kind) : env.path;
  if (!path) {
    return `<a class="internal unresolved" href="#" data-create="${esc(target)}">${label}</a>`;
  }
  if (!isNote(path)) {
    return `<a class="internal" href="${esc(fileUrl(path))}" target="_blank" rel="noopener">${label}</a>`;
  }
  return `<a class="internal" href="${esc(noteHref(path, sub))}">${label}</a>`;
}

function mediaHtml(path, alt) {
  const src = esc(fileUrl(path));
  const [, w, ht] = /^(\d+)(?:x(\d+))?$/.exec(alt.split('|').pop().trim()) ?? [];
  const size = (w ? ` width="${w}"` : '') + (ht ? ` height="${ht}"` : '');
  if (IMAGE.test(path)) return `<img src="${src}" alt="${esc(w ? basename(path) : alt)}" loading="lazy"${size}>`;
  if (AUDIO.test(path)) return `<audio controls preload="none" src="${src}"></audio>`;
  if (VIDEO.test(path)) return `<video controls playsinline preload="metadata" src="${src}"${size}></video>`;
  return `<a class="internal file" href="${src}" target="_blank" rel="noopener">${esc(basename(path))}</a>`;
}

md.inline.ruler.before('link', 'wikilink', (state, silent) => {
  const m = /^(!?)\[\[([^[\]\n|#^]*)((?:[#^][^[\]\n|]*)?)(?:\|([^[\]\n]*))?\]\]/.exec(
    state.src.slice(state.pos, state.pos + 1000),
  );
  if (!m || !(m[2].trim() || m[3])) return false;
  if (!silent) {
    const token = state.push('wikilink', '', 0);
    token.meta = {
      embed: m[1] === '!',
      target: m[2].trim(),
      sub: m[3].replace(/^#/, '').trim(),
      alias: m[4]?.trim(),
    };
  }
  state.pos += m[0].length;
  return true;
});

md.renderer.rules.wikilink = (tokens, i, _opts, env) => {
  const { embed, target, sub, alias } = tokens[i].meta;
  if (embed) {
    const path = target ? resolveLink(target, env.path) : env.path;
    if (path && !isNote(path)) return mediaHtml(path, alias ?? '');
    if (path) return `<span class="embed" data-embed="${esc(path)}" data-sub="${esc(sub)}"></span>`;
  }
  const name = sub ? [target, ...sub.split('#')].filter(Boolean).join(' › ') : target;
  return linkHtml(target, sub, esc(alias || name), env);
};

md.inline.ruler.push('tag', (state, silent) => {
  if (state.src[state.pos] !== '#') return false;
  if (state.pos && !/[\s(,;>]/.test(state.src[state.pos - 1])) return false;
  const m = /^#([\p{L}\p{N}_\-/]+)/u.exec(state.src.slice(state.pos, state.pos + 200));
  if (!m || !isTag(m[1])) return false;
  if (!silent) state.push('tag', '', 0).content = m[1];
  state.pos += m[0].length;
  return true;
});
const tagHtml = t => `<a class="tag" href="#" data-tag="${esc(t)}">#${esc(t)}</a>`;
md.renderer.rules.tag = (tokens, i) => tagHtml(tokens[i].content);

md.inline.ruler.before('emphasis', 'highlight', (state, silent) => {
  if (!state.src.startsWith('==', state.pos)) return false;
  const end = state.src.indexOf('==', state.pos + 2);
  if (end < 0 || end > state.posMax || /^\s|\s$|^$/.test(state.src.slice(state.pos + 2, end))) {
    return false;
  }
  if (!silent) {
    const max = state.posMax;
    state.push('mark_open', 'mark', 1);
    state.pos += 2;
    state.posMax = end;
    state.md.inline.tokenize(state);
    state.push('mark_close', 'mark', -1);
    state.posMax = max;
  }
  state.pos = end + 2;
  return true;
});

md.core.ruler.before('inline', 'callouts', ({ tokens, Token }) => {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== 'blockquote_open' || tokens[i + 2]?.type !== 'inline') continue;
    const inline = tokens[i + 2];
    const m = /^\[!([\w-]+)\]([+-]?)[ \t]*([^\n]*)(?:\n|$)/.exec(inline.content);
    if (!m) continue;
    const { level } = tokens[i];
    const close = tokens.findIndex(
      (t, j) => j > i && t.type === 'blockquote_close' && t.level === level,
    );
    const type = m[1].toLowerCase();
    tokens[i].tag = tokens[close].tag = 'details';
    tokens[i].attrSet('class', 'callout');
    tokens[i].attrSet('data-callout', type);
    if (m[2] !== '-') tokens[i].attrSet('open', '');
    const title = new Token('callout_title', '', 0);
    title.content = m[3] || type[0].toUpperCase() + type.slice(1);
    inline.content = inline.content.slice(m[0].length);
    tokens.splice(i + 1, inline.content ? 0 : 3, title);
  }
});
md.renderer.rules.callout_title = (tokens, i, _opts, env) =>
  `<summary>${md.renderInline(tokens[i].content, { path: env.path })}</summary>`;

md.core.ruler.push('blocks', ({ tokens, Token, env }) => {
  tokens.forEach((t, i) => {
    if (t.map && t.nesting === 1) t.attrSet('data-l', t.map[0] + (env.lineOffset ?? 0));
    if (t.type === 'heading_open') {
      t.attrSet('data-heading', headingKey(tokens[i + 1].content));
    }
    if (t.type !== 'inline' || !t.children?.length) return;
    const last = t.children.at(-1);
    const block = last.type === 'text' && /(?:^|\s)\^([\w-]+)$/.exec(last.content);
    if (block) {
      last.content = last.content.slice(0, block.index);
      tokens[i - 1].attrSet('data-block', block[1]);
    }
    const first = t.children[0];
    const item = tokens[i - 2];
    const task = /^\[([ xX/-])\]\s/.exec(first.content);
    if (first.type !== 'text' || item?.type !== 'list_item_open' || !task) return;
    first.content = first.content.slice(task[0].length);
    item.attrJoin('class', 'task');
    const box = new Token('html_inline', '', 0);
    const line = item.map[0] + (env.lineOffset ?? 0);
    const checked = /x/i.test(task[1]) ? ' checked' : '';
    box.content = `<input type="checkbox" aria-label="Done" data-line="${line}"${checked}>`;
    t.children.unshift(box);
  });
});

const isExternal = url => /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(url);
const decode = s => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

md.renderer.rules.image = (tokens, i, _opts, env) => {
  const src = tokens[i].attrGet('src');
  const alt = tokens[i].content;
  if (isExternal(src)) {
    const w = /\|(\d+)$/.exec(alt)?.[1];
    return `<img src="${esc(src)}" alt="${esc(alt)}" loading="lazy"${w ? ` width="${w}"` : ''}>`;
  }
  const path = resolveLink(decode(src), env.path, 'md');
  return path ? mediaHtml(path, alt) : `<span class="missing">${esc(decode(src))}</span>`;
};

md.renderer.rules.link_open = (tokens, i, opts, env, self) => {
  const token = tokens[i];
  const href = token.attrGet('href') ?? '';
  if (isExternal(href)) {
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener noreferrer');
    token.attrSet('class', 'external');
  } else {
    const [target, sub = ''] = href.split('#').map(decode);
    // Reuses the wikilink markup, minus the closing tag markdown-it adds.
    return linkHtml(target, sub, '', env, 'md').replace(/<\/a>$/, '');
  }
  return self.renderToken(tokens, i, opts);
};

// Removes %%comments%% but keeps line numbers, which checkboxes rely on.
function stripComments(text) {
  const masked = maskCode(text);
  let out = '';
  let pos = 0;
  for (const m of masked.matchAll(/%%[\s\S]*?%%/g)) {
    out += text.slice(pos, m.index) + m[0].replace(/[^\n]/g, '');
    pos = m.index + m[0].length;
  }
  return out + text.slice(pos);
}

function toFragment(html) {
  return DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    ADD_ATTR: ['target'],
    FORBID_TAGS: ['style', 'form'],
  });
}

function section(text, sub) {
  if (!sub) return text;
  const { raw, body } = splitFrontmatter(text);
  if (sub.startsWith('^')) {
    const id = sub.slice(1);
    const blocks = body.split(/\n\s*\n/);
    return blocks.find(b => new RegExp(`\\^${id.replace(/[^\w-]/g, '')}\\s*$`, 'm').test(b)) ?? '';
  }
  const headings = parseHeadings(text);
  const at = headings.findIndex(x => headingKey(x.text) === headingKey(sub.split('#').pop()));
  if (at < 0) return raw + body;
  const next = headings.slice(at + 1).find(x => x.level <= headings[at].level);
  return text.split('\n').slice(headings[at].line, next?.line).join('\n');
}

function properties(props, path) {
  const rows = Object.entries(props);
  if (!rows.length) return null;
  return h(
    'dl',
    { class: 'props' },
    rows.map(([key, value]) => {
      const list = [value].flat();
      const cells = list.map(v => {
        const html = /^tags?$/i.test(key)
          ? tagHtml(v.replace(/^#/, ''))
          : md.renderInline(v, { path });
        return h('span', {}, toFragment(html));
      });
      return h('div', {}, h('dt', {}, key), h('dd', {}, cells));
    }),
  );
}

export function renderNote(text, path, { depth = 0 } = {}) {
  const { raw, body, props } = splitFrontmatter(text);
  const env = { path, lineOffset: raw.split('\n').length - 1 };
  const root = h('div', { class: 'markdown' });
  if (!depth) root.append(...[properties(props, path)].filter(Boolean));
  root.append(toFragment(md.render(stripComments(body), env)));

  for (const table of root.querySelectorAll('table')) {
    const wrap = h('div', { class: 'table-wrap' });
    table.replaceWith(wrap);
    wrap.append(table);
  }
  // An embedded note's checkboxes belong to another file's line numbers.
  if (depth) root.querySelectorAll('input[data-line]').forEach(i => (i.disabled = true));

  for (const el of root.querySelectorAll('.embed[data-embed]')) {
    const target = el.dataset.embed;
    const sub = el.dataset.sub ?? '';
    el.append(h('a', { class: 'embed-title internal', href: noteHref(target, sub) }, noteTitle(target)));
    if (depth >= 3) continue;
    getNote(target).then(
      note => el.append(renderNote(section(note.content, sub), target, { depth: depth + 1 })),
      () => el.append(h('span', { class: 'missing' }, 'Could not be loaded')),
    );
  }
  return root;
}

export function findAnchor(root, sub) {
  if (sub.startsWith('^')) {
    return root.querySelector(`[data-block="${CSS.escape(sub.slice(1))}"]`);
  }
  const key = headingKey(sub.split('#').pop());
  return root.querySelector(`[data-heading="${CSS.escape(key)}"]`);
}
