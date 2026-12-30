declare module '*core/route.mjs' {
  export interface PerfwrightPart {
    ref: string;
    id: string;
    x: number;
    y: number;
    rot: number;
    onCase?: boolean;
    leads?: Record<number, [number, number]>;
  }

  export interface PerfwrightPartDef {
    id: string;
    cat: string;
    fp: string;
    name: string;
    pins: { n: number; name: string; role: string }[];
    g: {
      pins: [number, number][];
      body: { x: number; y: number; w: number; h: number };
    };
  }

  export interface PerfwrightTrace {
    net: string;
    cells: [number, number][];
    manual?: boolean;
  }

  export interface PerfwrightWire {
    net: string;
    a: [number, number];
    b: [number, number];
    via?: [number, number][];
    manual?: boolean;
  }

  export interface PerfwrightRoutes {
    traces: PerfwrightTrace[];
    wires: PerfwrightWire[];
  }

  export interface PerfwrightDoc {
    board: { cols: number; rows: number; maxH: number; strip?: boolean; bread?: boolean; mounts?: [number, number][] };
    parts: PerfwrightPart[];
    nets: { name: string; pins: string[] }[];
    routes: PerfwrightRoutes;
  }

  export interface PerfwrightCatalog {
    get: (id: string) => PerfwrightPartDef | undefined;
  }

  export type PerfwrightProfile = 'balanced' | 'traces' | 'fewbends' | 'wires' | 'clear' | 'tidy';

  export interface RouteOptions {
    profile?: PerfwrightProfile;
    wire?: number;
    bend?: number;
    maxJump?: number;
    over?: number;
    noWire?: boolean;
  }

  export interface RouteResult {
    routes: PerfwrightRoutes;
    failed: string[];
    stats: { cuts: number; traces: number; bridges: number; wires: number; wireLen: number; failed: number };
  }

  export const ROUTE_PROFILES: Record<PerfwrightProfile, { wire: number; bend: number; maxJump: number; over: number }>;
  export function route(doc: PerfwrightDoc, cat: PerfwrightCatalog, opts?: RouteOptions): RouteResult;
}

declare module '*core/wirepath.mjs' {
  import type { PerfwrightCatalog, PerfwrightDoc } from '*core/route.mjs';
  export function wirePaths(doc: PerfwrightDoc, cat: PerfwrightCatalog): [number, number][][];
  export function passes(path: [number, number][]): [number, number][];
  export function pathLength(path: [number, number][]): number;
}
