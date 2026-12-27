// node test.mjs — smallest checks that fail if the interpreter breaks.
import assert from 'node:assert/strict';
import { interpret, FONTS } from './public/escpos.js';

const glyph = (ch, font) => {
  const { w, h } = FONTS[font];
  return { w, h, bits: new Uint8Array(w * h).fill(ch === ' ' ? 0 : 1) };
};
const job = (conn, ...parts) => ({ conn, part: 0, closed: true, ts: 0, bytes: Uint8Array.from(Buffer.concat(parts.map(p => Buffer.from(p, 'latin1')))) });
const run = (chunks, paper = 80) => interpret(chunks, { paper, cutOffset: 96, glyph });
const firstInk = r => r.rows.findIndex(row => row.some(Boolean));
const inkCols = r => { const cols = r.rows.flatMap(row => [...row.keys()].filter(i => row[i])); return [Math.min(...cols), Math.max(...cols)]; };

// text + cut: piece starts with cutOffset blank, text centered
let r = run([job(1, '\x1b@\x1ba\x01AB\n', '\x1dV\x41\x00')]);
assert.equal(r.pieces.length, 1);
assert.equal(firstInk(r.pieces[0]), 96, 'top blank = head-to-cutter distance');
assert.deepEqual(inkCols(r.pieces[0]), [276, 299], 'AB (24 dots) centered in 576');

// GS V 0 without feed: last line stays below the cutter -> lands on the next receipt
r = run([job(1, '\x1b@X\n\x1dV\x00')]);
assert.equal(firstInk(r.pieces[0]), -1, 'nothing reached the cutter yet');
assert.ok(firstInk(r.open) >= 0, 'line carried into the open piece');
assert.ok(r.jobs[0].entries.some(e => e.level === 'warn' && /tanpa konten/.test(e.text)));

// wrap: 49 chars Font A on 80mm (48 cols) -> 2 lines; on 58mm 32 cols
r = run([job(1, '\x1b@' + 'A'.repeat(49) + '\n')]);
assert.equal(r.open.rows.filter(row => row[0]).length, 48, 'two text lines of 24 dots');

// raster GS v 0: 16x2 all black, right aligned
r = run([job(1, '\x1b@\x1ba\x02\x1dv0\x00\x02\x00\x02\x00\xff\xff\xff\xff')], 58);
assert.deepEqual(inkCols(r.open), [368, 383]);

// state inheritance + bytes eaten across a closed connection
r = run([job(1, '\x1bE\x01hi\n'), job(2, 'x\n')]);
assert.ok(r.jobs[1].entries.some(e => /mewarisi/.test(e.text)));
r = run([job(1, '\x1b@\x1dv0\x00\x01\x00\x04\x00\xff'), job(2, '\x1b@abc\n')]);
assert.ok(r.jobs[0].entries.some(e => e.level === 'err' && /termakan/.test(e.text)), 'truncated raster eats next job');

// incomplete command at end of stream
r = run([{ ...job(1, '\x1b@\x1dv0\x00\x01'), closed: false }]);
assert.ok(r.jobs[0].entries.some(e => /Menunggu sisa data/.test(e.text)));

console.log('ok');

// IWARE profile: tall one-shot raster prints blank, QR native prints nothing
const tall = '\x1b@\x1dv0\x00\x01\x00\xc8\x00' + '\xff'.repeat(200);
assert.ok(firstInk(interpret([job(1, tall)], { profile: 'epson', glyph }).open) >= 0);
r = interpret([job(1, tall)], { profile: 'iware', glyph });
assert.equal(firstInk(r.open), -1, 'iware: tall raster blank');
console.log('ok iware');

// Inspection API text: lines per job, tabs as spaces, real atlas glyphs (no stub)
r = interpret([job(1, '\x1b@AB\tC\n\x1dV\x42\x00')], {});
assert.deepEqual(r.jobs[0].lines, ['AB      C']);
assert.ok(r.pieces[0].rows.some(row => row.some(Boolean)), 'atlas glyphs put ink on paper');
console.log('ok text');
