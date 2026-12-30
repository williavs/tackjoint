// Web worker for the Try it stage: loads perfsim.wasm & Perfwright catalog off the main thread and steps the simulation.
import type { Board, Layout } from './core/types.ts';
import type { SimBoardReport, SimCodeInput, SimStepResult } from './sim/engine.ts';
import { parseCodeError } from './sim/engine.ts';
import type { EspEmuRuntime } from './sim/espBoard.ts';
import { generateStarterCode, inspectBoardForSim } from './sim/inspect.ts';
import { PerfwrightSimEngine } from './sim/live.ts';
import { createCatalog, instantiatePerfsim, type PerfsimEngine } from './sim/runtime.ts';
import type { PwCatalog } from './third_party/perfwright/core/doc.mjs';
import catalogUrl from './third_party/perfwright/catalog/catalog.json?url';
import wasmUrl from './third_party/perfwright/perfsim.wasm?url';

/** A switch, slider or sensor setting. */
export type TryControlReq =
  | { kind: 'input'; controlId: string; value: number }
  | { kind: 'sensor'; partId: string; knob: string; value: number };

export type TryWorkerReq =
  | TryControlReq
  | { kind: 'inspect'; seq: number; board: Board; layout: Layout; power?: string; supplyVolts?: number; values?: Record<string, string> }
  | { kind: 'starter'; seq: number; board: Board; layout: Layout; power?: string; supplyVolts?: number; values?: Record<string, string> }
  | { kind: 'start'; seq: number; controls?: TryControlReq[]; board: Board; layout: Layout; code?: SimCodeInput | null; power?: string; supplyVolts?: number; values?: Record<string, string> }
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'stop' }
  | { kind: 'serial'; text: string };

export type TryWorkerRes =
  | { kind: 'inspect'; seq: number; report: SimBoardReport }
  | { kind: 'starter'; seq: number; name?: string; text?: string; error?: string }
  | { kind: 'loading'; seq: number; loaded: number; total: number | null }
  | { kind: 'started'; seq: number; report: SimBoardReport; step: SimStepResult; startMs: number }
  | { kind: 'step'; step: SimStepResult }
  | { kind: 'error'; seq?: number; message: string; line?: number };

let assetsPromise: Promise<{ cat: PwCatalog; wasm: PerfsimEngine }> | null = null;
let espRuntime: EspEmuRuntime | null = null;
let latestStartSeq = 0;
let engine: PerfwrightSimEngine | null = null;
let tickTimer: ReturnType<typeof setTimeout> | null = null;
let isRunning = false;
let isPaused = false;
let lastWallMs = 0;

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

function clearTick() {
  if (tickTimer !== null) {
    clearTimeout(tickTimer);
    tickTimer = null;
  }
}

function postStep(step: SimStepResult, extra?: { kind: 'started'; seq: number; report: SimBoardReport; startMs: number }) {
  const transfer: Transferable[] = [];
  for (const d of step.displays) {
    if (d.rgba) transfer.push(d.rgba.buffer);
  }
  if (step.audio?.pcm.byteLength) transfer.push(step.audio.pcm.buffer);
  if (extra) {
    postMessage({ ...extra, step } satisfies TryWorkerRes, { transfer });
  } else {
    postMessage({ kind: 'step', step } satisfies TryWorkerRes, { transfer });
  }
}

function scheduleTick(delayMs = 33) {
  clearTick();
  if (!isRunning || isPaused || !engine) return;
  tickTimer = setTimeout(() => {
    tickTimer = null;
    if (!isRunning || isPaused || !engine) return;
    const now = performance.now();
    const dtWall = Math.min(0.05, Math.max(0.01, (now - lastWallMs) / 1000));
    lastWallMs = now;
    try {
      const step = engine.step(dtWall, 22);
      postStep(step);
      if (step.stopped) {
        isRunning = false;
        clearTick();
      } else {
        // Heavy firmware uses the whole 22 ms budget: go straight on. Light code keeps the 33 ms rhythm.
        const usedMs = performance.now() - now;
        scheduleTick(usedMs >= 20 ? 0 : 33 - usedMs);
      }
    } catch (err) {
      isRunning = false;
      clearTick();
      const parsed = parseCodeError(err);
      postMessage({ kind: 'error', message: parsed.message, line: parsed.line } satisfies TryWorkerRes);
    }
  }, delayMs);
}

