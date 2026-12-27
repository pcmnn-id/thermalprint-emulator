// ESC/POS thermal printer emulator: one TCP listener per virtual printer + web UI.
import net from 'node:net';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { extname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { deflateSync, crc32 } from 'node:zlib';
import { PROFILES, interpret, noise } from './public/escpos.js';

// PRINTERS="kasir:9100:80,bar:9101:58" -> name:port:paperMm[:cutOffsetDots]
const SPEC = process.env.PRINTERS || 'kasir:9100:80,bar:9101:58,kitchen:9102:80,kiosk:9103:58';
const HTTP_PORT = Number(process.env.HTTP_PORT || process.env.PORT || 8080);
const DEFAULT_CUT = 96;           // note: print head -> cutter distance in dots; calibrate per real model
const IDLE_FLUSH_MS = 300;        // connection kept open by the app: flush what arrived after this idle gap
const MAX_CHUNKS = 300;           // note: in-memory ring per printer, receipts are lost on restart
const DATA_DIR = process.env.DATA_DIR || join(import.meta.dirname, 'data');
const SETTINGS = join(DATA_DIR, 'settings.json');   // printers added/edited in the UI

let saved = {};
try { saved = JSON.parse(readFileSync(SETTINGS, 'utf8')); } catch {}

// Addresses the POS app can print to: ADVERTISE_HOST, else this host's IPv4s (Tailscale first, docker bridges skipped).
const hostAddresses = () => {
  if (process.env.ADVERTISE_HOST) return process.env.ADVERTISE_HOST.split(',').map(ip => ({ ip: ip.trim(), kind: 'Host' }));
  const ts = ip => { const [a, b] = ip.split('.').map(Number); return a === 100 && b >= 64 && b < 128; };
  const out = Object.entries(networkInterfaces())
    .filter(([name]) => !/^(docker|br-|veth|lo)/.test(name))
    .flatMap(([, list]) => list.filter(i => i.family === 'IPv4' && !i.internal))
    .map(i => ({ ip: i.address, kind: ts(i.address) ? 'Tailscale' : 'LAN' }));
  return out.sort((x, y) => (x.kind === 'Tailscale' ? -1 : 0) - (y.kind === 'Tailscale' ? -1 : 0));
};

const parseSpec = s => {
  const [name, port, paper = '80', cutOffset] = s.split(':');
  if (!name || !Number(port) || !['58', '80'].includes(paper)) throw new Error(`PRINTERS entry invalid: "${s}"`);
  return { id: name, label: name, port: Number(port), paper: Number(paper), profile: 'epson', cutOffset: cutOffset === undefined ? DEFAULT_CUT : Number(cutOffset) };
};
// settings.json wins over PRINTERS once the UI has saved something (older files were keyed by port)
const seed = Array.isArray(saved.printers) ? saved.printers
  : SPEC.split(',').map(s => s.trim()).filter(Boolean).map(parseSpec).map(p => ({ ...p, ...saved[p.port] }));

const printers = [];
const save = () => {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(SETTINGS, JSON.stringify({ printers: printers.map(({ id, label, port, paper, profile, cutOffset }) => ({ id, label, port, paper, profile, cutOffset })) }, null, 2));
  } catch (e) { console.error('cannot save settings:', e.message); }
};

const sse = new Set();
const broadcast = (event, data) => {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sse) res.write(msg);
};
const publicPrinter = p => ({ id: p.id, label: p.label, port: p.port, paper: p.paper, profile: p.profile, cutOffset: p.cutOffset, connections: p.connections });

let chunkSeq = 0, connSeq = 0;
const jobDone = new EventEmitter().setMaxListeners(0);   // fires (printerId) when a connection closes

// DLE EOT n real-time status: answer "all OK" (bits 1 and 4 are fixed to 1 per Epson spec).
// Like a real printer it also fires on 10 04 xx inside raster data.
// note: fixed healthy status; UI toggles for paper-out/cover-open come in phase 2.
const STATUS_OK = Buffer.from([0x12]);

