import { noteTitle } from './parse.js';

const fold = s => s.normalize('NFC').toLowerCase();

export function parseQuery(query) {
  const terms = [];
  for (const m of query.matchAll(
    /(-?)(?:(tag|path|file):)?(?:"([^"]+)"|(\S+))/gi,
  )) {
    let value = fold(m[3] ?? m[4]);
    let field = m[2]?.toLowerCase() ?? 'text';
    if (field === 'text' && !m[3] && /^#./.test(value)) field = 'tag';
    if (field === 'tag') value = value.replace(/^#/, '');
    if (value) terms.push({ field, value, not: m[1] === '-' });
  }
  return terms;
}

function matches(term, note) {
  switch (term.field) {
    case 'tag':
      return note.tags.some(t => {
        const tag = fold(t);
        return tag === term.value || tag.startsWith(`${term.value}/`);
      });
    case 'path':
      return note.lowerPath.includes(term.value);
    case 'file':
      return note.title.includes(term.value);
    default:
      return note.title.includes(term.value) || note.lower.includes(term.value);
  }
}

/** `notes` is any iterable of {path, content, tags}. */
export function searchNotes(notes, query, limit = 100) {
  const terms = parseQuery(query);
  if (!terms.length) return [];
  const words = terms
    .filter(t => t.field === 'text' && !t.not)
    .map(t => t.value);
  const results = [];
  for (const { path, content, tags } of notes) {
    const note = {
      tags,
      title: fold(noteTitle(path)),
      lowerPath: fold(path),
      lower: fold(content),
    };
    if (!terms.every(t => matches(t, note) !== t.not)) continue;

    let score = 0;
    for (const w of words) {
      if (note.title === w) score += 100;
      else if (note.title.startsWith(w)) score += 50;
      else if (note.title.includes(w)) score += 25;
    }
    const snippets = [];
    if (words.length) {
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = fold(lines[i]);
        const hit = words.find(w => line.includes(w));
        if (!hit) continue;
        score += 1;
        if (snippets.length < 3) {
          const from = Math.max(0, line.indexOf(hit) - 40);
          snippets.push({
            line: i,
            text: (from ? '…' : '') + lines[i].slice(from, from + 160).trim(),
          });
        }
      }
    }
    results.push({ path, score, snippets });
  }
  return results
    .sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1))
    .slice(0, limit);
}
