// node sample.mjs [host] [port] [cols] — send a demo receipt to a printer (real or emulated).
import net from 'node:net';

const [host = '127.0.0.1', port = '9100', cols = '48'] = process.argv.slice(2);
const W = Number(cols);
const ESC = '\x1b', GS = '\x1d';
const line = (l, r) => l + ' '.repeat(Math.max(1, W - l.length - r.length)) + r + '\n';

// 128x48 raster logo: ring + bar, GS v 0
const lw = 128, lh = 48, logo = Buffer.alloc((lw / 8) * lh);
for (let y = 0; y < lh; y++) for (let x = 0; x < lw; x++) {
  const d = Math.hypot(x - 24, y - 24);
  if ((d > 14 && d < 22) || (x > 52 && x < 124 && y > 18 && y < 30)) logo[y * (lw / 8) + (x >> 3)] |= 0x80 >> (x & 7);
}
const raster = Buffer.concat([Buffer.from(`${GS}v0\x00`, 'latin1'), Buffer.from([lw / 8, 0, lh, 0]), logo]);

const parts = [
  `${ESC}@${ESC}a\x01`, raster, '\n',
  `${GS}!\x11TOKO CONTOH\n${GS}!\x00`,
  'Jl. Contoh No. 1, Denpasar\n',
  `${ESC}a\x00`, '-'.repeat(W) + '\n',
  line('Kopi Susu x2', '36.000'),
  line('Roti Bakar Coklat', '25.000'),
  line('Air Mineral', '6.000'),
  '-'.repeat(W) + '\n',
  `${ESC}E\x01`, line('TOTAL', '67.000'), `${ESC}E\x00`,
  line('Tunai', '100.000'), line('Kembali', '32.000'),
  `${ESC}a\x01\n${ESC}-\x01Terima kasih${ESC}-\x00\n`,
  `${GS}B\x01 LUNAS ${GS}B\x00\n`,
  `${GS}V\x42\x00`,
];
const data = Buffer.concat(parts.map(p => (Buffer.isBuffer(p) ? p : Buffer.from(p, 'latin1'))));

const sock = net.connect(Number(port), host, () => sock.end(data));
sock.on('close', () => console.log(`sent ${data.length} bytes to ${host}:${port}`));
sock.on('error', e => { console.error(e.message); process.exit(1); });
