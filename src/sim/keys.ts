// Keyboard keys for the controls of a running board: one key each, decided in control order.
import type { Side } from '../core/types.ts';

export interface KeyControl { id: string; partId: string; label: string; kind: string; way?: number }
export interface KeyChange { partId: string; way?: number; ways?: number; key: string | null }
type KeyedPart = Record<string, unknown>;

const ARROWS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
const GLYPH: Record<string, string> = { ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', ' ': 'Space' };
const POOL = '1234567890qwertyuiopasdfghjklzxcvbnm';

/** The key name this app uses for a KeyboardEvent.key, or null when it is not a key a control can take. */
export function keyName(key: string): string | null {
  if (ARROWS.includes(key) || key === ' ') return key;
  const k = key.toLowerCase();
  return /^[a-z0-9]$/.test(k) ? k : null;
}

export const keyGlyph = (key: string) => GLYPH[key] ?? key.toUpperCase();

/** Buttons, switches and DIP switch ways take a key; pots and sensors keep their sliders. */
export const takesKey = (c: KeyControl) => c.kind === 'button' || c.kind === 'switch';

/** A 3D keycap shows only when its part's face is toward the camera (free off-board parts have no face). */
export const keyCapVisible = (partSide: Side | null | undefined, cameraSide: Side) => !partSide || partSide === cameraSide;

/** Read saved keys from parts: "key" for single controls, "keys[way]" for DIP switch ways. */
export function storedKeys(controls: readonly KeyControl[], parts: Record<string, KeyedPart>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of controls) {
    const p = parts[c.partId], k = c.way === undefined ? p?.key : Array.isArray(p?.keys) ? p.keys[c.way] : undefined;
    if (typeof k === 'string') out[c.id] = k;
  }
  return out;
}

/** Return a new parts map with key edits applied ("key" on single parts, "keys" list on DIP switches). */
export function applyKeyChanges<P extends KeyedPart>(parts: Record<string, P>, changes: readonly KeyChange[]): Record<string, P> {
  const out: Record<string, P> = { ...parts };
  for (const ch of changes) {
    const prev = out[ch.partId];
    if (!prev) continue;
    const p: P = { ...prev }, target = p as KeyedPart;
    if (ch.way === undefined) { if (ch.key) target.key = ch.key; else delete target.key; }
    else {
      const len = Math.max(ch.ways ?? 0, ch.way + 1), cur = Array.isArray(prev.keys) ? prev.keys : [];
      const next = Array.from({ length: len }, (_, i) => (typeof cur[i] === 'string' ? cur[i] : null));
      next[ch.way] = ch.key;
      if (next.some(Boolean)) target.keys = next; else delete target.keys;
    }
    out[ch.partId] = p;
  }
  return out;
}

const lone = (s: string) => {
  const m = /^([a-z0-9])$|[\s_.-]([a-z0-9])$/i.exec(s) ?? /[a-zA-Z]([0-9])$|[a-z]([A-Z])$/.exec(s);
  return m ? m.slice(1).find(Boolean)!.toLowerCase() : null;
};

/** Control id -> key. A stored key (by control id) wins when valid and not taken by an earlier control. */
export function defaultKeys(controls: readonly KeyControl[], stored: Record<string, string | undefined> = {}): Map<string, string> {
  const ctls = controls.filter(takesKey), out = new Map<string, string>(), used = new Set<string>();
  const give = (c: KeyControl, k: string | null | undefined) => {
    if (!k || out.has(c.id) || used.has(k)) return;
    out.set(c.id, k);
    used.add(k);
  };
  for (const c of ctls) { const s = stored[c.id]; give(c, s && keyName(s) === s ? s : null); }
  const single = ctls.filter(c => c.way === undefined), dip = ctls.filter(c => c.way !== undefined);
  for (const c of single) {
    const dir = /\b(up|down|left|right)\b/i.exec(`${c.label} ${c.partId}`)?.[1];
    give(c, dir ? `Arrow${dir[0].toUpperCase()}${dir.slice(1).toLowerCase()}` : null);
  }
  for (const c of single) give(c, lone(c.label) ?? lone(c.partId));
  for (const c of single) {
    for (const ch of c.label.toLowerCase().replace(/[^a-z0-9]/g, '') + POOL) give(c, ch);
  }
  // one DIP switch takes one unbroken run of keys: its own digits when all are free, else the first free run
  for (const id of new Set(dip.map(c => c.partId))) {
    const ways = dip.filter(c => c.partId === id && !out.has(c.id));
    const n = ways.length, free = (i: number) => [...POOL.slice(i, i + n)].every(k => !used.has(k));
    const at = ways.every(c => c.way! < 10 && !used.has(POOL[c.way!])) ? -1 : [...POOL].findIndex((_, i) => i + n <= POOL.length && free(i));
    ways.forEach((c, j) => give(c, at < 0 ? POOL[c.way!] : at >= 0 && n > 1 ? POOL[at + j] : null));
  }
  for (const c of dip) for (const ch of POOL) give(c, ch);
  return out;
}
