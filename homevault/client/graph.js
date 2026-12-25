import { forceCenter, forceLink, forceManyBody, forceSimulation, forceX, forceY } from 'd3-force';

import { noteTitle } from '../shared/parse.js';

import { notePaths, outgoing } from './store.js';

export function openGraph(canvas, { current, onOpen }) {
  const ctx = canvas.getContext('2d');
  const nodes = notePaths().map(path => ({ path, title: noteTitle(path), degree: 0 }));
  const byPath = new Map(nodes.map(n => [n.path, n]));
  const links = [];
  for (const n of nodes) {
    for (const dest of outgoing(n.path)) {
      const target = byPath.get(dest);
      if (!target) continue;
      links.push({ source: n, target });
      n.degree++;
      target.degree++;
    }
  }
  for (const n of nodes) n.r = 3 + Math.sqrt(n.degree) * 1.6;

  const view = { x: 0, y: 0, k: 1 };
  let hover = null;
  let width = 0;
  let height = 0;
  let frame = 0;
  let moved = false;

  const css = name => getComputedStyle(canvas).getPropertyValue(name).trim();

  function draw() {
    frame = 0;
    const dpr = devicePixelRatio || 1;
    const [line, dot, accent, text] = ['--line-strong', '--muted', '--accent', '--text'].map(css);
    const near = new Set();
    if (hover) {
      near.add(hover);
      for (const l of links) {
        if (l.source === hover) near.add(l.target);
        if (l.target === hover) near.add(l.source);
      }
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.translate(width / 2 + view.x, height / 2 + view.y);
    ctx.scale(view.k, view.k);
    ctx.lineWidth = 1 / view.k;
    for (const l of links) {
      const lit = hover && (l.source === hover || l.target === hover);
      ctx.globalAlpha = hover && !lit ? 0.25 : 1;
      ctx.strokeStyle = lit ? accent : line;
      ctx.beginPath();
      ctx.moveTo(l.source.x, l.source.y);
      ctx.lineTo(l.target.x, l.target.y);
      ctx.stroke();
    }
    ctx.font = `${12 / view.k}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    for (const n of nodes) {
      ctx.globalAlpha = hover && !near.has(n) ? 0.25 : 1;
      ctx.fillStyle = n === hover || n.path === current ? accent : dot;
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.r, 0, 7);
      ctx.fill();
      const label = near.has(n) || n.path === current || view.k > 1.4 || nodes.length <= 60;
      if (label) {
        ctx.fillStyle = text;
        ctx.fillText(n.title.slice(0, 40), n.x, n.y + n.r + 14 / view.k);
      }
    }
    ctx.globalAlpha = 1;
  }
  const paint = () => (frame ||= requestAnimationFrame(draw));

  function fit() {
    if (!nodes.length) return;
    const xs = nodes.map(n => n.x);
    const ys = nodes.map(n => n.y);
    const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
    const [y0, y1] = [Math.min(...ys), Math.max(...ys)];
    view.k = Math.min(1.8, width / (x1 - x0 + 160), height / (y1 - y0 + 120));
    view.x = (-(x0 + x1) / 2) * view.k;
    view.y = (-(y0 + y1) / 2) * view.k;
  }

  const sim = forceSimulation(nodes)
    .force('link', forceLink(links).distance(60).strength(0.5))
    .force('charge', forceManyBody().strength(-140).distanceMax(500))
    .force('center', forceCenter())
    .force('x', forceX().strength(0.05))
    .force('y', forceY().strength(0.05))
    .stop();
  // Settle most of the way before the first paint; no wobble on open.
  for (let i = 0, n = nodes.length > 1500 ? 40 : 160; i < n; i++) sim.tick();
  sim.on('tick', paint);

  const resize = new ResizeObserver(() => {
    const first = !width;
    ({ clientWidth: width, clientHeight: height } = canvas);
    canvas.width = width * devicePixelRatio;
    canvas.height = height * devicePixelRatio;
    if (first && width) fit();
    paint();
  });
  resize.observe(canvas);

  const toWorld = e => {
    const box = canvas.getBoundingClientRect();
    return [
      (e.clientX - box.left - width / 2 - view.x) / view.k,
      (e.clientY - box.top - height / 2 - view.y) / view.k,
    ];
  };
  function hit(e) {
    const [x, y] = toWorld(e);
    const reach = (e.pointerType === 'touch' ? 16 : 5) / view.k;
    let best = null;
    let bestD = Infinity;
    for (const n of nodes) {
      const d = Math.hypot(n.x - x, n.y - y) - n.r;
      if (d < reach && d < bestD) [best, bestD] = [n, d];
    }
    return best;
  }
  function zoom(factor, cx, cy) {
    const k = Math.max(0.05, Math.min(6, view.k * factor));
    const box = canvas.getBoundingClientRect();
    const px = cx - box.left - width / 2;
    const py = cy - box.top - height / 2;
    view.x = px - ((px - view.x) * k) / view.k;
    view.y = py - ((py - view.y) * k) / view.k;
    view.k = k;
    paint();
  }

  const pointers = new Map();
  let drag = null;
  const stop = new AbortController();
  const listen = (type, fn, opts) => canvas.addEventListener(type, fn, { signal: stop.signal, ...opts });

  listen('pointerdown', e => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, e);
    if (pointers.size === 1) {
      moved = false;
      drag = hit(e);
    } else {
      moved = true;
      drag = null;
    }
  });
  listen('pointermove', e => {
    const last = pointers.get(e.pointerId);
    if (!last) {
      const over = hit(e);
      if (over !== hover) {
        hover = over;
        canvas.style.cursor = over ? 'pointer' : 'grab';
        paint();
      }
      return;
    }
    if (!moved && Math.hypot(e.clientX - last.clientX, e.clientY - last.clientY) < 4) return;
    moved = true;
    if (pointers.size === 2) {
      const other = [...pointers.values()].find(p => p.pointerId !== e.pointerId);
      const gap = p => Math.hypot(p.clientX - other.clientX, p.clientY - other.clientY) || 1;
      zoom(gap(e) / gap(last), (e.clientX + other.clientX) / 2, (e.clientY + other.clientY) / 2);
    } else if (drag) {
      [drag.fx, drag.fy] = toWorld(e);
      sim.alpha(Math.max(sim.alpha(), 0.2)).restart();
    } else {
      view.x += e.clientX - last.clientX;
      view.y += e.clientY - last.clientY;
      paint();
    }
    pointers.set(e.pointerId, e);
  });
  const release = e => {
    if (!pointers.delete(e.pointerId)) return;
    if (drag) drag.fx = drag.fy = null;
    if (e.type === 'pointerup' && !moved && drag) onOpen(drag.path);
    drag = null;
  };
  listen('pointerup', release);
  listen('pointercancel', release);
  listen(
    'wheel',
    e => {
      e.preventDefault();
      zoom(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)), e.clientX, e.clientY);
    },
    { passive: false },
  );

  return () => {
    stop.abort();
    sim.stop();
    resize.disconnect();
    cancelAnimationFrame(frame);
  };
}
