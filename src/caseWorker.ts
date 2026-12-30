// Web worker for Case stage: lazily loads manifold-3d WASM and shellsmith off the main thread.
import Module from "manifold-3d";
import wasm from "manifold-3d/manifold.wasm?url";
import { box } from "shellsmith/src/box.ts";
import { coupon } from "shellsmith/src/coupon.ts";
import { mark, release, track } from "shellsmith/src/gc.ts";
import { DEFAULTS } from "shellsmith/src/geom.ts";
import { capClear } from "shellsmith/src/mount.ts";
import { SCREWS, buy } from "shellsmith/src/screws.ts";
import { stl } from "shellsmith/src/stl.ts";
import { zip } from "shellsmith/src/zip.ts";
import type { CaseSettings, PartGlass } from "./core/casePlan.ts";
import {
  type CaseBuildResult,
  type CaseEngine,
  buildAndProveCase,
  groundMesh,
  packCaseZip,
  safeZipBaseName,
} from "./core/caseProof.ts";
import type { Board, Layout } from "./core/types.ts";

const engine: CaseEngine = { DEFAULTS, box, capClear, mark, release, SCREWS, buy, stl, zip };

const ready = Module({ locateFile: () => wasm }).then(m => {
  m.setup();
  track(m);
  return m;
});

let lastBuild: CaseBuildResult | null = null;

export type CaseWorkerReq =
  | { kind: "build"; seq: number; board: Board; layout: Layout; settings: CaseSettings; partGlass?: Record<string, PartGlass> }
  | { kind: "zip"; seq: number; boardName: string }
  | { kind: "coupon"; seq: number; boardName: string; tol: number };

export type CaseWorkerRes =
  | { kind: "build"; seq: number; result?: CaseBuildResult; error?: string }
  | { kind: "zip"; seq: number; fileName?: string; bytes?: Uint8Array; error?: string }
  | { kind: "coupon"; seq: number; fileName?: string; bytes?: Uint8Array; error?: string };

onmessage = async (e: MessageEvent<CaseWorkerReq>) => {
  const req = e.data;
  let m;
  try {
    m = await ready;
  } catch (err) {
    postMessage({
      kind: req.kind,
      seq: req.seq,
      error: `Could not load the geometry engine (${err instanceof Error ? err.message : String(err)}).`,
    } satisfies CaseWorkerRes);
    return;
  }

  if (req.kind === "build") {
    try {
      const res = buildAndProveCase(m, engine, req.board, req.layout, req.settings, req.partGlass);
      // Keep a copy in worker memory for instant zip export without rebuilding
      lastBuild = {
        ...res,
        body: { pos: new Float32Array(res.body.pos), idx: new Uint32Array(res.body.idx) },
        bottom: { pos: new Float32Array(res.bottom.pos), idx: new Uint32Array(res.bottom.idx) },
        ...(res.caps ? { caps: { pos: new Float32Array(res.caps.pos), idx: new Uint32Array(res.caps.idx) } } : {}),
      };
      const transfer: Transferable[] = [
        res.body.pos.buffer,
        res.body.idx.buffer,
        res.bottom.pos.buffer,
        res.bottom.idx.buffer,
        ...(res.caps ? [res.caps.pos.buffer, res.caps.idx.buffer] : []),
      ];
      postMessage({ kind: "build", seq: req.seq, result: res } satisfies CaseWorkerRes, { transfer });
    } catch (err) {
      postMessage({
        kind: "build",
        seq: req.seq,
        error: err instanceof Error ? err.message : String(err),
      } satisfies CaseWorkerRes);
    }
    return;
  }

  if (req.kind === "zip") {
    if (!lastBuild) {
      postMessage({ kind: "zip", seq: req.seq, error: "Build a case first." } satisfies CaseWorkerRes);
      return;
    }
    if (lastBuild.proof.downloadBlocked) {
      postMessage({ kind: "zip", seq: req.seq, error: "Fix the red problem before downloading." } satisfies CaseWorkerRes);
      return;
    }
    try {
      const packed = packCaseZip(engine, req.boardName, lastBuild);
      postMessage(
        { kind: "zip", seq: req.seq, fileName: packed.fileName, bytes: packed.bytes } satisfies CaseWorkerRes,
        { transfer: [packed.bytes.buffer] },
      );
    } catch (err) {
      postMessage({
        kind: "zip",
        seq: req.seq,
        error: err instanceof Error ? err.message : String(err),
      } satisfies CaseWorkerRes);
    }
    return;
  }

  if (req.kind === "coupon") {
    const from = mark();
    try {
      const mesh = groundMesh(coupon(m, req.tol), false);
      const bytes = new Uint8Array(stl(mesh, false));
      const fileName = `${safeZipBaseName(req.boardName)} test piece.stl`;
      postMessage(
        { kind: "coupon", seq: req.seq, fileName, bytes } satisfies CaseWorkerRes,
        { transfer: [bytes.buffer] },
      );
    } catch (err) {
      postMessage({
        kind: "coupon",
        seq: req.seq,
        error: err instanceof Error ? err.message : String(err),
      } satisfies CaseWorkerRes);
    } finally {
      release(from);
    }
  }
};
