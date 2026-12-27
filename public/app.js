import { interpret, noise } from './escpos.js';

const $ = id => document.getElementById(id);
const printers = new Map();   // name -> { meta, chunks, result, el, dirty }
let zoom = Number(localGet('zoom') ?? 0.7), selected = null, selectedPiece = null, addresses = [], profiles = {};
const addrList = () => (addresses.length ? addresses : [{ ip: location.hostname, kind: '' }]);
const target = p => `${addrList()[0].ip}:${p.meta.port}`;

function localGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function localSet(k, v) { try { localStorage.setItem(k, v); } catch {} }

// ---- data
const b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const toChunk = c => ({ ...c, bytes: b64(c.data) });

async function load() {
  const state = await fetch('api/state').then(r => r.json());
  addresses = state.addresses;
  profiles = state.profiles;
  $('printers').innerHTML = '';
  printers.clear();
  for (const p of state.printers) {
    const { chunks, ...meta } = p;
    printers.set(p.id, { meta, chunks: chunks.map(toChunk), el: null, dirty: true });
  }
  if (!selected || !printers.has(selected)) selected = state.printers[0]?.id ?? null;
  for (const p of printers.values()) buildColumn(p);
  schedule();
}

const es = new EventSource('events');
es.onopen = () => { $('live').classList.add('ok'); load(); };
es.onerror = () => $('live').classList.remove('ok');
es.addEventListener('chunk', e => {
  const { printer, chunk } = JSON.parse(e.data), p = printers.get(printer);
  if (!p) return;
  p.chunks.push(toChunk(chunk));
  if (p.chunks.length > 300) p.chunks.shift();
  p.dirty = true; p.fresh = chunk.conn;
  schedule();
});
es.addEventListener('printer', e => {
  const meta = JSON.parse(e.data);
  let p = printers.get(meta.id);
  if (!p) {   // added from another tab / this tab's dialog
    printers.set(meta.id, (p = { meta, chunks: [], el: null, dirty: true }));
    buildColumn(p);
  }
  if (['paper', 'cutOffset', 'profile'].some(k => meta[k] !== p.meta[k])) p.dirty = true;
  p.meta = meta;
  updateHead(p);
  schedule();
});
es.addEventListener('removed', e => {
  const id = JSON.parse(e.data).printer, p = printers.get(id);
  if (!p) return;
  p.el.remove();
  printers.delete(id);
  if (selected === id) { selected = printers.keys().next().value ?? null; renderLog(); }
});
es.addEventListener('rejected', e => {
  const p = printers.get(JSON.parse(e.data).printer);
  if (p) flash(p, 'KONEKSI DITOLAK (sibuk)');
});
es.addEventListener('order', e => {
  if (dragging) return;
  for (const id of JSON.parse(e.data).ids) { const p = printers.get(id); if (p) $('printers').append(p.el); }
});
es.addEventListener('clear', e => {
  const p = printers.get(JSON.parse(e.data).printer);
  if (p) { p.chunks = []; p.dirty = true; schedule(); }
});

// ---- render
let raf = 0;
function schedule() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; renderAll(); }); }

function renderAll() {
  for (const p of printers.values()) {
    if (p.dirty) {
      p.result = interpret(p.chunks, { paper: p.meta.paper, cutOffset: p.meta.cutOffset, profile: p.meta.profile });
      p.dirty = false;
      drawRoll(p);
      if (p.fresh) {
        const job = p.result.jobs.find(j => j.conn === p.fresh);
        if (job?.entries.some(en => en.level === 'drawer')) flash(p, 'LACI DIBUKA');
        p.fresh = null;
      }
    }
    sizeRoll(p);
  }
  renderLog();
}

