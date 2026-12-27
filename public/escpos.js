// ESC/POS interpreter: raw byte stream -> 1-bit paper roll (pieces between cuts) + decoded command log.
// Pure JS, no DOM: glyphs come from the shared atlas (font.js); tests may inject a stub.
import { ATLAS } from './font.js';

const CP437_HI = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';
const WIN1252 = typeof TextDecoder !== 'undefined' ? new TextDecoder('windows-1252') : null;

// 8 dots/mm (203 dpi). printable width per Epson TM-T20 class: 80mm -> 72mm/576 dots, 58mm -> 48mm/384 dots.
export const PAPER = {
  80: { paperDots: 640, printDots: 576 },
  58: { paperDots: 464, printDots: 384 },
};
// Printer models. Quirks come from field notes on a real IWARE 80mm unit (docs: printer-thermal-iware.md).
export const PROFILES = {
  epson: { label: 'Epson TM-T20 (patuh spek)' },
  iware: {
    label: 'IWARE 80 (quirk lapangan)',
    singleConnection: true,   // 2nd concurrent TCP client is refused (handled in server.js)
    qrNative: false,          // GS ( k accepted but prints nothing
    maxRasterRows: 128,       // note: one-shot GS v 0 taller than this comes out blank; real limit unmeasured, bands of 24 are known good
  },
};
export const FONTS = [{ w: 12, h: 24 }, { w: 9, h: 17 }];   // Font A, Font B
const DEFAULT_LINE_SPACING = 30;  // note: 3.75mm = Epson TM-T20 default; tune if a model differs
const ALIGN = ['kiri', 'tengah', 'kanan'];

const defaults = () => ({
  font: 0, bold: false, ul: 0, dw: 1, dh: 1, rev: false, align: 0,
  ls: DEFAULT_LINE_SPACING, cs: 0, lm: 0, aw: null, cp: 0, tabs: null,
});

function describeState(st) {
  const d = defaults(), out = [];
  if (st.font !== d.font) out.push('font B');
  if (st.bold) out.push('bold');
  if (st.ul) out.push(`underline ${st.ul}`);
  if (st.dw !== 1 || st.dh !== 1) out.push(`ukuran ${st.dw}x${st.dh}`);
  if (st.rev) out.push('reverse');
  if (st.align) out.push(`rata ${ALIGN[st.align]}`);
  if (st.ls !== d.ls) out.push(`line spacing ${st.ls}`);
  if (st.lm || st.aw !== null) out.push('margin/area');
  if (st.cs) out.push(`char spacing ${st.cs}`);
  return out;
}

const hex = (b, s, e) => Array.from(b.subarray(s, Math.min(e, s + 40)), x => x.toString(16).padStart(2, '0')).join(' ') + (e - s > 40 ? ' …' : '');

/**
 * chunks: [{ conn, part, closed, ts, bytes: Uint8Array }] in arrival order (one printer).
 * opts: { paper: 58|80, cutOffset: dots, glyph(ch, font) -> { w, h, bits: Uint8Array } }
 */
const atlasBits = [ATLAS.f0, ATLAS.f1].map(s => Uint8Array.from(atob(s), c => c.charCodeAt(0)));
const gcache = new Map();
// deterministic per-dot ink density: thermal print is never uniformly black
export const noise = (x, y) => { let n = x * 374761393 + y * 668265263; n = (n ^ (n >>> 13)) * 1274126177; return ((n ^ (n >>> 16)) >>> 0) / 4294967295; };

export function atlasGlyph(ch, font) {
  const key = font + ch;
  let g = gcache.get(key);
  if (g) return g;
  const { w, h } = FONTS[font], n = w * h;
  let k = ATLAS.chars.indexOf(ch);
  if (k < 0) k = ATLAS.chars.indexOf('?');   // note: unknown char prints '?', real printers print codepage garbage
  const bits = new Uint8Array(n), src = atlasBits[font];
  for (let i = 0, b = k * n; i < n; i++, b++) bits[i] = (src[b >> 3] >> (7 - (b & 7))) & 1;
  gcache.set(key, (g = { w, h, bits }));
  return g;
}