function onConnection(p, sock) {
  if (PROFILES[p.profile]?.singleConnection && p.connections > 0) {
    sock.destroy();   // IWARE: one TCP client at a time, the second one is refused
    broadcast('rejected', { printer: p.id });
    return;
  }
  const conn = ++connSeq;
  let pending = [], timer = null, rt = 0, part = 0;
  p.connections++;
  broadcast('printer', publicPrinter(p));

  const flush = closed => {
    clearTimeout(timer);
    if (!pending.length && !(closed && part > 0)) return;
    const data = Buffer.concat(pending);
    pending = [];
    if (!data.length && !closed) return;
    const chunk = { id: ++chunkSeq, conn, part: part++, ts: Date.now(), closed, data: data.toString('base64') };
    p.chunks.push(chunk);
    if (p.chunks.length > MAX_CHUNKS) p.chunks.shift();
    broadcast('chunk', { printer: p.id, chunk });
    if (closed) jobDone.emit('done', p.id);
  };

  sock.on('data', buf => {
    for (const b of buf) {
      if (rt === 2) { sock.write(STATUS_OK); rt = 0; }
      else rt = b === 0x10 ? 1 : rt === 1 && b === 0x04 ? 2 : 0;
    }
    pending.push(buf);
    clearTimeout(timer);
    timer = setTimeout(() => flush(false), IDLE_FLUSH_MS);
  });
  sock.on('error', () => {});   // RST from client: keep whatever arrived, like a real printer
  sock.on('close', () => {
    flush(true);
    p.connections--;
    if (printers.includes(p)) broadcast('printer', publicPrinter(p));
  });
}

const listen = (p, port) => new Promise((resolve, reject) => {
  const server = net.createServer(sock => onConnection(p, sock));
  server.once('error', reject);
  server.listen(port, () => { server.off('error', reject); resolve(server); });
});

// Validate a create/edit body against the current printers; returns error text or null.
function validate(b, self) {
  if (b.label !== undefined && (typeof b.label !== 'string' || !b.label.trim() || b.label.length > 40)) return 'Nama wajib, maks 40 karakter';
  if (b.port !== undefined) {
    if (!Number.isInteger(b.port) || b.port < 1024 || b.port > 65535) return 'Port harus 1024–65535';
    if (b.port === HTTP_PORT) return `Port ${HTTP_PORT} dipakai web UI`;
    if (printers.some(x => x !== self && x.port === b.port)) return `Port ${b.port} sudah dipakai printer lain`;
  }
  if (b.paper !== undefined && ![58, 80].includes(b.paper)) return 'Kertas harus 58 atau 80';
  if (b.profile !== undefined && !(b.profile in PROFILES)) return 'Merk tidak dikenal';
  if (b.cutOffset !== undefined && (!Number.isInteger(b.cutOffset) || b.cutOffset < 0 || b.cutOffset > 400)) return 'Jarak pisau 0–400 dot';
  return null;
}

async function addPrinter(cfg) {
  const p = { ...cfg, label: cfg.label.trim(), chunks: [], connections: 0 };
  p.server = await listen(p, p.port);
  printers.push(p);
  console.log(`printer "${p.label}" ${p.paper}mm ${p.profile} listening on :${p.port}`);
  return p;
}

