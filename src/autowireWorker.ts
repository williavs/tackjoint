// Web worker for Wire stage autowire: runs deterministic routing off the main thread and streams progress.
import { type AutowireProgress, type AutowireResult, autowire } from "./core/autowire.ts";
import type { Board, Layout } from "./core/types.ts";

export type AutowireWorkerReq = {
  kind: "run";
  seq: number;
  board: Board;
  layout: Layout;
};

export type AutowireWorkerRes =
  | { kind: "progress"; seq: number; progress: AutowireProgress }
  | { kind: "result"; seq: number; result: AutowireResult }
  | { kind: "error"; seq: number; error: string };

onmessage = (e: MessageEvent<AutowireWorkerReq>) => {
  const req = e.data;
  if (req.kind !== "run") return;
  try {
    const result = autowire(req.board, req.layout, {
      onProgress: progress => {
        postMessage({ kind: "progress", seq: req.seq, progress } satisfies AutowireWorkerRes);
      },
    });
    postMessage({ kind: "result", seq: req.seq, result } satisfies AutowireWorkerRes);
  } catch (err) {
    postMessage({
      kind: "error",
      seq: req.seq,
      error: err instanceof Error ? err.message : String(err),
    } satisfies AutowireWorkerRes);
  }
};
