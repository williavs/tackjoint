export type Pin = [number, number, string];
export type Side = "front" | "back";

export interface PartStep {
  url: string;
  offset: [number, number, number];
  rotate: [number, number, number];
}

// ponytail: model bytes inline as base64 (cap 250 KB baked); move to a blob store if projects outgrow localStorage
export type ModelFit = "origin" | "centre";
export interface PartModelWas { size_mm?: [number, number, number]; pin1_at_mm?: [number, number]; guess?: boolean; stripOnly?: true }

export interface PartModel {
  name: string;
  pbm: string;
  offset: [number, number, number];
  rotate: [number, number, number];
  fit?: ModelFit;
  was?: PartModelWas;
}

export interface PartCredit {
  name: string;
  licence: string;
}

export interface OnboardPart {
  label: string;
  kind: "onboard";
  w: number;
  h: number;
  body?: { w: number; h: number };
  color?: string;
  note?: string;
  pins: Pin[];
  height_mm?: number;
  standoff_mm?: number;
  source?: string;
  value?: string;
  check?: true;
  stripOnly?: true;
  step?: PartStep;
  credit?: PartCredit;
  spread?: [number, number];
  joined?: [string, string][];
  bend_mm?: number;
  model?: PartModel;
  case?: unknown;
  [extra: string]: unknown;
}

export interface OffboardPart {
  label: string;
  kind: "offboard";
  pins: string[];
  size_mm?: [number, number, number];
  credit?: PartCredit;
  joined?: [string, string][];
  source?: string;
  value?: string;
  check?: true;
  model?: PartModel;
  [extra: string]: unknown;
}

export type Part = OnboardPart | OffboardPart;

export interface Placement {
  side: Side;
  col: string | number;
  row: string | number;
  rot?: number;
  pin1_checked?: string;
  fitted?: true;
}

export interface Wire {
  id: string;
  a: string;
  b: string;
  side: Side;
  kind?: "jumper" | "solder" | "lead";
  via?: string[];
  color?: string;
}

export interface Layout {
  placed: Record<string, Placement>;
  wires: Wire[];
  cuts?: string[];
}

export interface BoardGeom {
  cols: number;
  rows: number;
  pitch_mm: number;
  colLabels: string[];
  rowLabels: string[];
  type?: string;
  size_mm?: [number, number];
  thickness_mm?: number;
  strips?: boolean;
  mounts?: readonly (string | readonly [number, number])[];
  [extra: string]: unknown;
}

export interface Board {
  name: string;
  rev?: number;
  board: BoardGeom;
  parts: Record<string, Part>;
  nets: Record<string, string[]>;
  placed?: Record<string, Placement>;
  wires?: Wire[];
  cuts?: string[];
  project?: boolean;
  [extra: string]: unknown;
}

export interface PinCoord {
  partId: string;
  pinName: string;
  pinRef: string;
  c: number;
  r: number;
  node: string | null;
  inBounds: boolean;
}

export interface BodyRect {
  c0: number;
  r0: number;
  c1: number;
  r1: number;
}