for (const cfg of seed) {
  await addPrinter({ profile: 'epson', cutOffset: DEFAULT_CUT, ...cfg }).catch(e => console.error(`printer "${cfg.label}" :${cfg.port} gagal: ${e.message}`));
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE', 'access-control-allow-headers': 'content-type' };
const readBody = req => new Promise(r => { let s = ''; req.on('data', d => (s += d)); req.on('end', () => r(s)); });
const readJson = async req => { try { const v = JSON.parse((await readBody(req)) || '{}'); return v && typeof v === 'object' ? v : null; } catch { return null; } };

// ---- Inspection API: what the POS app printed, as text and PNG (same interpreter + glyphs as the GUI)
const findPrinter = key => printers.find(x => x.id === key) || printers.find(x => x.label.toLowerCase() === key.toLowerCase());

// note: reinterprets the whole ring per request (<=300 chunks); cache per printer if it ever shows up in profiles
const interpretPrinter = p => interpret(p.chunks.map(c => ({ ...c, bytes: Buffer.from(c.data, 'base64') })),
  { paper: p.paper, cutOffset: p.cutOffset, profile: p.profile });

const jobView = (p, j) => ({
  id: j.conn, ts: j.ts, done: j.closed,
  text: j.lines.join('\n'), lines: j.lines,
  cut: j.entries.some(e => e.level === 'cut'),
  drawer: j.entries.some(e => e.level === 'drawer'),
  warnings: j.entries.filter(e => e.level === 'warn').map(e => e.text),
  errors: j.entries.filter(e => e.level === 'err').map(e => e.text),
  image: `/api/printers/${encodeURIComponent(p.id)}/jobs/${j.conn}.png`,
});

function png(w, h, rgb) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]), crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// Every paper piece (receipt) the job printed on, stacked with a gap; open piece = still on the roll.
function jobPng(r, conn) {
  const PAPER_RGB = [0xfb, 0xfa, 0xf5], INK = [40, 40, 48], GAP = 16, GAP_RGB = [0x26, 0x28, 0x2c];
  const list = [...r.pieces, r.open].filter(pc => pc.jobs.includes(conn) && pc.rows.some(row => row.some(Boolean)));   // skip blank leftovers after a cut
  const W = r.paperDots, margin = (W - r.printDots) / 2;
  const H = Math.max(1, list.reduce((n, pc) => n + pc.height, 0) + GAP * Math.max(0, list.length - 1));
  const rgb = Buffer.alloc(W * H * 3);
  let y0 = 0;
  for (const [k, pc] of list.entries()) {
    if (k) { for (let i = y0 * W; i < (y0 + GAP) * W; i++) rgb.set(GAP_RGB, i * 3); y0 += GAP; }
    for (let y = 0; y < pc.height; y++) for (let x = 0; x < W; x++) {
      const on = x >= margin && pc.rows[y]?.[x - margin], a = on ? 0.8 + noise(x - margin, y + pc.start) * 0.2 : 0;
      for (let c = 0; c < 3; c++) rgb[((y0 + y) * W + x) * 3 + c] = PAPER_RGB[c] * (1 - a) + INK[c] * a;
    }
    y0 += pc.height;
  }
  return png(W, H, rgb);
}

