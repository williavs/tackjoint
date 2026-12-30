// Browser/worker lazy loader for Espressif's esp-emulator v1.6.0 WASM + protobuf runtime.
// Kept in its own module so non-.bin simulation sessions never fetch or bundle the 7.4 MB wasm.
import type { EspEmuRuntime } from './espBoard.ts';
import espWasmUrl from '../third_party/esp_emulator/esp_emu_bg.wasm?url';

let cachedPromise: Promise<EspEmuRuntime> | null = null;

async function fetchWasmWithProgress(
  url: string,
  onProgress?: (loaded: number, total: number | null) => void,
): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load ESP32 emulator (${res.status}).`);
  const lenHeader = res.headers.get('content-length');
  const parsedLen = lenHeader ? Number(lenHeader) : NaN;
  const total = Number.isFinite(parsedLen) && parsedLen > 0 ? parsedLen : null;
  onProgress?.(0, total);

  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    onProgress?.(buf.byteLength, total ?? buf.byteLength);
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  let lastReport = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      chunks.push(value);
      loaded += value.byteLength;
      const now = performance.now();
      if (now - lastReport >= 80 || (total !== null && loaded >= total)) {
        lastReport = now;
        onProgress?.(loaded, total);
      }
    }
  }
  onProgress?.(loaded, total ?? loaded);

  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export function loadEspRuntimeBrowser(
  onProgress?: (loaded: number, total: number | null) => void,
): Promise<EspEmuRuntime> {
  if (!cachedPromise) {
    cachedPromise = Promise.all([
      import('../third_party/esp_emulator/esp_emu.js'),
      import('../third_party/esp_emulator/esp_cosim_pb.js'),
      fetchWasmWithProgress(espWasmUrl, onProgress),
    ])
      .then(async ([emuMod, pbMod, wasmBytes]) => {
        await emuMod.default({ module_or_path: wasmBytes });
        return {
          WasmEmulator: emuMod.WasmEmulator,
          pb: pbMod.default,
        };
      })
      .catch(err => {
        cachedPromise = null;
        throw err;
      });
  }
  return cachedPromise;
}
