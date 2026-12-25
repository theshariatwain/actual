const ICONS = {
  menu: 'M4 6h16M4 12h16M4 18h16',
  back: 'M15 5l-7 7 7 7',
  forward: 'M9 5l7 7-7 7',
  chevron: 'M9 6l6 6-6 6',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  search: 'M11 18a7 7 0 100-14 7 7 0 000 14zM20 20l-4-4',
  folder: 'M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z',
  newFolder: 'M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2zM12 10.500v5M9.5 13h5',
  newNote: 'M13 4H6a2 2 0 00-2 2v12a2 2 0 002 2h12a2 2 0 002-2v-7M18.5 3.500a2 2 0 013 3L13 15l-4 1 1-4z',
  tag: 'M4 4h8l8 8-8 8-8-8zM8 8h.01',
  calendar: 'M5 5h14a1 1 0 011 1v13a1 1 0 01-1 1H5a1 1 0 01-1-1V6a1 1 0 011-1zM4 10h16M8 3v4M16 3v4',
  graph: 'M6 8a2 2 0 100-4 2 2 0 000 4zM18 11a2 2 0 100-4 2 2 0 000 4zM9 20a2 2 0 100-4 2 2 0 000 4zM8 6.500l8 2M7 8l1.7 8M16.5 10.500l-6 6',
  settings: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 9a2 2 0 100-4 2 2 0 000 4zM9 19a2 2 0 100-4 2 2 0 000 4z',
  edit: 'M4 20l1-5L16 4l4 4L9 19z',
  read: 'M12 6c-2-1.5-5-2-8-1.500V18c3-.5 6 0 8 1.5 2-1.5 5-2 8-1.500V4.500C17 4 14 4.5 12 6zM12 6v13.5',
  info: 'M4 5h16v14H4zM15 5v14',
  close: 'M6 6l12 12M18 6L6 18',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9h.01',
  check: 'M4 5h16v14H4zM8 12l3 3 5-6',
  list: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  file: 'M6 3h8l5 5v13H6zM14 3v5h5',
};

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(svg.namespaceURI, 'path');
  p.setAttribute('d', ICONS[name]);
  svg.append(p);
  return svg;
}

export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false));
  return el;
}

export const iconButton = (name, label, onclick, extra = {}) =>
  h('button', { class: 'icon-button', type: 'button', 'aria-label': label, title: label, onclick, ...extra }, icon(name));

let toastTimer;
export function toast(message) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 4500);
}

function openDialog(className, content, { onclose } = {}) {
  const dialog = h('dialog', { class: className }, content);
  dialog.addEventListener('close', () => {
    dialog.remove();
    onclose?.(dialog.returnValue);
  });
  dialog.addEventListener('click', e => {
    if (e.target === dialog) dialog.close('');
  });
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

/** items: {label, icon, danger, checked, action} or null for a divider. */
export function menu(anchor, items) {
  const buttons = items.map(item =>
    item
      ? h(
          'button',
          {
            type: 'button',
            class: item.danger ? 'danger' : null,
            onclick: () => {
              dialog.close('');
              item.action();
            },
          },
          item.label,
          item.checked && h('span', { class: 'mark' }, '✓'),
        )
      : h('hr'),
  );
  const dialog = openDialog('menu', buttons);
  dialog.addEventListener('keydown', e => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const list = [...dialog.querySelectorAll('button')];
    const at = list.indexOf(document.activeElement);
    list[(at + step + list.length) % list.length].focus();
  });
  if (matchMedia('(max-width: 760px)').matches) return;
  const { left, bottom, top } =
    anchor instanceof Element ? anchor.getBoundingClientRect() : { left: anchor.x, bottom: anchor.y, top: anchor.y };
  const box = dialog.getBoundingClientRect();
  const y = bottom + box.height + 8 > innerHeight ? Math.max(8, top - box.height - 4) : bottom + 4;
  dialog.style.left = `${Math.max(8, Math.min(left, innerWidth - box.width - 8))}px`;
  dialog.style.top = `${y}px`;
}

