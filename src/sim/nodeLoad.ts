// Node-only asset loaders for tests and CLI benchmarks (keeps mcu.mjs / avr8js out of catalog-only imports).
import fs from 'node:fs';
import { makeCatalog, type PwCatalog } from '../third_party/perfwright/core/doc.mjs';
import type { EspEmuRuntime } from './espBoard.ts';

let cachedCat: PwCatalog | null = null;
let cachedWasm: Uint8Array | null = null;
let cachedEspRuntime: Promise<EspEmuRuntime> | null = null;

export function loadCatalogNode(): PwCatalog {
  if (!cachedCat) {
    const raw = JSON.parse(
      fs.readFileSync(new URL('../third_party/perfwright/catalog/catalog.json', import.meta.url), 'utf8'),
    );
    cachedCat = makeCatalog(raw);
  }
  return cachedCat;
}

export function loadWasmBytesNode(): Uint8Array {
  if (!cachedWasm) {
    cachedWasm = fs.readFileSync(new URL('../third_party/perfwright/perfsim.wasm', import.meta.url));
  }
  return cachedWasm;
}

/** Lazily load Espressif's esp-emulator v1.6.0 WASM + protobuf runtime in Node (only for .bin runs). */
export function loadEspRuntimeNode(): Promise<EspEmuRuntime> {
  if (!cachedEspRuntime) {
    cachedEspRuntime = Promise.all([
      import('../third_party/esp_emulator/esp_emu.js'),
      import('../third_party/esp_emulator/esp_cosim_pb.js'),
    ]).then(([emuMod, pbMod]) => {
      const wasmBytes = fs.readFileSync(new URL('../third_party/esp_emulator/esp_emu_bg.wasm', import.meta.url));
      emuMod.initSync({ module: wasmBytes });
      return {
        WasmEmulator: emuMod.WasmEmulator,
        pb: pbMod.default,
      };
    });
  }
  return cachedEspRuntime;
}