onmessage = async (e: MessageEvent<TryWorkerReq>) => {
  const req = e.data;
  try {
    const { cat, wasm } = await loadAssets();

    if (req.kind === 'inspect') {
      const { report } = inspectBoardForSim(req.board, req.layout, cat, {
        power: req.power,
        supplyVolts: req.supplyVolts,
        values: req.values,
      });
      postMessage({ kind: 'inspect', seq: req.seq, report } satisfies TryWorkerRes);
      return;
    }

    if (req.kind === 'starter') {
      const res = generateStarterCode(req.board, req.layout, cat, {
        power: req.power,
        supplyVolts: req.supplyVolts,
        values: req.values,
      });
      if ('error' in res) {
        postMessage({ kind: 'starter', seq: req.seq, error: res.error } satisfies TryWorkerRes);
      } else {
        postMessage({ kind: 'starter', seq: req.seq, name: res.name, text: res.text } satisfies TryWorkerRes);
      }
      return;
    }

    if (req.kind === 'start') {
      clearTick();
      latestStartSeq = req.seq;
      const t0 = performance.now();
      engine?.dispose();
      engine = null;
      isRunning = false;
      isPaused = false;

      const needsEsp = Boolean(
        req.code &&
          ((req.code.bytes && req.code.bytes.length > 0) || (req.code.files && req.code.files.length > 0)),
      );
      if (needsEsp && !espRuntime) {
        postMessage({ kind: 'loading', seq: req.seq, loaded: 0, total: null } satisfies TryWorkerRes);
        const { loadEspRuntimeBrowser } = await import('./sim/espBrowserLoad.ts');
        espRuntime = await loadEspRuntimeBrowser((loaded, total) => {
          if (latestStartSeq === req.seq) {
            postMessage({ kind: 'loading', seq: req.seq, loaded, total } satisfies TryWorkerRes);
          }
        });
        if (latestStartSeq !== req.seq) return;
      }

      engine = new PerfwrightSimEngine(cat, wasm, needsEsp ? espRuntime : null);
      try {
        engine.load({
          board: req.board,
          layout: req.layout,
          code: req.code,
          power: req.power,
          supplyVolts: req.supplyVolts,
          values: req.values,
        });
      } catch (err) {
        engine.dispose();
        engine = null;
        isRunning = false;
        const parsed = parseCodeError(err);
        postMessage({ kind: 'error', seq: req.seq, message: parsed.message, line: parsed.line } satisfies TryWorkerRes);
        return;
      }
      for (const c of req.controls ?? []) {
        if (c.kind === 'input') engine.setInput(c.controlId, c.value);
        else engine.setSensor(c.partId, c.knob, c.value);
      }
      engine.start();
      isRunning = true;
      isPaused = false;
      lastWallMs = performance.now();
      const step = engine.step(0.035, needsEsp ? 250 : 80);
      const startMs = Math.round(performance.now() - t0);
      const report = engine.getReport()!;
      postStep(step, { kind: 'started', seq: req.seq, report, startMs });
      if (step.stopped) {
        isRunning = false;
      } else {
        scheduleTick();
      }
      return;
    }

    if (req.kind === 'pause') {
      isPaused = true;
      clearTick();
      engine?.pause();
      return;
    }

    if (req.kind === 'resume') {
      if (!engine || !isRunning) return;
      isPaused = false;
      engine.start();
      lastWallMs = performance.now();
      scheduleTick();
      return;
    }

    if (req.kind === 'stop') {
      latestStartSeq++;
      isRunning = false;
      isPaused = false;
      clearTick();
      engine?.dispose();
      engine = null;
      return;
    }

    if (req.kind === 'input') {
      if (!engine) return;
      engine.setInput(req.controlId, req.value);
      if (isRunning && !isPaused) {
        const step = engine.step(0.02, 22);
        postStep(step);
      }
      return;
    }

    if (req.kind === 'sensor') {
      if (!engine) return;
      engine.setSensor(req.partId, req.knob, req.value);
      return;
    }

    if (req.kind === 'serial') {
      engine?.sendSerial(req.text);
      return;
    }
  } catch (err) {
    const parsed = parseCodeError(err);
    postMessage({
      kind: 'error',
      seq: 'seq' in req ? req.seq : undefined,
      message: parsed.message,
      line: parsed.line,
    } satisfies TryWorkerRes);
  }
};
