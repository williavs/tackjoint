// Ambient TypeScript declarations for vendored Perfwright core modules (kept outside core/ so core/ stays byte-for-byte upstream).
declare module '*perfwright/core/doc.mjs' {
  export interface PwPinDef {
    n: number;
    name: string;
    role: string;
  }
  export interface PwPartDef {
    id: string;
    name: string;
    cat: string;
    desc?: string;
    fp?: string;
    flag?: string;
    verified?: string;
    pins: PwPinDef[];
    g: { pins: [number, number][]; body: { x: number; y: number; w: number; h: number }; h?: number };
  }
  export interface PwCatalog {
    parts: PwPartDef[];
    byId: Map<string, PwPartDef>;
    get(id: string): PwPartDef | undefined;
  }
  export interface PwPart {
    ref: string;
    id: string;
    x: number;
    y: number;
    rot: number;
    value?: string;
    onCase?: boolean;
    leads?: Record<number, [number, number]>;
  }
  export interface PwNet {
    name: string;
    pins: string[];
  }
  export interface PwDoc {
    board: { cols: number; rows: number; maxH?: number; strip?: boolean; bread?: boolean };
    parts: PwPart[];
    nets: PwNet[];
    routes: { traces: any[]; wires: any[]; cuts?: any[] };
    programs?: Record<string, string>;
  }
  export function makeCatalog(json: { parts: PwPartDef[] }): PwCatalog;
  export function newDoc(cols?: number, rows?: number): PwDoc;
  export function netMap(doc: PwDoc): Map<string, string>;
  export function refPrefix(def: PwPartDef): string;
}

declare module '*perfwright/core/boards.mjs' {
  export interface PwBoardSpec {
    name: string;
    language: 'arduino' | 'micropython' | 'python';
    io: RegExp;
    rails: Record<string, number>;
    high: number;
    above: number;
    below: number;
    top: number;
    ohms: number;
    pull: number;
    each?: number;
    all?: number;
    bus: { SDA: string; SCL: string };
    spi: { SCK: string; MOSI: string; MISO: string; CS: string };
    analog: string[];
    led?: string;
    esp?: boolean;
    tiny?: boolean;
    code?: Record<string, string>;
  }
  export function boardOf(id: string): PwBoardSpec | undefined;
  export function brainsOf(doc: any): any[];
  export function brainOf(doc: any, ref?: string): any;
  export function codePins(def: any, id: string): any;
  export function codeName(id: string, name: string): string;
  export function speaks(id: string, text: string): boolean;
}

declare module '*perfwright/core/sketch.mjs' {
  export function exportSketch(doc: any, cat: any, title?: string, ref?: string): { name?: string; text?: string; error?: string };
}

declare module '*perfwright/core/pystarter.mjs' {
  export function exportPython(doc: any, cat: any, title?: string, ref?: string): { name?: string; text?: string; error?: string };
}

declare module '*perfwright/core/copper.mjs' {
  export interface PwStripSeg { y: number; x0: number; x1: number; }
  export function segments(doc: { board: { cols: number; rows: number; mounts?: readonly (readonly [number, number])[] | false }; routes: { cuts?: { x: number; y: number; between?: boolean }[] } }): PwStripSeg[];
  export function copperGroups(routes: { traces: { cells: [number, number][] }[]; wires: { a: [number, number]; b: [number, number] }[] }, strips?: readonly PwStripSeg[]): (holeKey: string) => string;
}

declare module '*perfwright/core/hookup.mjs' {
  export function hookupOf(id: string): Record<string, unknown>;
  export function isHookedUp(id: string): boolean;
  export function worksOn3V3(def: { id: string; cat: string }): boolean;
}

declare module '*perfwright/core/smart.mjs' {
  export function complete(doc: any, cat: any, ref: string): { doc: { nets: { name: string; pins: string[] }[] } & Record<string, any>; added: string[] };
}

declare module '*perfwright/core/parts.mjs' {
  export function guessRole(name: string): string;
}

declare module '*perfwright/core/i2c.mjs' {
  export function i2cModel(id: string): { address: any; kind: string; make: any; knobs: Array<{ name: string; label: string; min: number; max: number; step: number; usual: number }> } | undefined;
  export function busPin(def: any, name: string): string | null;
}

declare module '*perfwright/core/onewire.mjs' {
  export function wireModel(id: string): { make: any; knobs: Array<{ name: string; label: string; min: number; max: number; step: number; usual: number }> } | undefined;
}

declare module '*perfwright/core/listeners.mjs' {
  export function listenerModel(id: string): { kind: string; Make: any; supply: string; ground: string; knobs: Array<{ name: string; label: string; min: number; max: number; step: number; usual: number }> } | undefined;
}

declare module '*perfwright/core/font.mjs' {
  export function letterColumn(code: number, col: number): number;
}

declare module '*perfwright/core/sim.mjs' {
  export interface PwSimNetlist {
    text: string;
    nodes: Record<string, number>;
    holes: Record<string, number>;
    items: Array<{ ref: string; kind: string; index: number; [k: string]: any }>;
    skipped: string[];
    notes: string[];
    mcu: any;
    mcus: any[];
  }
  export function simNetlist(doc: any, cat: any, state?: Record<string, any>, opts?: { mcu?: boolean | string | string[] }): PwSimNetlist;
  export function isSimulated(cat: any, id: string): boolean;
}

