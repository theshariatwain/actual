import { autocompletion, completionKeymap, startCompletion } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentLess, indentMore, indentWithTab } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { HighlightStyle, indentUnit, syntaxHighlighting } from '@codemirror/language';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { EditorSelection, EditorState } from '@codemirror/state';
import { Decoration, drawSelection, EditorView, keymap, MatchDecorator, placeholder, ViewPlugin } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';

const highlight = HighlightStyle.define([
  { tag: t.heading1, class: 'md-h1' },
  { tag: t.heading2, class: 'md-h2' },
  { tag: t.heading3, class: 'md-h3' },
  { tag: [t.heading4, t.heading5, t.heading6], class: 'md-h4' },
  { tag: t.strong, class: 'md-strong' },
  { tag: t.emphasis, class: 'md-em' },
  { tag: t.strikethrough, class: 'md-strike' },
  { tag: t.monospace, class: 'md-code' },
  { tag: t.quote, class: 'md-quote' },
  { tag: [t.link, t.url], class: 'md-link' },
  { tag: [t.processingInstruction, t.contentSeparator, t.meta], class: 'md-mark' },
]);

function matcher(regexp, className) {
  const deco = new MatchDecorator({
    regexp,
    decoration: Decoration.mark({ class: className }),
  });
  return ViewPlugin.define(
    view => ({
      decorations: deco.createDeco(view),
      update(u) {
        this.decorations = deco.updateDeco(u, this.decorations);
      },
    }),
    { decorations: v => v.decorations },
  );
}

/** Toggles a pair of markers around each selection. */
function wrap(view, open, close = open) {
  view.dispatch(
    view.state.changeByRange(range => {
      const { doc } = view.state;
      const { from, to } = range;
      const wrapped =
        doc.sliceString(from - open.length, from) === open &&
        doc.sliceString(to, to + close.length) === close;
      if (wrapped) {
        return {
          changes: [
            { from: from - open.length, to: from },
            { from: to, to: to + close.length },
          ],
          range: EditorSelection.range(from - open.length, to - open.length),
        };
      }
      return {
        changes: [{ from, insert: open }, { from: to, insert: close }],
        range: EditorSelection.range(from + open.length, to + open.length),
      };
    }),
    { userEvent: 'input' },
  );
  view.focus();
  return true;
}

function editLines(view, change) {
  const { state } = view;
  const changes = [];
  const seen = new Set();
  for (const r of state.selection.ranges) {
    for (let pos = r.from; pos <= r.to; ) {
      const line = state.doc.lineAt(pos);
      if (!seen.has(line.number)) {
        seen.add(line.number);
        const next = change(line.text);
        if (next) changes.push({ from: line.from + next.from, to: line.from + next.to, insert: next.insert });
      }
      pos = line.to + 1;
    }
  }
  view.dispatch({ changes, userEvent: 'input' });
  view.focus();
  return true;
}

const toggleTask = text => {
  const [, indent, bullet = '', box] = /^(\s*)((?:[-*+]|\d+[.)])\s+)?(\[[ xX]\]\s)?/.exec(text);
  const from = indent.length;
  if (bullet && box) {
    const at = from + bullet.length + 1;
    return { from: at, to: at + 1, insert: text[at] === ' ' ? 'x' : ' ' };
  }
  return { from, to: from + bullet.length, insert: `${bullet || '- '}[ ] ` };
};
const toggleBullet = text => {
  const [, indent, bullet = ''] = /^(\s*)([-*+]\s+)?/.exec(text);
  return { from: indent.length, to: indent.length + bullet.length, insert: bullet ? '' : '- ' };
};