/** `check(value)` returns an error message, or nothing when it is fine. */
export function prompt({ title, value = '', action, check }) {
  return new Promise(resolve => {
    let result = null;
    const input = h('input', { type: 'text', value, 'aria-label': title, autocomplete: 'off', autocapitalize: 'sentences' });
    const error = h('p', { class: 'error', role: 'alert' });
    const form = h(
      'form',
      {
        onsubmit: e => {
          e.preventDefault();
          const v = input.value.trim();
          const message = check?.(v);
          if (message) return (error.textContent = message);
          result = v;
          dialog.close('');
        },
      },
      h('h2', {}, title),
      input,
      error,
      h('div', { class: 'actions' },
        h('button', { type: 'button', onclick: () => dialog.close('') }, 'Cancel'),
        h('button', { type: 'submit', class: 'primary' }, action)),
    );
    const dialog = openDialog('box', form, { onclose: () => resolve(result) });
    input.focus();
    input.select();
  });
}

export function confirm({ title, text, action }) {
  return new Promise(resolve => {
    let ok = false;
    const dialog = openDialog(
      'box',
      [
        h('h2', {}, title),
        h('p', {}, text),
        h('div', { class: 'actions' },
          h('button', { type: 'button', onclick: () => dialog.close('') }, 'Cancel'),
          h('button', { type: 'button', class: 'primary danger', onclick: () => { ok = true; dialog.close(''); } }, action)),
      ],
      { onclose: () => resolve(ok) },
    );
  });
}

function fuzzy(query, text) {
  if (!query) return 0;
  const t = text.toLowerCase();
  const at = t.indexOf(query);
  if (at >= 0) return 1000 - at - t.length / 100 + (at === 0 ? 100 : 0);
  let score = 0;
  let pos = -1;
  for (const c of query) {
    if (c === ' ') continue;
    const next = t.indexOf(c, pos + 1);
    if (next < 0) return null;
    score += next === pos + 1 ? 5 : -1;
    pos = next;
  }
  return score;
}

/** items: {label, detail, value, search?}. createLabel(q) offers a new entry. */
export function pick({ placeholder, items, createLabel }) {
  return new Promise(resolve => {
    let result = null;
    let rows = [];
    let active = 0;
    const list = h('ul', { role: 'listbox', id: 'pick-list' });
    const input = h('input', {
      type: 'text', placeholder, 'aria-label': placeholder, autocomplete: 'off', autocapitalize: 'off',
      spellcheck: 'false', role: 'combobox', 'aria-controls': 'pick-list', 'aria-expanded': 'true',
      oninput: update,
      onkeydown: e => {
        const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
        if (step && rows.length) {
          e.preventDefault();
          active = (active + step + rows.length) % rows.length;
          paint();
        } else if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          choose(active);
        }
      },
    });
    function choose(i) {
      if (!rows[i]) return;
      result = rows[i].create ? { create: input.value.trim() } : { value: rows[i].value };
      dialog.close('');
    }
    function paint() {
      [...list.children].forEach((li, i) => li.setAttribute('aria-selected', i === active));
      list.children[active]?.scrollIntoView({ block: 'nearest' });
    }
    function update() {
      const q = input.value.trim().toLowerCase();
      rows = items
        .map(item => ({ ...item, score: fuzzy(q, item.search ?? item.label) }))
        .filter(r => r.score !== null)
        .sort((a, b) => b.score - a.score)
        .slice(0, 60);
      if (createLabel && q && !items.some(i => i.label.toLowerCase() === q)) {
        rows.push({ create: true, label: createLabel(input.value.trim()) });
      }
      active = 0;
      list.replaceChildren(
        ...rows.map((r, i) =>
          h('li', { role: 'option', onclick: () => choose(i) }, h('span', {}, r.label), r.detail && h('small', {}, r.detail)),
        ),
      );
      if (!rows.length) list.append(h('li', { class: 'empty' }, 'No matches'));
      paint();
    }
    const dialog = openDialog('picker', [input, list], { onclose: () => resolve(result) });
    update();
    input.focus();
  });
}