declare module '*perfwright/core/names.mjs' {
  export function railVolts(name: string): number | null;
  export function isGround(net: string): boolean;
  export function isSupply(net: string): boolean;
  export function isResistor(id: string): boolean;
  export function parseValue(text: string | undefined, fallback: number): number;
  export function ledVolts(text: string): number;
  export function nearestE12(ohms: number, up?: boolean): number;
  export function fmtOhm(ohms: number): string;
  export function fmtF(farads: number): string;
}

declare module '*perfwright/core/mcu.mjs' {
  export function readHex(text: string): { program: Uint16Array; size: number };
  export function compile(source: string): any;
  export function readPython(source: string, language?: string): any;
  export class Nano {
    constructor(program: Uint16Array, sim: any, wiring: any, onSerial?: (b: number) => void);
    cycles: number;
    devices: any[];
    listeners: any[];
    run(seconds: number, deadline?: number): number;
    send(text: string): void;
  }
  export class Sketch {
    constructor(program: any, sim: any, wiring: any, onSerial?: (b: number) => void);
    cycles: number;
    devices: any[];
    listeners: any[];
    hints: Map<string, number>;
    run(seconds: number, deadline?: number): number;
    send(text: string): void;
  }
  export class Python {
    constructor(program: any, sim: any, wiring: any, onSerial?: (b: number) => void);
    cycles: number;
    devices: any[];
    listeners: any[];
    hints: Map<string, number>;
    run(seconds: number, deadline?: number): number;
    send(text: string): void;
  }
}

declare module '*perfwright/core/board.mjs' {
  export const HZ: number;
  export const DRIVE: number;
  export class Board {
    sim: any;
    wiring: any;
    board: any;
    inbox: number[];
    coming: [number, number][];
    changed: boolean;
    last: Map<number, string>;
    lane: any[] | null;
    levels: { UP: number[]; DOWN: number[]; PULL: number[]; SINK: number[]; OPEN: number[] };
    lines: any[];
    held: Map<number, any>;
    devices: any[];
    listeners: any[];
    steppers: any[];
    servos: any[];
    tones: any[];
    sonars: any[];
    bus: { SDA: string; SCL: string; sda?: number; scl?: number };
    paused?: boolean;
    constructor(sim: any, wiring: any);
    get cycles(): number;
    after(): void;
    pulseOf(node: number): number | null;
    periodOf(node: number): number | null;
    useBus(bus: { SDA: string; SCL: string }): void;
    send(text: string): void;
    run(seconds: number, deadline?: number): number;
    settle(): void;
    due(from: number, stop: number): number;
    pitch(t: any): number;
    heard(): number[];
    follow(before: number[]): any[] | null;
    set(index: number, volts: number, ohms: number): void;
    drive(): void;
    inputs(v: Float64Array): void;
    wires(): boolean;
    explainSilence(address: number): string;
    get displays(): any[];
    watch(v: Float64Array): void;
    turnSteppers(v: Float64Array): void;
    drivePins(): void;
    sense(): void;
    output(name: string): number[] | null;
    input(name: string, volts: number): void;
  }
}

declare module '*perfwright/core/checks.mjs' {
  export function lvs(doc: any, cat: any): any[];
  export function drc(doc: any, cat: any): any[];
  export function erc(doc: any, cat: any): any[];
}

declare module '*perfwright/core/limits.mjs' {
  export function pinLimits(doc: any, cat: any, netOf: Map<string, string>): any[];
}

declare module '*perfwright/core/review.mjs' {
  export function typicalMa(def: any): number;
  export function powerBudget(doc: any, cat: any): any;
  export function mcuPinCheck(doc: any, cat: any): any[];
  export function score(doc: any, cat: any): any;
}

declare module '*perfwright/core/cause.mjs' {
  export function causeOf(doc: any, cat: any, finding: { code: string; msg?: string; refs?: string[] }): any;
}

declare module '*perfwright/core/explain.mjs' {
  export function explain(doc: any, cat: any, ref: string): any;
  export function working(doc: any, cat: any, ref: string, volts: Record<string, number>): any;
}

declare module '*perfwright/core/bench.mjs' {
  export function makeRunner(exports: any): (text: string, nodeCount: number, opts?: any) => any;
  export function nodeCount(net: any): number;
  export function expected(doc: any, cat: any, run: any): any;
  export function sayVolts(e: { mean: number; min: number; max: number; period: number }): string;
  export function neighbours(doc: any, cat: any): Array<{ nets: [string, string]; cells: [[number, number], [number, number]]; spots: number }>;
  export function testPlan(doc: any, cat: any, volts: any): any[];
  export function chipSupplies(doc: any, cat: any): Array<{ ref: string; pins: string[] }>;
  export function faults(doc: any, cat: any): any[];
  export function mismatch(readings: Record<string, number | 'moving'>, volts: Record<string, any>): number;
  export function findFault(doc: any, cat: any, readings: Record<string, number | 'moving'>, run: any): Generator<number, any, void>;
}

declare module '*perfwright/core/scene.mjs' {
  export interface PwSceneMesh {
    colour: string;
    role: string;
    positions: number[];
    normals: number[];
    indices: number[];
  }
  export interface PwSceneNode {
    name: string;
    kind: string;
    meshes: PwSceneMesh[];
  }
  export function partNode(
    part: { id: string; ref: string; x: number; y: number; rot?: number; value?: string },
    cat: Map<string, any>,
  ): PwSceneNode | null;
}