export function createEditor({ parent, onChange, onOpenLink, onFiles, getLinks, getTags }) {
  let quiet = false;

  function complete(ctx) {
    const link = ctx.matchBefore(/\[\[[^[\]\n|#]*$/);
    if (link) {
      return {
        from: link.from + 2,
        options: getLinks().map(o => ({
          label: o.label,
          detail: o.detail,
          type: 'text',
          apply(view, _c, from, to) {
            const closed = view.state.sliceDoc(to, to + 2) === ']]';
            view.dispatch({
              changes: { from, to, insert: o.insert + (closed ? '' : ']]') },
              selection: { anchor: from + o.insert.length + 2 },
              userEvent: 'input.complete',
            });
          },
        })),
        validFor: /^[^[\]\n|#]*$/,
      };
    }
    const tag = ctx.matchBefore(/(?:^|\s)#[\p{L}\p{N}_\-/]+$/u);
    if (tag) {
      return {
        from: tag.from + tag.text.indexOf('#') + 1,
        options: getTags().map(label => ({ label })),
        validFor: /^[\p{L}\p{N}_\-/]*$/u,
      };
    }
    return null;
  }

  const extensions = crlf => [
    history(),
    drawSelection(),
    EditorView.lineWrapping,
    indentUnit.of('  '),
    crlf ? EditorState.lineSeparator.of('\r\n') : [],
    markdown({ base: markdownLanguage }),
    syntaxHighlighting(highlight),
    matcher(/!?\[\[[^\]\n]+\]\]/g, 'cm-wikilink'),
    matcher(/(?<=^|[\s(,;])#[\p{L}\p{N}_\-/]*[\p{L}_\-/][\p{L}\p{N}_\-/]*/gu, 'cm-tag'),
    autocompletion({ override: [complete], icons: false }),
    search({ top: true }),
    highlightSelectionMatches(),
    placeholder('Start writing. Type [[ to link a note.'),
    keymap.of([
      { key: 'Mod-b', run: v => wrap(v, '**') },
      { key: 'Mod-i', run: v => wrap(v, '*') },
      { key: 'Mod-l', run: v => editLines(v, toggleTask) },
      ...completionKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...defaultKeymap,
      indentWithTab,
    ]),
    EditorView.contentAttributes.of({
      'aria-label': 'Note text',
      spellcheck: 'true',
      autocorrect: 'on',
      autocapitalize: 'sentences',
    }),
    EditorView.updateListener.of(u => {
      if (u.docChanged && !quiet) onChange(u.state.sliceDoc());
    }),
    EditorView.domEventHandlers({
      mousedown(e, view) {
        if (!(e.metaKey || e.ctrlKey)) return false;
        const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
        if (pos === null) return false;
        const line = view.state.doc.lineAt(pos);
        for (const m of line.text.matchAll(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) {
          const at = line.from + m.index;
          if (pos >= at && pos <= at + m[0].length) {
            e.preventDefault();
            onOpenLink(m[1]);
            return true;
          }
        }
        return false;
      },
      paste: (e, view) => takeFiles(e, e.clipboardData, view.state.selection.main.head),
      drop: (e, view) =>
        takeFiles(e, e.dataTransfer, view.posAtCoords({ x: e.clientX, y: e.clientY }) ?? 0),
    }),
  ];

  function takeFiles(e, data, pos) {
    const files = [...(data?.files ?? [])];
    // Office apps attach a picture of copied text next to the text itself.
    if (!files.length || data.types.includes('text/plain')) return false;
    e.preventDefault();
    onFiles(files, pos);
    return true;
  }

  const view = new EditorView({ parent });

  return {
    view,
    load(content) {
      view.setState(EditorState.create({ doc: content, extensions: extensions(content.includes('\r\n')) }));
    },
    /** Takes in an outside change with the cursor and undo history intact. */
    sync(content) {
      const old = view.state.sliceDoc();
      if (old === content) return;
      if (old.includes('\r') || content.includes('\r')) return this.load(content);
      let start = 0;
      while (start < old.length && old[start] === content[start]) start++;
      let end = 0;
      const max = Math.min(old.length, content.length) - start;
      while (end < max && old.at(-1 - end) === content.at(-1 - end)) end++;
      quiet = true;
      view.dispatch({
        changes: { from: start, to: old.length - end, insert: content.slice(start, content.length - end) },
      });
      quiet = false;
    },
    insert(text, pos = view.state.selection.main.head) {
      const at = Math.min(pos, view.state.doc.length);
      view.dispatch({
        changes: { from: at, insert: text },
        selection: { anchor: at + text.length },
        userEvent: 'input',
      });
      view.focus();
    },
    goToLine(line) {
      const { from } = view.state.doc.line(Math.min(line + 1, view.state.doc.lines));
      view.dispatch({ selection: { anchor: from }, effects: EditorView.scrollIntoView(from, { y: 'start', yMargin: 24 }) });
      view.focus();
    },
    commands: {
      link: () => {
        wrap(view, '[[', ']]');
        startCompletion(view);
      },
      bold: () => wrap(view, '**'),
      task: () => editLines(view, toggleTask),
      bullet: () => editLines(view, toggleBullet),
      indent: () => indentMore(view),
      outdent: () => indentLess(view),
    },
  };
}
