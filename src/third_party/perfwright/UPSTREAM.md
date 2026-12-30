# Upstream: Perfwright

- **Repository:** https://github.com/cvcvka5/perfwright-app
- **License:** Apache-2.0 (see `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md`)
- **Commit:** `677d2c10fd369651ceafe4df4188b35abbe24e62` (Release 3.2.0, committed 2026-12-27)
- **Vendored date:** 2026-12-27
- **Local modifications:** None. Every vendored file is byte-for-byte identical to upstream at the commit above. Verify with:
  ```bash
  node tools/vendor-perfwright.mjs --check --clone <path-to-perfwright-app>
  ```

## What was copied

- `core/*.mjs` — all 126 modules from `src/core/` (byte-for-byte)
- `catalog/*.json` — all 5 JSON files from `src/catalog/` (`catalog.json`, `datasheets.json`, `imported-catalog.json`, `kicad-checked.json`, `sizes.json`)
- `sim/` — Rust circuit simulator source and Cargo files (`Cargo.toml`, `Cargo.lock`, `src/lib.rs`, `src/wasm.rs`, `tests/circuits.rs`; `target/` omitted)
- `perfsim.wasm` — compiled WebAssembly module (124,317 bytes, SHA-256 `3b8c8bd1c8abcc37442c36c697f9818eb8f96f0c1c9ae10d8ecce675a763707b`)
- `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md` — upstream license and attribution files

## How `perfsim.wasm` was built

Built from `sim/` at commit `677d2c1` using Perfwright's `package.json` `sim` script:
```bash
cargo build --release --target wasm32-unknown-unknown --manifest-path sim/Cargo.toml
```
Output taken from `sim/target/wasm32-unknown-unknown/release/perfsim.wasm` (23 Rust tests in `sim/tests/circuits.rs` pass under `cargo test --release --manifest-path sim/Cargo.toml`).

## Running upstream tests against this copy

```bash
node tools/vendor-perfwright.mjs --test --clone <path-to-perfwright-app> --timeout 50
```