function buildColumn(p) {
  const el = document.createElement('section');
  el.className = 'printer';
  el.innerHTML = `
    <div class="phead">
      <span class="grip" title="Geser untuk pindah posisi">⠿</span><span class="live"></span><input class="name" spellcheck="false" maxlength="40" title="Klik untuk ganti nama"><span class="flash"></span>
      <span class="sp"></span>
      <span class="seg"><button data-paper="58">58mm</button><button data-paper="80">80mm</button></span>
    </div>
    <div class="addrs"></div>
    <div class="target"><span class="model"></span><span class="sp"></span><button class="clear" title="Buang semua kertas">Kosongkan</button><button class="logbtn">Log</button><button class="cfgbtn" title="Atur printer">Atur</button></div>
    <div class="body"><div class="slot"></div><div class="roll"></div></div>`;
  el.dataset.id = p.meta.id;
  el.querySelector('.grip').onpointerdown = e => startDrag(e, el);   // only the grip drags, inputs stay usable
  el.querySelectorAll('[data-paper]').forEach(btn => btn.onclick = () => patch(p, { paper: Number(btn.dataset.paper) }));
  el.querySelector('.clear').onclick = () => fetch(`api/printers/${encodeURIComponent(p.meta.id)}/chunks`, { method: 'DELETE' });
  const name = el.querySelector('.name');
  name.onkeydown = e => { if (e.key === 'Enter') name.blur(); if (e.key === 'Escape') { name.value = p.meta.label; name.blur(); } };
  name.onblur = () => { const v = name.value.trim(); if (v && v !== p.meta.label) patch(p, { label: v }); else name.value = p.meta.label; };
  el.querySelector('.addrs').onclick = e => { if (e.target.dataset.copy) copy(e.target.dataset.copy, e.target); };
  el.querySelector('.logbtn').onclick = () => select(p.meta.id);
  el.querySelector('.cfgbtn').onclick = () => openConfig(p);
  p.el = el;
  $('printers').append(el);
  updateHead(p);
}

function updateHead(p) {
  const el = p.el;
  if (!el) return;
  const name = el.querySelector('.name');
  if (document.activeElement !== name) name.value = p.meta.label;
  el.querySelector('.addrs').innerHTML = addrList().map(a => {
    const t = `${a.ip}:${p.meta.port}`;
    return `<div class="target"><span class="kind">${a.kind}</span><code class="addr">${t}</code><button data-copy="${t}">Salin</button></div>`;
  }).join('');
  el.querySelector('.phead .live').classList.toggle('ok', p.meta.connections > 0);
  el.querySelector('.phead .live').title = p.meta.connections ? `${p.meta.connections} koneksi aktif` : 'idle';
  el.querySelectorAll('[data-paper]').forEach(b => b.classList.toggle('on', Number(b.dataset.paper) === p.meta.paper));
  el.querySelector('.model').textContent = (profiles[p.meta.profile]?.label ?? p.meta.profile).split(' (')[0];
}

function flash(p, text) {
  const f = p.el.querySelector('.flash');
  f.innerHTML = `<span class="badge">${text}</span>`;
  setTimeout(() => (f.innerHTML = ''), 3500);
}

async function copy(text, btn) {
  try { await navigator.clipboard.writeText(text); }
  catch {   // non-HTTPS origin: clipboard API unavailable
    const ta = Object.assign(document.createElement('textarea'), { value: text });
    document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
  }
  btn.textContent = 'Tersalin';
  btn.classList.add('on');
  setTimeout(() => { btn.textContent = 'Salin'; btn.classList.remove('on'); }, 1500);
}

const patch = (p, body) => fetch(`api/printers/${encodeURIComponent(p.meta.id)}`, { method: 'PATCH', body: JSON.stringify(body) });


function pieceCanvas(piece, r) {
  const margin = (r.paperDots - r.printDots) / 2, H = Math.max(piece.height, 1);
  const c = document.createElement('canvas');
  c.width = r.paperDots; c.height = H;
  const ctx = c.getContext('2d'), img = ctx.createImageData(r.paperDots, H), d = img.data;
  const [ir, ig, ib] = getComputedStyle(document.documentElement).getPropertyValue('--ink').split(',').map(Number);
  piece.rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) if (row[x]) {
      const i = (y * r.paperDots + x + margin) * 4, a = 0.80 + noise(x, y + piece.start) * 0.2;
      d[i] = ir; d[i + 1] = ig; d[i + 2] = ib; d[i + 3] = a * 255;
    }
  });
  ctx.putImageData(img, 0, 0);
  return c;
}