async function jobsRoute(req, res, url, p, which, asPng) {
  const since = Number(url.searchParams.get('since') || 0);
  if (which === 'wait') {   // long-poll: first finished job after `since`
    const timeout = Math.min(Number(url.searchParams.get('timeout') || 10000), 60000);
    const find = () => interpretPrinter(p).jobs.find(j => j.conn > since && j.closed);
    let j = find();
    if (!j) {
      j = await new Promise(resolve => {
        const t = setTimeout(() => done(null), timeout);
        const on = id => { if (id === p.id) { const f = find(); if (f) done(f); } };
        const done = v => { clearTimeout(t); jobDone.off('done', on); resolve(v); };
        jobDone.on('done', on);
        req.on('close', () => done(null));
      });
    }
    if (!j) { res.writeHead(204); return res.end(); }
    return json(res, 200, jobView(p, j));
  }
  const r = interpretPrinter(p);
  if (!which) return json(res, 200, r.jobs.filter(j => j.conn > since).map(j => jobView(p, j)));
  const j = which === 'latest' ? r.jobs.at(-1) : r.jobs.find(j => j.conn === Number(which));
  if (!j) return json(res, 404, { error: 'job not found' });
  if (!asPng) return json(res, 200, jobView(p, j));
  res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
  res.end(jobPng(r, j.conn));
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);   // POS web app under test calls the API from its own origin
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const m = url.pathname.match(/^\/api\/printers\/([^/]+)(\/chunks)?$/);
  const jm = req.method === 'GET' && url.pathname.match(/^\/api\/printers\/([^/]+)\/jobs(?:\/([\w-]+?))?(\.png)?$/);
  if (jm) {
    const p = findPrinter(decodeURIComponent(jm[1]));
    if (!p) return json(res, 404, { error: 'printer not found' });
    return jobsRoute(req, res, url, p, jm[2], !!jm[3]);
  }

  if (url.pathname === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(': hi\n\n');
    sse.add(res);
    req.on('close', () => sse.delete(res));
    return;
  }
  if (url.pathname === '/api/state') {
    return json(res, 200, { addresses: hostAddresses(), profiles: PROFILES, printers: printers.map(p => ({ ...publicPrinter(p), chunks: p.chunks })) });
  }
  if (url.pathname === '/api/order' && req.method === 'PUT') {   // drag & drop column order
    const body = await readJson(req);
    const ids = Array.isArray(body?.ids) ? body.ids : null;
    if (!ids || ids.length !== printers.length || !printers.every(p => ids.includes(p.id))) return json(res, 400, { error: 'ids harus berisi semua printer' });
    printers.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
    save();
    broadcast('order', { ids });
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/chunks' && req.method === 'DELETE') {   // master clear: all printers
    for (const p of printers) { p.chunks = []; broadcast('clear', { printer: p.id }); }
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/printers' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body) return json(res, 400, { error: 'invalid JSON' });
    const cfg = { label: body.label, port: body.port, paper: body.paper ?? 80, profile: body.profile ?? 'epson', cutOffset: body.cutOffset ?? DEFAULT_CUT };
    const err = cfg.label === undefined || cfg.port === undefined ? 'Nama dan port wajib' : validate(cfg);
    if (err) return json(res, 400, { error: err });
    try {
      const p = await addPrinter({ ...cfg, id: randomUUID().slice(0, 8) });
      save();
      broadcast('printer', publicPrinter(p));
      return json(res, 201, publicPrinter(p));
    } catch (e) { return json(res, 409, { error: `Port ${cfg.port} tidak bisa dibuka: ${e.code || e.message}` }); }
  }
  if (m) {
    const p = findPrinter(decodeURIComponent(m[1]));
    if (!p) return json(res, 404, { error: 'printer not found' });
    if (m[2] && req.method === 'DELETE') {
      p.chunks = [];
      broadcast('clear', { printer: p.id });
      return json(res, 200, { ok: true });
    }
    if (!m[2] && req.method === 'DELETE') {
      p.server.close();
      printers.splice(printers.indexOf(p), 1);
      save();
      broadcast('removed', { printer: p.id });
      return json(res, 200, { ok: true });
    }
    if (!m[2] && req.method === 'PATCH') {
      const body = await readJson(req);
      if (!body) return json(res, 400, { error: 'invalid JSON' });
      const err = validate(body, p);
      if (err) return json(res, 400, { error: err });
      if (body.port !== undefined && body.port !== p.port) {
        try { const server = await listen(p, body.port); p.server.close(); p.server = server; p.port = body.port; }
        catch (e) { return json(res, 409, { error: `Port ${body.port} tidak bisa dibuka: ${e.code || e.message}` }); }
      }
      for (const k of ['paper', 'profile', 'cutOffset']) if (body[k] !== undefined) p[k] = body[k];
      if (body.label !== undefined) p.label = body.label.trim();
      save();
      broadcast('printer', publicPrinter(p));
      return json(res, 200, publicPrinter(p));
    }
  }
  if (url.pathname === '/api.md') {   // API.md with this server's base URL + live printer list, for humans and coding agents
    const base = `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host}`;
    const ips = hostAddresses();
    const live = `## Printer di emulator ini\n\nBase URL: \`${base}\`\n\n| Nama | id | Kertas | Merk | Alamat TCP |\n|---|---|---|---|---|\n`
      + printers.map(p => `| ${p.label} | \`${p.id}\` | ${p.paper}mm | ${p.profile} | ${ips.map(a => `\`${a.ip}:${p.port}\` (${a.kind})`).join(', ')} |`).join('\n') + '\n\n';
    let md = await readFile(join(import.meta.dirname, 'API.md'), 'utf8').catch(() => '# API.md tidak ada di image\n');
    md = md.replace(/^Base URL: .*\n/m, '').replaceAll('http://localhost:8080', base).replace('\n## Mencetak', '\n' + live + '## Mencetak');
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });   // plain text: readable in browser, trivial for agents
    return res.end(md);
  }
  const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  if (!/^[\w.-]+$/.test(file)) return json(res, 404, { error: 'not found' });
  try {
    const body = await readFile(join(import.meta.dirname, 'public', file));
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch { json(res, 404, { error: 'not found' }); }
}).listen(HTTP_PORT, () => console.log(`web UI on http://localhost:${HTTP_PORT}`));
