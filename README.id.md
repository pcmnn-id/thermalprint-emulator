# Thermal Printer Emulator

[English](README.md) · Bahasa Indonesia

![Struk tercetak di web UI](docs/screenshot.png)

Emulator printer thermal ESC/POS untuk dev POS tanpa buang kertas. Tiap printer virtual
membuka port TCP (raw/9100 style); hasil cetak tampil sebagai kertas di web UI, lengkap
dengan log perintah hasil decode.

- Banyak printer sekaligus (kasir, bar, kitchen, kiosk, …), masing-masing 58mm / 80mm.
- 203 dpi: 80mm = 576 dot (48 kolom Font A), 58mm = 384 dot (32 kolom).
- Meniru perilaku fisik: jarak head→pisau (struk tanpa feed sebelum `GS V 0` terpotong
  di tempat yang salah), state printer terbawa antar job tanpa `ESC @`, teks tanpa `LF`
  tertahan di buffer, perintah raster yang terpotong saat koneksi ditutup ikut memakan
  byte job berikutnya.
- `DLE EOT n` dibalas status normal (`0x12`).

## Jalankan

Coba cepat (Docker di Mac, Windows, atau Linux):

```bash
docker build -t thermalprint-emulator .
docker run --rm -p 8080:8080 -p 9100-9103:9100-9103 -e ADVERTISE_HOST=localhost thermalprint-emulator
```

Buka http://localhost:8080 dan arahkan app POS ke `localhost:9100`. Printer yang ditambah
lewat UI butuh port-nya ikut dibuka dengan `-p`.

Server Linux permanen, dengan host networking dan Tailscale:

```bash
docker compose up -d --build            # emulator + Tailscale
docker compose up -d --build emulator   # tanpa Tailscale
```

Konfigurasi lewat env (`.env`):

| Var | Default | Arti |
|---|---|---|
| `PRINTERS` | `kasir:9100:80,bar:9101:58,kitchen:9102:80,kiosk:9103:58` | `nama:port:kertas[:jarakPisauDot]` |
| `HTTP_PORT` | `8080` | port GUI dan API (kalau diubah, sesuaikan `serve.json`) |
| `TS_AUTHKEY` | kosong | auth key Tailscale; kosong = URL login muncul di `docker compose logs tailscale` |
| `TS_HOSTNAME` | `thermalprint-emulator` | nama mesin di tailnet |

- GUI: `https://<TS_HOSTNAME>.<tailnet>.ts.net` (tailscale serve, perlu HTTPS aktif di tailnet).
- Printer: `<ip-tailscale>:9100`, `:9101`, …

Port printer terbuka di LAN dan Tailscale (network_mode host). Kalau jalan tanpa
Docker: `PORT=8090 node server.js` (Node ≥ 22.7, tanpa dependensi).

## Keamanan

Tidak ada login, CORS terbuka, dan isi struk bisa dibaca siapa pun yang bisa mengakses port-nya.
Ini alat dev: jalankan di jaringan tepercaya, jangan buka ke internet.

## Uji

```bash
node test.mjs                       # cek interpreter
node sample.mjs <host> 9100 48      # kirim struk contoh (48 kolom untuk 80mm, 32 untuk 58mm)
```

## API

Dokumentasi lengkap di [API.md](API.md), atau versi live di emulator: tombol **API** di
kanan atas GUI (`/api.md`). Base URL dan daftar printer di versi live sudah terisi sesuai
server, jadi URL-nya bisa langsung diberikan ke coding agent.

## Printer Bluetooth (Mac)

`bluetooth/` berisi app menu bar Swift kecil yang membuat Mac terlihat sebagai printer
Bluetooth, lalu meneruskan semua byte ke port TCP emulator (balasan status ikut dikirim
balik ke HP).

```bash
bluetooth/build.sh && open bluetooth/BTPrinter.app
```

Ikon printer di menu bar: centang BLE / Classic (bisa dua-duanya), ubah tujuan
(`host:port`, default `127.0.0.1:9100`) dan nama, plus log job terakhir. Pengaturan disimpan.

- **BLE**: iklan dengan nama `BT-Printer` dan service umum printer murah (`18F0`,
  `E7810A71-…`, `49535343-…` ISSC, `FF00`). Bisa dari iPhone maupun Android, tanpa pairing.
- **SPP / Bluetooth Classic** (UUID `00001101-…`, app POS Android pada umumnya): pairing HP
  ke Mac dulu (buka System Settings › Bluetooth supaya Mac terlihat), lalu pilih nama Mac di
  app. Sebagian app hanya menampilkan perangkat berkelas "printer"; Mac tercatat sebagai
  komputer, jadi di app seperti itu Mac tidak muncul.
- Satu job = satu koneksi Bluetooth; BLE tidak punya tanda selesai, jadi job ditutup setelah
  2 detik tanpa data.
- Pertama kali dibuka, macOS minta izin Bluetooth.

## Fase berikut

QR (`GS ( k`) dan barcode (`GS k`) dirender, `ESC *` kalibrasi, codepage lain, toggle
status kertas habis / cover terbuka, replay file `.bin`.

## Lisensi

[MIT](LICENSE). Bitmap huruf di `public/font.js` dibuat dari DejaVu Sans Mono dengan
`tools/make-font.mjs`; lisensinya di [licenses/DejaVu.txt](licenses/DejaVu.txt).

Proyek ini tidak berafiliasi dengan Epson atau IWARE. Nama merek hanya dipakai untuk
menjelaskan perilaku printer yang ditiru.

## Kredit

Dibuat bersama [Claude](https://claude.com/claude-code) Opus. Silakan di-fork atau ambil idenya saja.
