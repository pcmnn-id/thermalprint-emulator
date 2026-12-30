# Thermal Printer Emulator

English · [Bahasa Indonesia](README.id.md)

An ESC/POS thermal printer emulator for developing point-of-sale apps without wasting paper.
Each virtual printer listens on a TCP port (raw, port 9100 style). Receipts show up as paper
in a web UI, next to a log of the decoded commands.

![Receipts printed in the web UI](docs/screenshot.png)

- Several printers at once (cashier, bar, kitchen, kiosk, …), each 58mm or 80mm.
- 203 dpi: 80mm = 576 dots (48 columns in Font A), 58mm = 384 dots (32 columns).
- Behaves like the hardware: the gap between print head and cutter (a receipt cut with
  `GS V 0` and no feed is cut in the wrong place), printer state that carries over between
  jobs without `ESC @`, text without `LF` stuck in the buffer, and a raster command truncated
  by a closed connection that swallows bytes from the next job.
- An HTTP API for automated tests: read a receipt as text or PNG, or wait for the next job.
- A macOS menu bar app that makes a Mac appear as a Bluetooth printer (BLE and Classic).
- Answers `DLE EOT n` with a normal status (`0x12`).

The web UI, command log and [API.md](API.md) are currently in Indonesian. Translations are welcome.

## Run

Quick try (Docker on Mac, Windows or Linux):

```bash
docker build -t thermalprint-emulator .
docker run --rm -p 8080:8080 -p 9100-9103:9100-9103 -e ADVERTISE_HOST=localhost thermalprint-emulator
```

Open http://localhost:8080 and point your POS app at `localhost:9100`. Printers added in the
UI need their port published with `-p` too.

Permanent Linux server, with host networking and Tailscale:

```bash
docker compose up -d --build            # emulator + Tailscale
docker compose up -d --build emulator   # without Tailscale
```

Without Docker: `PORT=8090 node server.js` (Node ≥ 22.7, no dependencies).

Configuration through the environment (`.env` for Compose):

| Variable | Default | Meaning |
|---|---|---|
| `PRINTERS` | `kasir:9100:80,bar:9101:58,kitchen:9102:80,kiosk:9103:58` | `name:port:paper[:cutterDistanceDots]` |
| `HTTP_PORT` | `8080` | port for the UI and API (if you change it, update `serve.json`) |
| `TS_AUTHKEY` | empty | Tailscale auth key; when empty, the login URL is in `docker compose logs tailscale` |
| `TS_HOSTNAME` | `thermalprint-emulator` | machine name in your tailnet |

With Tailscale, the UI is at `https://<TS_HOSTNAME>.<tailnet>.ts.net` (HTTPS must be enabled in
the tailnet) and printers are at `<tailscale-ip>:9100`, `:9101`, …

## Security

There is no login, CORS is open, and anyone who can reach the ports can read the receipts.
This is a development tool: run it on a trusted network and do not expose it to the internet.

## Test

```bash
node test.mjs                       # interpreter checks
node sample.mjs <host> 9100 48      # send a sample receipt (48 columns for 80mm, 32 for 58mm)
```

## API

The full reference is in [API.md](API.md). A running emulator also serves it at `/api.md` (the
**API** button in the UI) with its own base URL and printer list filled in, so you can hand
that URL straight to a coding agent.

```bash
curl http://localhost:8080/api/printers/kitchen/jobs/latest            # text, warnings, cut, …
curl -o receipt.png http://localhost:8080/api/printers/kitchen/jobs/latest.png
```

## Bluetooth printer (macOS)

`bluetooth/` holds a small Swift menu bar app. It makes the Mac look like a Bluetooth printer
and forwards every byte to an emulator TCP port. Status replies go back to the phone.

```bash
bluetooth/build.sh && open bluetooth/BTPrinter.app
```

From the printer icon in the menu bar you can turn BLE and Classic on or off (both can be on),
change the target (`host:port`, default `127.0.0.1:9100`) and the name, and see recent events.

- **BLE**: advertises as `BT-Printer` and offers the services common on low-cost printers
  (`18F0`, `FF00`, `E7810A71-…`, `49535343-…`). No pairing needed. Only `18F0` and `FF00` are in
  the advertisement, because the others would push the name out.
- **Classic / SPP** (UUID `00001101-…`): pair the phone with the Mac first (open System
  Settings › Bluetooth so the Mac is visible), then pick the Mac in your app. Apps that only
  list devices of class "printer" will not show it, because a Mac reports itself as a computer.
- A job ends after 2 seconds without data, or when a Classic connection closes.
- macOS asks for Bluetooth permission on first launch.

BLE has been tested with Web Bluetooth in Chrome on Android. Classic has not been tested with
a real phone yet.

## Roadmap

Rendering QR codes (`GS ( k`) and barcodes (`GS k`), `ESC *` calibration, more code pages,
paper-out and cover-open toggles, and replaying `.bin` files.

## License

[MIT](LICENSE). The glyph bitmaps in `public/font.js` are generated from DejaVu Sans Mono by
`tools/make-font.mjs`; its license is in [licenses/DejaVu.txt](licenses/DejaVu.txt).

This project is not affiliated with Epson or IWARE. Brand names only describe the printer
behaviour being emulated.

## Credits

Built with [Claude](https://claude.com/claude-code) Opus. Feel free to fork it or just take the idea.