export function interpret(chunks, { paper = 80, cutOffset = 96, profile = 'epson', glyph = atlasGlyph }) {
  const prof = PROFILES[profile] ?? PROFILES.epson;
  const { paperDots, printDots: W } = PAPER[paper];
  const total = chunks.reduce((n, c) => n + c.bytes.length, 0);
  const b = new Uint8Array(total);
  const segs = [];   // byte ranges per chunk
  let o = 0;
  for (const c of chunks) { b.set(c.bytes, o); segs.push({ start: o, end: o + c.bytes.length, c }); o += c.bytes.length; }

  // jobs = TCP connections
  const jobs = new Map();
  for (const s of segs) {
    let j = jobs.get(s.c.conn);
    if (!j) jobs.set(s.c.conn, j = { conn: s.c.conn, ts: s.c.ts, start: s.start, end: s.end, closed: false, entries: [], lines: [] });
    j.end = s.end;
    j.closed ||= s.c.closed;
  }
  const jobList = [...jobs.values()];
  const jobAt = off => jobList.find(j => off >= j.start && off < j.end) || jobList[jobList.length - 1];

  // paper roll: rows of printable width; head starts cutOffset below the last cut (top blank of every receipt)
  const rows = [];
  let h = cutOffset, lastCut = 0;
  const pieces = [];
  let pieceJobs = new Set();
  const row = y => { while (rows.length <= y) rows.push(new Uint8Array(W)); return rows[y]; };
  const dot = (x, y) => { if (x >= 0 && x < W && y >= 0) row(y)[x] = 1; };

  let st = defaults(), items = [], x = 0, curJob = null, lineText = '';
  const log = (level, text, s, e) => curJob && curJob.entries.push({ level, text, off: s, hex: e > s ? hex(b, s, e) : '' });
  const area = () => Math.max(0, Math.min(st.aw ?? W, W - st.lm));

  function blit(left, top, w, hgt, get) {
    for (let yy = 0; yy < hgt; yy++) for (let xx = 0; xx < w; xx++) if (get(xx, yy)) dot(left + xx, top + yy);
    if (curJob) pieceJobs.add(curJob.conn);
  }
  const alignOffset = w => (st.align === 1 ? Math.floor((area() - w) / 2) : st.align === 2 ? area() - w : 0);

  function printLine(feed, exact = false) {
    if (!items.length) { h += feed ?? st.ls; return; }
    curJob?.lines.push(lineText.trimEnd() || '[gambar]');
    lineText = '';
    const maxH = Math.max(...items.map(i => i.h));
    const left = st.lm + Math.max(0, alignOffset(x));
    for (const it of items) blit(left + it.x, h + maxH - it.h, it.w, it.h, it.get);   // baseline-aligned like Epson
    h += exact ? feed : Math.max(feed ?? st.ls, maxH);
    items = []; x = 0;
  }

  function addGlyph(ch) {
    const f = FONTS[st.font], g = glyph(ch, st.font);
    const { dw, dh, bold, ul, rev, cs } = st;
    const w = (f.w + cs) * dw, hgt = f.h * dh;
    if (x + w > area()) printLine();   // auto wrap when the line buffer is full
    const get = (xx, yy) => {
      const sx = Math.floor(xx / dw), sy = Math.floor(yy / dh);
      let on = sx < g.w && sy < g.h && (g.bits[sy * g.w + sx] || (bold && sx > 0 && g.bits[sy * g.w + sx - 1]));
      if (ul && yy >= hgt - ul) on = 1;
      return rev ? !on : on;
    };
    items.push({ x, w, h: hgt, get });
    x += w;
    lineText += ch;
  }

  function cut(kind, s) {
    if (items.length) printLine();
    const at = Math.max(lastCut, h - cutOffset);
    pieces.push({ start: lastCut, end: at, cut: kind, jobs: [...pieceJobs] });
    lastCut = at;
    pieceJobs = new Set(h > at && curJob ? [curJob.conn] : []);
    const ink = (a, z) => rows.slice(a, z).some(r => r.some(Boolean));
    if (ink(at, h)) {
      log('warn', `${h - at} dot cetakan masih di bawah pisau saat potong — terbawa ke struk berikutnya${ink(pieces.at(-1).start, at) ? '' : ' (struk ini kosong / tanpa konten)'}. Feed dulu sebelum cut atau pakai GS V 66 n`, s, s);
    }
  }

  const decode = c => c < 0x80 ? String.fromCharCode(c)
    : st.cp === 16 && WIN1252 ? WIN1252.decode(new Uint8Array([c])) : CP437_HI[c - 0x80];

  let i = 0, inheritCheck = null, waiting = 0;
  while (i < b.length) {
    const j = jobAt(i);
    if (j !== curJob) {
      if (curJob && curJob.closed && items.length) log('warn', `${items.length} karakter/gambar tertahan di buffer (tidak ada LF di akhir job) — akan ikut tercetak di job berikutnya`, i, i);
      curJob = j;
      const inh = describeState(st);
      inheritCheck = inh.length || items.length ? inh : null;
    }
    const s = i, c = b[i];
    const need = n => { if (s + n > b.length) { waiting = b.length - s; return false; } return true; };
    let label = null, level = 'cmd';

    if (c >= 0x20 && c !== 0x7f) {   // printable run
      let e = i;
      let txt = '';
      while (e < b.length && b[e] >= 0x20 && b[e] !== 0x7f && jobAt(e) === curJob) { const ch = decode(b[e]); txt += ch; addGlyph(ch); e++; }
      i = e;
      label = `TEXT "${txt}"`; level = 'text';
    } else if (c === 0x0a) { printLine(); i++; label = 'LF'; }
    else if (c === 0x0d) { i++; label = 'CR (diabaikan)'; }
    else if (c === 0x09) {
      const cw = (FONTS[st.font].w + st.cs) * st.dw;
      const stops = (st.tabs ?? Array.from({ length: 32 }, (_, k) => (k + 1) * 8)).map(t => t * cw);
      const nx = stops.find(t => t > x);
      if (nx !== undefined && nx <= area()) { lineText += ' '.repeat(Math.round((nx - x) / cw)); x = nx; }
      i++; label = 'HT';
    } else if (c === 0x0c) { printLine(); i++; label = 'FF'; }
    else if (c === 0x10) {   // DLE real-time
      const n = b[i + 1];
      if (!need(2)) break;
      if (n === 0x04 || n === 0x05) { if (!need(3)) break; label = n === 4 ? `DLE EOT ${b[i + 2]} (status, dibalas server)` : `DLE ENQ ${b[i + 2]}`; i += 3; }
      else if (n === 0x14) { if (!need(5)) break; label = `DLE DC4 ${b[i + 2]} (real-time)`; i += 5; }
      else { label = `DLE 0x${n.toString(16)} ?`; level = 'err'; i += 2; }
    } else if (c === 0x1b) {
      if (!need(2)) break;
      const k = String.fromCharCode(b[i + 1]);
      const a = b[i + 2], a2 = b[i + 3];
      const fixed = { '!': 1, ' ': 1, '$': 2, '%': 1, '-': 1, '2': 0, '3': 1, '=': 1, '?': 1, '@': 0, 'E': 1, 'G': 1, 'J': 1, 'L': 0, 'M': 1, 'R': 1, 'S': 0, 'T': 1, 'U': 1, 'V': 1, 'W': 8, '\\': 2, 'a': 1, 'c': 2, 'd': 1, 'e': 1, 'i': 0, 'm': 0, 'p': 3, 'r': 1, 't': 1, 'u': 1, 'v': 0, '{': 1, 'B': 2 };
      if (k === '*') {
        if (!need(5)) break;
        const m = a, cols = b[i + 3] + b[i + 4] * 256, bpc = m >= 32 ? 3 : 1;
        if (!need(5 + cols * bpc)) break;
        // horizontal/vertical dot scale at 203 dpi (TM-T20 class)
        const [sx, sy] = { 0: [2, 3], 1: [1, 3], 32: [2, 1], 33: [1, 1] }[m] ?? [1, 1];
        const data = b.subarray(i + 5, i + 5 + cols * bpc), w = cols * sx, hgt = bpc * 8 * sy;
        if (x + w > area()) printLine();
        items.push({ x, w, h: hgt, get: (xx, yy) => { const col = Math.floor(xx / sx), py = Math.floor(yy / sy); return (data[col * bpc + (py >> 3)] >> (7 - (py & 7))) & 1; } });
        x += w;
        label = `ESC * m=${m} ${cols} kolom (bit image ${w}x${hgt})`;
        i += 5 + cols * bpc;
      } else if (k === 'D') {
        let e = i + 2; const tabs = [];
        while (e < b.length && b[e] !== 0) tabs.push(b[e++]);
        if (e >= b.length) { waiting = b.length - s; break; }
        st.tabs = tabs; i = e + 1; label = `ESC D tab [${tabs.join(',')}]`;
      } else if (k === '&') {
        if (!need(5)) break;
        const y = b[i + 2], c1 = b[i + 3], c2 = b[i + 4];
        let e = i + 5;
        for (let ch = c1; ch <= c2; ch++) { if (e >= b.length) break; e += 1 + y * b[e]; }
        if (e > b.length) { waiting = b.length - s; break; }
        i = e; label = 'ESC & karakter custom (diabaikan)'; level = 'warn';
      } else if (k === '(') {
        if (!need(5)) break;
        const len = b[i + 3] + b[i + 4] * 256;
        if (!need(5 + len)) break;
        i += 5 + len; label = `ESC ( ${String.fromCharCode(a)} (diabaikan)`;
      } else if (k in fixed) {
        if (!need(2 + fixed[k])) break;
        i += 2 + fixed[k];
        switch (k) {
          case '@':
            if (items.length) log('warn', `ESC @ membuang ${items.length} item yang belum dicetak (belum LF)`, s, s);
            st = defaults(); items = []; x = 0; lineText = ''; label = 'ESC @ reset'; break;
          case '!':
            st.font = a & 1; st.bold = !!(a & 8); st.dh = a & 16 ? 2 : 1; st.dw = a & 32 ? 2 : 1; st.ul = a & 128 ? 1 : 0;
            label = `ESC ! 0x${a.toString(16)} (mode cetak)`; break;
          case ' ': st.cs = a; label = `ESC SP ${a} (spasi karakter)`; break;
          case '$': x = Math.min(a + a2 * 256, area()); label = `ESC $ posisi ${a + a2 * 256}`; break;
          case '\\': x = Math.max(0, Math.min(x + ((a + a2 * 256) << 16 >> 16), area())); label = 'ESC \\ posisi relatif'; break;
          case '-': st.ul = a % 48; label = `ESC - underline ${a % 48}`; break;
          case '2': st.ls = DEFAULT_LINE_SPACING; label = 'ESC 2 line spacing default'; break;
          case '3': st.ls = a; label = `ESC 3 line spacing ${a}`; break;
          case 'E': case 'G': st.bold = !!(a & 1); label = `ESC ${k} bold ${a & 1 ? 'on' : 'off'}`; break;
          case 'J': printLine(a, true); label = `ESC J feed ${a} dot`; break;
          case 'd': printLine(a * st.ls); label = `ESC d feed ${a} baris`; break;
          case 'M': st.font = a % 48 === 1 ? 1 : 0; label = `ESC M font ${st.font ? 'B' : 'A'}`; break;
          case 'a': st.align = Math.min(2, a % 48); label = `ESC a rata ${ALIGN[st.align]}`; break;
          case 't': st.cp = a; label = `ESC t codepage ${a}${a === 0 ? ' (PC437)' : a === 16 ? ' (WPC1252)' : ' (belum didukung, pakai PC437)'}`; level = a === 0 || a === 16 ? 'cmd' : 'warn'; break;
          case 'p': label = `ESC p laci kasir pin ${a % 48 ? 5 : 2}`; level = 'drawer'; break;
          case 'i': cut('full', s); label = 'ESC i potong penuh'; level = 'cut'; break;
          case 'm': cut('partial', s); label = 'ESC m potong sebagian'; level = 'cut'; break;
          case '{': label = `ESC { upside-down ${a & 1} (belum didukung)`; level = 'warn'; break;
          default: label = `ESC ${k} (diabaikan)`;
        }
      } else { label = `ESC 0x${b[i + 1].toString(16)} tidak dikenal`; level = 'err'; i += 2; }
    } else if (c === 0x1d) {
      if (!need(2)) break;
      const k = String.fromCharCode(b[i + 1]);
      const a = b[i + 2];
      const fixed = { '!': 1, '$': 2, '/': 1, ':': 0, 'B': 1, 'H': 1, 'I': 1, 'L': 2, 'P': 2, 'T': 1, 'W': 2, '\\': 2, '^': 3, 'a': 1, 'b': 1, 'f': 1, 'h': 1, 'r': 1, 'w': 1, 'g': 0 };
      if (k === 'v') {
        if (!need(8)) break;
        const m = b[i + 3], xb = b[i + 4] + b[i + 5] * 256, yr = b[i + 6] + b[i + 7] * 256;
        if (!need(8 + xb * yr)) break;
        if (items.length) { log('warn', 'GS v 0 saat buffer berisi teks — buffer dicetak dulu', s, s); printLine(); }
        const data = b.subarray(i + 8, i + 8 + xb * yr), sx = m & 1 ? 2 : 1, sy = m & 2 ? 2 : 1;
        const w = xb * 8 * sx, hgt = yr * sy;
        if (w > area()) log('warn', `Raster ${w} dot lebih lebar dari area cetak ${area()} — terpotong`, s, s);
        if (prof.maxRasterRows && yr > prof.maxRasterRows) {
          log('err', `${prof.label}: raster ${yr} baris sekali kirim keluar kosong — potong jadi pita ~24 baris`, s, s);
          label = `GS v 0 raster ${xb * 8}x${yr} (KOSONG di printer ini)`; level = 'err';
        } else blit(st.lm + Math.max(0, alignOffset(w)), h, w, hgt, (xx, yy) => { const px = Math.floor(xx / sx), py = Math.floor(yy / sy); return (data[py * xb + (px >> 3)] >> (7 - (px & 7))) & 1; });
        h += hgt;
        label ??= `GS v 0 raster ${xb * 8}x${yr}${m & 3 ? ` (mode ${m})` : ''}`;
        i += 8 + xb * yr;
      } else if (k === 'V') {
        if (!need(3)) break;
        const m = a, withFeed = m >= 65;
        if (withFeed && !need(4)) break;
        const kind = m % 2 === 1 || m === 49 ? 'partial' : 'full';
        if (withFeed) { if (items.length) printLine(); h += cutOffset + b[i + 3]; }
        cut(kind, s);
        label = `GS V ${m}${withFeed ? ` feed ${b[i + 3]}` : ''} potong ${kind === 'full' ? 'penuh' : 'sebagian'}`; level = 'cut';
        i += withFeed ? 4 : 3;
      } else if (k === 'k') {
        if (!need(4)) break;
        const m = a; let e, data;
        if (m <= 6) { e = i + 3; while (e < b.length && b[e] !== 0) e++; if (e >= b.length) { waiting = b.length - s; break; } data = b.subarray(i + 3, e); e++; }
        else { const n = b[i + 3]; if (!need(4 + n)) break; data = b.subarray(i + 4, i + 4 + n); e = i + 4 + n; }
        label = `GS k barcode tipe ${m} "${String.fromCharCode(...data)}" (render fase 2)`; level = 'warn';
        i = e;
      } else if (k === '(') {
        if (!need(5)) break;
        const fn = String.fromCharCode(a), len = b[i + 3] + b[i + 4] * 256;
        if (!need(5 + len)) break;
        const p = b.subarray(i + 5, i + 5 + len);
        if (fn === 'k' && p[0] === 0x31 && p[1] === 0x50) { label = `GS ( k QR simpan data "${String.fromCharCode(...p.subarray(3))}" (render fase 2)`; level = 'warn'; }
        else if (fn === 'k' && p[0] === 0x31 && p[1] === 0x51) {
          if (prof.qrNative === false) { label = `GS ( k QR cetak — ${prof.label}: diterima tanpa error tapi kertas KOSONG. Kirim QR sebagai gambar per pita`; level = 'err'; }
          else { label = 'GS ( k QR cetak (render fase 2)'; level = 'warn'; }
        }
        else label = `GS ( ${fn} fn ${p[1] ?? ''} (diabaikan)`;
        i += 5 + len;
      } else if (k === '8' && b[i + 2] === 0x4c) {
        if (!need(7)) break;
        const len = b[i + 3] + b[i + 4] * 256 + b[i + 5] * 65536 + b[i + 6] * 16777216;
        if (!need(7 + len)) break;
        i += 7 + len; label = 'GS 8 L grafik (belum didukung)'; level = 'warn';
      } else if (k === '*') {
        if (!need(4)) break;
        const len = b[i + 2] * b[i + 3] * 8;
        if (!need(4 + len)) break;
        i += 4 + len; label = 'GS * gambar download (belum didukung)'; level = 'warn';
      } else if (k in fixed) {
        if (!need(2 + fixed[k])) break;
        const a2 = b[i + 3];
        i += 2 + fixed[k];
        switch (k) {
          case '!': st.dw = ((a >> 4) & 7) + 1; st.dh = (a & 7) + 1; label = `GS ! ukuran ${st.dw}x${st.dh}`; break;
          case 'B': st.rev = !!(a & 1); label = `GS B reverse ${a & 1 ? 'on' : 'off'}`; break;
          case 'L': st.lm = a + a2 * 256; label = `GS L margin kiri ${st.lm}`; break;
          case 'W': st.aw = a + a2 * 256; label = `GS W lebar area ${st.aw}`; break;
          case '$': x = Math.min(a + a2 * 256, area()); label = `GS $ posisi ${a + a2 * 256}`; break;
          case 'I': case 'r': label = `GS ${k} ${a} (minta info, tidak dibalas)`; level = 'warn'; break;
          default: label = `GS ${k} (diabaikan)`;
        }
      } else { label = `GS 0x${b[i + 1].toString(16)} tidak dikenal`; level = 'err'; i += 2; }
    } else if (c === 0x1c) {
      if (!need(2)) break;
      const k = String.fromCharCode(b[i + 1]);
      const fixed = { '!': 1, '&': 0, '-': 1, '.': 0, 'C': 1, 'S': 2, 'W': 1, 'p': 2 };
      if (k === '(') { if (!need(5)) break; const len = b[i + 3] + b[i + 4] * 256; if (!need(5 + len)) break; i += 5 + len; label = 'FS ( (diabaikan)'; }
      else if (k in fixed) { if (!need(2 + fixed[k])) break; i += 2 + fixed[k]; label = `FS ${k} (diabaikan)`; }
      else { label = `FS 0x${b[i + 1].toString(16)} tidak dikenal`; level = 'err'; i += 2; }
    } else { i++; label = `byte kontrol 0x${c.toString(16).padStart(2, '0')} diabaikan`; level = 'err'; }

    if (inheritCheck && label !== 'ESC @ reset') {
      log('warn', `Job mulai tanpa ESC @ — mewarisi state job sebelumnya: ${inheritCheck.join(', ') || 'isi buffer'}`, s, s);
    }
    inheritCheck = null;
    log(level, label, s, i);
    const sj = jobAt(s);
    if (i > sj.end && sj.closed) log('err', `Perintah dari job #${sj.conn} belum lengkap saat koneksi ditutup — ${i - sj.end} byte job ini ikut termakan`, s, i);
  }

  if (waiting) jobList.at(-1)?.entries.push({ level: 'err', text: `Menunggu sisa data perintah (${waiting} byte tertahan, perintah belum lengkap)`, off: b.length - waiting, hex: hex(b, b.length - waiting, b.length) });
  if (items.length && jobList.at(-1)?.closed) jobList.at(-1).entries.push({ level: 'warn', text: `${items.length} item tertahan di buffer printer (belum LF) — tidak tercetak`, off: b.length, hex: '' });

  const open = { start: lastCut, end: Math.max(h, lastCut), cut: null, jobs: [...pieceJobs], printedEnd: h };
  if (h > 0) row(h - 1);
  const toBitmap = pc => ({ ...pc, height: pc.end - pc.start, rows: rows.slice(pc.start, pc.end) });
  return { pieces: pieces.map(toBitmap), open: toBitmap(open), jobs: jobList, paperDots, printDots: W, cutOffset };
}
