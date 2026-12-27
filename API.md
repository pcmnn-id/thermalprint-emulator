# Thermal Printer Emulator — API

Dokumen ini untuk developer dan coding agent yang menghubungkan app POS ke emulator.
Versi live (base URL dan daftar printer terisi otomatis): buka `/api.md` di emulator.

Base URL: `http://localhost:8080` (ganti dengan alamat emulator kamu).
Semua JSON, CORS terbuka (bisa dipanggil langsung dari web app di origin lain).

## Mencetak

App POS mencetak seperti ke printer asli: buka TCP ke `<ip>:<port printer>`, kirim byte
ESC/POS, tutup koneksi. **Satu koneksi TCP = satu job.** Port tiap printer ada di GUI
(tombol Salin) atau `GET /api/state`.

### Lewat Bluetooth

Untuk app yang mencetak lewat Bluetooth (Web Bluetooth, app Android/iOS), sebuah Mac
menjalankan bridge `bluetooth/BTPrinter.app` yang tampil sebagai printer Bluetooth dan
meneruskan semua byte ke satu printer emulator. Contoh di bawah memakai printer bernama
**Bluetooth Emulator**; cek nama sebenarnya di daftar printer.

- **BLE**: cari perangkat dengan service salah satu dari `000018f0-…` (write `2af1`),
  `0000ff00-…` (write `ff02`), `49535343-fe7d-…` (ISSC), `e7810a71-73ae-…`. Tulis byte ESC/POS
  ke characteristic yang writable; boleh dipecah per ≤ 512 byte.
- **Classic / SPP**: pairing HP ke Mac, lalu connect RFCOMM UUID `00001101-0000-1000-8000-00805f9b34fb`.
- Batas job: SPP = saat koneksi ditutup; BLE = **2 detik tanpa data**. Jadi saat menunggu
  hasil via `jobs/wait`, beri timeout lebih dari 2 detik.
- Hasil cetak dibaca dengan endpoint yang sama di bawah, pakai nama printer `Bluetooth Emulator`.

## Membaca hasil cetak

`:printer` = id atau nama printer (tidak peka huruf besar), misal `kitchen`.

| Method | Endpoint | Hasil |
|---|---|---|
| GET | `/api/printers/:printer/jobs?since=<id>` | array job dengan `id > since` (default semua) |
| GET | `/api/printers/:printer/jobs/wait?since=<id>&timeout=<ms>` | job selesai pertama dengan `id > since`; tunggu sampai ada (default 10000, maks 60000); `204` kalau timeout |
| GET | `/api/printers/:printer/jobs/:id` | satu job; `:id` boleh `latest` |
| GET | `/api/printers/:printer/jobs/:id.png` | gambar struk PNG 203 dpi (sama dengan GUI); `latest.png` boleh |
| DELETE | `/api/printers/:printer/chunks` | kosongkan kertas printer ini |
| DELETE | `/api/chunks` | kosongkan kertas semua printer |

Objek job:

```json
{
  "id": 12,
  "ts": 1794896794691,
  "done": true,
  "text": "TOKO CONTOH\nKopi Susu x2          36.000\nTOTAL                 67.000",
  "lines": ["TOKO CONTOH", "Kopi Susu x2          36.000", "TOTAL                 67.000"],
  "cut": true,
  "drawer": false,
  "warnings": [],
  "errors": [],
  "image": "/api/printers/kitchen/jobs/12.png"
}
```

- `id` naik terus per emulator (bukan per printer), reset saat container restart.
- `done` = koneksi sudah ditutup app. `wait` hanya mengembalikan job yang `done`.
- `lines` = teks per baris seperti tercetak (tab jadi spasi). Gambar raster tidak masuk `text`, cek lewat PNG.
- `cut` / `drawer` = ada perintah potong / buka laci di job ini.
- `warnings` / `errors` = masalah format yang di printer asli bikin struk aneh (cut tanpa feed,
  job tanpa `ESC @`, teks tanpa `LF`, perintah terpotong). Bagus di-assert kosong.
- `image` relatif ke base URL.
- Data struk hanya di memori (300 chunk terakhir per printer), hilang kalau container restart.

## Kelola printer

| Method | Endpoint | Body / hasil |
|---|---|---|
| GET | `/api/state` | `{addresses, profiles, printers: [{id, label, port, paper, profile, cutOffset, connections, chunks}]}` |
| POST | `/api/printers` | `{label, port, paper?: 58\|80, profile?: "epson"\|"iware", cutOffset?}` → `201` printer |
| PATCH | `/api/printers/:printer` | field mana saja dari body POST |
| DELETE | `/api/printers/:printer` | hapus printer |
| PUT | `/api/order` | `{ids: [...]}` urutan kolom GUI, harus berisi semua id |
| GET | `/events` | SSE: `chunk`, `printer`, `removed`, `rejected`, `clear`, `order` |

Error selalu `{"error": "pesan"}` dengan status 400 / 404 / 409.

## Client siap pakai (JS, tanpa dependensi)

Salin ke app/test kamu. Jalan di Node ≥ 18 dan browser.

```js
// thermal-emulator.js
export function thermalEmulator(baseUrl, printer) {
  const api = `${baseUrl}/api/printers/${encodeURIComponent(printer)}`;
  const req = async (path, init) => {
    const r = await fetch(api + path, init);
    if (r.status === 204) return null;
    if (!r.ok) throw new Error(`emulator ${r.status}: ${(await r.json().catch(() => ({}))).error ?? ''}`);
    return r.json();
  };
  return {
    /** buang semua kertas printer ini */
    clear: () => req('/chunks', { method: 'DELETE' }),
    /** id job terakhir (0 kalau kosong); panggil SEBELUM aksi yang mencetak */
    mark: async () => (await req('/jobs')).at(-1)?.id ?? 0,
    /** semua job setelah `since` */
    jobs: (since = 0) => req(`/jobs?since=${since}`),
    /** tunggu job selesai berikutnya setelah `since`; error kalau timeout */
    async next(since, timeout = 10000) {
      const job = await req(`/jobs/wait?since=${since}&timeout=${timeout}`);
      if (!job) throw new Error(`printer "${printer}" tidak menerima job dalam ${timeout} ms`);
      return job;
    },
    /** URL gambar struk, untuk <img src> */
    imageUrl: job => baseUrl + job.image,
  };
}
```

Pakai di test:

```js
import { thermalEmulator } from './thermal-emulator.js';

const kitchen = thermalEmulator('http://localhost:8080', 'kitchen');

const since = await kitchen.mark();          // sebelum mencetak, supaya job lama tidak ikut
await pos.checkout(order);                   // app mencetak ke localhost:9102
const job = await kitchen.next(since);

assert.match(job.text, /2x Nasi Goreng/);
assert.ok(job.cut, 'struk dipotong');
assert.deepEqual(job.warnings, []);
console.log('lihat struk:', kitchen.imageUrl(job));
```

Atau via curl:

```bash
curl http://localhost:8080/api/printers/kitchen/jobs/latest
curl -o struk.png http://localhost:8080/api/printers/kitchen/jobs/latest.png
curl "http://localhost:8080/api/printers/kitchen/jobs/wait?since=12&timeout=30000"
```