function pieceEl(p, piece, isOpen, idx) {
  const r = p.result, div = document.createElement('div');
  div.className = 'piece' + (isOpen ? ' open' : '');
  div.append(pieceCanvas(piece, r));
  if (piece.cut === 'partial') div.insertAdjacentHTML('beforeend', '<span class="partial" title="potong sebagian: masih tersambung sedikit"></span>');
  const jobs = r.jobs.filter(j => piece.jobs.includes(j.conn));
  const warns = jobs.flatMap(j => j.entries).filter(e => e.level === 'warn').length;
  const errs = jobs.flatMap(j => j.entries).filter(e => e.level === 'err').length;
  const ts = jobs[0] ? new Date(jobs[0].ts).toLocaleTimeString('id-ID') : '';
  div.querySelector('canvas').title = 'klik untuk lihat log perintah';
  const tag = document.createElement('div');
  tag.className = 'tag';
  tag.innerHTML = `<b>${isOpen ? 'belum dipotong' : piece.cut === 'partial' ? 'potong sebagian' : 'dipotong'}</b><br>${ts}<br>job ${jobs.map(j => '#' + j.conn).join(' ') || '–'}<br>${(piece.height / 8).toFixed(0)} mm`
    + (warns ? `<br><span class="w">${warns} peringatan</span>` : '') + (errs ? `<br><span class="e">${errs} error</span>` : '');
  div.append(tag);
  div.onclick = () => { selectedPiece = { printer: p.meta.id, jobs: piece.jobs, key: isOpen ? 'open' : idx }; select(p.meta.id); highlightPieces(); };
  div.dataset.key = isOpen ? 'open' : idx;
  return div;
}

function drawRoll(p) {
  const roll = p.el.querySelector('.roll'), r = p.result;
  roll.innerHTML = '';
  const hasInk = pc => pc.rows.some(row => row.some(Boolean));
  if (hasInk(r.open)) roll.append(pieceEl(p, r.open, true));
  for (let k = r.pieces.length - 1; k >= 0; k--) roll.append(pieceEl(p, r.pieces[k], false, k));
  if (!roll.children.length) roll.innerHTML = `<div class="empty">Belum ada cetakan.<br>Kirim ESC/POS ke ${addrList().map(a => `<code>${a.ip}:${p.meta.port}</code>`).join(' atau ')}</div>`;
  highlightPieces();
}

function sizeRoll(p) {
  const r = p.result;
  if (!r) return;
  const w = Math.round(r.paperDots * zoom);
  p.el.style.width = Math.max(w + 110, 260) + 'px';   // room on the right for piece tags
  p.el.querySelector('.slot').style.width = w + 20 + 'px';
  p.el.querySelectorAll('.piece canvas').forEach(c => { c.style.width = w + 'px'; c.style.height = Math.round(c.height * zoom) + 'px'; });
}

function highlightPieces() {
  document.querySelectorAll('.piece.sel').forEach(e => e.classList.remove('sel'));
  if (!selectedPiece) return;
  printers.get(selectedPiece.printer)?.el.querySelector(`.piece[data-key="${selectedPiece.key}"]`)?.classList.add('sel');
}

// ---- log panel
function select(name) {
  if (selected !== name) selectedPiece = null;
  selected = name;
  setLog(true);
  updateHead(printers.get(name));
  renderLog();
  highlightPieces();
}

const esc = s => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
function renderLog() {
  const p = printers.get(selected);
  if ($('logp').hidden || !p?.result) return;
  $('logTitle').textContent = `${p.meta.label} · ${p.meta.paper}mm · ${target(p)}`;
  const hl = new Set(selectedPiece?.printer === selected ? selectedPiece.jobs : []);
  const jobs = [...p.result.jobs].reverse();
  $('logs').innerHTML = jobs.length ? jobs.map(j => `
    <div class="job${hl.has(j.conn) ? ' hl' : ''}">
      <h3>Job #${j.conn} <span>${new Date(j.ts).toLocaleTimeString('id-ID')} · ${j.end - j.start} byte · ${j.closed ? 'koneksi ditutup' : 'koneksi masih terbuka'}</span></h3>
      ${j.entries.map(e => `<div class="e ${e.level}"><span class="lbl">${esc(e.text)}</span>${e.hex ? `<span class="hx">${e.hex}</span>` : ''}</div>`).join('')}
    </div>`).join('') : '<div class="empty">Belum ada job.</div>';
  if (hl.size) $('logs').querySelector('.job.hl')?.scrollIntoView({ block: 'start' });
}

