// Web Worker for user STEP files: runs occt-import-js off the main thread so large models never freeze the page.
import { UNREADABLE_MODEL_MSG } from './core/pbm.ts';
import { bakeStepBytes } from './stepCache.ts';

onmessage = async (e: MessageEvent<{ id: number; bytes: ArrayBuffer }>) => {
  const { id, bytes } = e.data;
  try {
    const { pbm, triangles } = await bakeStepBytes(bytes);
    const buf = pbm.buffer.slice(pbm.byteOffset, pbm.byteOffset + pbm.byteLength);
    postMessage({ id, pbm: buf, triangles }, { transfer: [buf] });
  } catch (err) {
    postMessage({ id, error: err instanceof Error ? err.message : UNREADABLE_MODEL_MSG });
  }
};
