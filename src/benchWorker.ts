// Lazy web worker for Build-stage meter voltage predictions and fault finding.
// Only instantiated when a Power on or Find the fault card is opened; never blocks the main thread.
import type { Board, Layout } from './core/types.ts';
import {
  type BenchReadingValue,
  type ExpectedBoardResult,
  type FaultFinderResult,
  expectedBoardVolts,
  findBoardFault,
} from './sim/bench.ts';
import { createCatalog, instantiatePerfsim, type PerfsimEngine } from './sim/runtime.ts';
import type { PwCatalog } from './third_party/perfwright/core/doc.mjs';
import catalogUrl from './third_party/perfwright/catalog/catalog.json?url';
import wasmUrl from './third_party/perfwright/perfsim.wasm?url';

export type BenchWorkerReq =
  | {
      kind: 'expected';
      seq: number;
      board: Board;
      layout: Layout;
      power?: string;
      supplyVolts?: number;
      state?: Record<string, number>;
    }
  | {
      kind: 'fault';
      seq: number;
      board: Board;
      layout: Layout;
      readings: Record<string, BenchReadingValue>;
      power?: string;
      supplyVolts?: number;
      state?: Record<string, number>;
    }
  | { kind: 'cancel' };

export type BenchWorkerRes =
  | { kind: 'expected'; seq: number; result: Omit<ExpectedBoardResult, 'translated'> }
  | { kind: 'progress'; seq: number; progress: number }
  | { kind: 'fault'; seq: number; result: FaultFinderResult }
  | { kind: 'error'; seq?: number; message: string };

let assetsPromise: Promise<{ cat: PwCatalog; wasm: PerfsimEngine }> | null = null;
let latestFaultSeq = 0;

function loadAssets(): Promise<{ cat: PwCatalog; wasm: PerfsimEngine }> {
  if (!assetsPromise) {
    assetsPromise = Promise.all([
      fetch(catalogUrl).then(r => {
        if (!r.ok) throw new Error(`Could not load part catalog (${r.status}).`);
        return r.json();
      }),
      fetch(wasmUrl).then(r => {
        if (!r.ok) throw new Error(`Could not load circuit simulator (${r.status}).`);
        return r.arrayBuffer();
      }),
    ]).then(async ([catJson, wasmBuf]) => ({
      cat: createCatalog(catJson),
      wasm: await instantiatePerfsim(wasmBuf),
    }));
  }
  return assetsPromise;
}

onmessage = async (e: MessageEvent<BenchWorkerReq>) => {
  const req = e.data;
  if (req.kind === 'cancel') {
    latestFaultSeq++;
    return;
  }

  try {
    const { cat, wasm } = await loadAssets();

    if (req.kind === 'expected') {
      const full = expectedBoardVolts(req.board, req.layout, cat, wasm.exports, {
        power: req.power,
        supplyVolts: req.supplyVolts,
        state: req.state,
      });
      const { translated: _drop, ...result } = full;
      postMessage({ kind: 'expected', seq: req.seq, result } satisfies BenchWorkerRes);
      return;
    }

    if (req.kind === 'fault') {
      latestFaultSeq = req.seq;
      const gen = findBoardFault(req.board, req.layout, req.readings, cat, wasm.exports, {
        power: req.power,
        supplyVolts: req.supplyVolts,
        state: req.state,
      });

      const pump = () => {
        if (latestFaultSeq !== req.seq) return;
        const t0 = performance.now();
        try {
          while (performance.now() - t0 < 25) {
            const step = gen.next();
            if (step.done) {
              if (latestFaultSeq === req.seq) {
                postMessage({ kind: 'fault', seq: req.seq, result: step.value } satisfies BenchWorkerRes);
              }
              return;
            }
            postMessage({ kind: 'progress', seq: req.seq, progress: step.value } satisfies BenchWorkerRes);
          }
          setTimeout(pump, 0);
        } catch (err) {
          if (latestFaultSeq === req.seq) {
            postMessage({
              kind: 'error',
              seq: req.seq,
              message: err instanceof Error ? err.message : String(err),
            } satisfies BenchWorkerRes);
          }
        }
      };
      pump();
    }
  } catch (err) {
    postMessage({
      kind: 'error',
      seq: 'seq' in req ? req.seq : undefined,
      message: err instanceof Error ? err.message : String(err),
    } satisfies BenchWorkerRes);
  }
};