function setLog(show) {
  $('logp').hidden = !show;
  $('logtab').hidden = show;
  localSet('log', show ? '1' : '0');
  renderLog();
}
$('hideLog').onclick = () => setLog(false);
$('logtab').onclick = () => setLog(true);
setLog(localGet('log') !== '0');
$('hex').onchange = e => $('logs').classList.toggle('showhex', e.target.checked);

// ---- add / configure printer dialog
let editing = null;
function openConfig(p) {
  editing = p ?? null;
  const f = $('cfgForm'), m = p?.meta;
  $('cfgTitle').textContent = p ? `Atur printer · ${m.label}` : 'Tambah printer';
  f.profile.innerHTML = Object.entries(profiles).map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join('');
  const ports = [...printers.values()].map(x => x.meta.port);
  f.label.value = m?.label ?? `Printer ${printers.size + 1}`;
  f.port.value = m?.port ?? (ports.length ? Math.max(...ports) + 1 : 9100);
  f.paper.value = m?.paper ?? 80;
  f.profile.value = m?.profile ?? 'epson';
  f.cutOffset.value = m?.cutOffset ?? 96;
  $('cfgDelete').hidden = !p;
  $('cfgErr').textContent = '';
  $('cfg').showModal();
  f.label.select();
}
$('addPrinter').onclick = () => openConfig();
$('clearAll').onclick = () => confirm('Kosongkan kertas di SEMUA printer?') && fetch('api/chunks', { method: 'DELETE' });

// Trello-like column drag: the grabbed column moves live to where the pointer is; order saved on release
let dragging = null;
function startDrag(e, el) {
  e.preventDefault();
  if (dragging) return;
  const box = $('printers'), before = [...box.children].map(c => c.dataset.id).join();
  let lastX = e.clientX, timer;
  dragging = el;
  el.classList.add('dragging');
  const place = () => {
    const cols = [...box.children].filter(c => c !== el);
    const next = cols.find(c => { const r = c.getBoundingClientRect(); return lastX < r.left + r.width / 2; });
    if (next) { if (el.nextElementSibling !== next) box.insertBefore(el, next); }
    else if (box.lastElementChild !== el) box.append(el);
  };
  const edge = () => {   // auto-scroll when dragging near the left/right edge
    const r = box.getBoundingClientRect(), d = lastX < r.left + 60 ? -18 : lastX > r.right - 60 ? 18 : 0;
    if (d) { box.scrollLeft += d; place(); }
  };
  timer = setInterval(edge, 16);
  const move = ev => { lastX = ev.clientX; place(); };
  const end = () => {
    clearInterval(timer);
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', end);
    removeEventListener('pointercancel', end);
    el.classList.remove('dragging');
    dragging = null;
    const ids = [...box.children].map(c => c.dataset.id);
    if (ids.join() !== before) fetch('api/order', { method: 'PUT', body: JSON.stringify({ ids }) });
  };
  addEventListener('pointermove', move);
  addEventListener('pointerup', end);
  addEventListener('pointercancel', end);
}
$('cfgCancel').onclick = () => $('cfg').close();
$('cfgForm').onsubmit = async e => {
  e.preventDefault();
  const f = e.target;
  const body = { label: f.label.value.trim(), port: Number(f.port.value), paper: Number(f.paper.value), profile: f.profile.value, cutOffset: Number(f.cutOffset.value) };
  const res = editing ? await patch(editing, body) : await fetch('api/printers', { method: 'POST', body: JSON.stringify(body) });
  const out = await res.json();
  if (!res.ok) { $('cfgErr').textContent = out.error; return; }
  $('cfg').close();
  if (!editing) select(out.id);
};
$('cfgDelete').onclick = async () => {
  if (!editing || !confirm(`Hapus printer "${editing.meta.label}" (port ${editing.meta.port})? Semua cetakannya ikut hilang.`)) return;
  await fetch(`api/printers/${encodeURIComponent(editing.meta.id)}`, { method: 'DELETE' });
  $('cfg').close();
};
$('zoom').value = zoom;
$('zoomv').textContent = Math.round(zoom * 100) + '%';
$('zoom').oninput = e => { zoom = Number(e.target.value); $('zoomv').textContent = Math.round(zoom * 100) + '%'; localSet('zoom', zoom); for (const p of printers.values()) sizeRoll(p); };
