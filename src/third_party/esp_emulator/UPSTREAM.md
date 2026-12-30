# Upstream: esp-emulator (esp-emu)

- **Name:** `esp-emu` (Espressif Emulator for ESP32 Series SoCs, WebAssembly build)
- **Version:** `1.6.0`
- **Repository:** https://github.com/espressif/esp-emulator
- **Release URL:** https://github.com/espressif/esp-emulator/releases/tag/v1.6.0
- **Release archive:** `esp-emu-1.6.0-wasm.tar.gz` (SHA-256 `781d255ed43d25341c14ee420b4c8ee2d0d80e7c4a7a2287e4abdbd0567e568b`)
- **License:** Apache-2.0 (see `LICENSE`)
- **Vendored date:** 2026-12-27
- **Local modifications:** None. Every vendored file is byte-for-byte identical to the `v1.6.0` release archive. Verify with:
  ```bash
  node tools/vendor-esp-emulator.mjs --check
  ```

## Redistribution notice

The wasm contains Espressif's chip ROM code. It is shipped byte-for-byte as Espressif published it in their Apache-2.0 release, with their LICENSE alongside (project decision, 2026-12-28). Espressif has not been asked separately.

## Vendored files and SHA-256

| Local path | Upstream path inside `esp-emu-1.6.0-wasm.tar.gz` | SHA-256 |
|---|---|---|
| `esp_emu.js` | `esp-emu-1.6.0-wasm/www/pkg/esp_emu.js` | `dc5a37b2d5f5027619569488dc2e38ffd68e0f20a80fd2ffce4c3cec1f1f6f2f` |
| `esp_emu_bg.wasm` | `esp-emu-1.6.0-wasm/www/pkg/esp_emu_bg.wasm` | `a254c096b60098d23ca346f16eb87f1896b5b33eb557957eb4c6d0187e47d4d5` |
| `esp_cosim_pb.js` | `esp-emu-1.6.0-wasm/www/vendor/esp_cosim_pb.js` | `6fab7ee16cb1c3e6d4333fcf127f632a4f3a32f8423e73c3d94a61933e595d24` |
| `LICENSE` | `esp-emu-1.6.0-wasm/www/pkg/LICENSE` | `2479c504896f5ab5ec061a0faf44ddb18411694ec69bb6294c01cc0d619db3ed` |

Note on path flattening: `esp_cosim_pb.js` is placed directly in `src/third_party/esp_emulator/` rather than in a nested `vendor/` subdirectory because folders named `vendor` under `src/` are excluded from dev-machine sync. The file contents are unmodified.

## What was left out

Everything else from `esp-emu-1.6.0-wasm/www/` was omitted:
- Demo HTML pages (`index.html`, `*-demo.html`, `mosaico/`), `app.js`, `favicon.svg`, `serve.py`
- Browser pump/worker wrappers (`cosim.js`, `part-worker.js`, `chip-worker.js`, `sdio-bridge.js`, `relay-download.js`) — we drive `WasmEmulator` directly in `src/sim/espBoard.ts`
- Example virtual-part `.wasm` modules (`ssd1306.wasm`, `pushbutton.wasm`, `sg90.wasm`, etc.) and `_*.bin` demo firmware images
- `pkg/package.json`, `pkg/README.md`, `pkg/.gitignore`, `www/package.json`
