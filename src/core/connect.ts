export const MAX_NET_NAME_LEN = 40;

const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const GROUND_PIN_ALIASES = new Set(["GND", "G", "VSS", "-"]);

const SUPPLY_PIN_MAP: Record<string, string> = {
  "3V3": "3V3",
  "3.3V": "3V3",
  "+3V3": "3V3",
  "+3.3V": "3V3",
  "5V": "5V",
  "5.0V": "5V",
  "+5V": "5V",
  "+5.0V": "5V",
  "VCC": "VCC",
  "VDD": "VCC",
  "VIN": "VIN",
  "BAT": "BAT",
  "VBAT": "BAT",
  "BATT": "BAT",
  "BAT+": "BAT",
};

const GROUND_NET_NAMES = new Set(["GND", "G", "VSS", "-", "GROUND", "AGND", "DGND", "PGND"]);
const SUPPLY_NET_NAMES = new Set(["3V3", "3.3V", "+3V3", "+3.3V", "5V", "5.0V", "+5V", "+5.0V", "VCC", "VDD", "VIN", "VBUS", "BAT", "VBAT", "BATT", "BAT+", "V+"]);
const VOLTAGE_RE = /^\+?\d+(?:\.\d+)?V\d*$/;

function stripRepeatSuffix(raw: string): string {
  const s = raw.trim();
  const m = /^(.+?)\s+\d+$/.exec(s);
  return m ? m[1].trim() : s;
}

export function pinNameOf(pinRef: string): string {
  const dot = pinRef.indexOf(".");
  return dot >= 0 ? pinRef.slice(dot + 1) : pinRef;
}

function partIdOf(pinRef: string): string {
  const dot = pinRef.indexOf(".");
  return dot > 0 ? pinRef.slice(0, dot).trim() : "";
}

function matchGroundPin(pinName: string): boolean {
  const up = pinName.trim().toUpperCase();
  if (GROUND_PIN_ALIASES.has(up)) return true;
  const base = stripRepeatSuffix(up);
  return base !== up && GROUND_PIN_ALIASES.has(base);
}

function matchSupplyPin(pinName: string): string | null {
  const up = pinName.trim().toUpperCase();
  if (Object.hasOwn(SUPPLY_PIN_MAP, up)) return SUPPLY_PIN_MAP[up];
  const base = stripRepeatSuffix(up);
  if (base !== up && Object.hasOwn(SUPPLY_PIN_MAP, base)) return SUPPLY_PIN_MAP[base];
  return null;
}

export function isGroundName(name: string): boolean {
  const up = stripRepeatSuffix(name).toUpperCase();
  if (GROUND_NET_NAMES.has(up)) return true;
  const tokens = up.split(/[\s/_-]+/).filter(Boolean);
  return tokens.length > 0 && tokens.some(t => t === "GND" || t === "VSS" || t === "GROUND" || t === "AGND" || t === "DGND");
}

export function isSupplyName(name: string): boolean {
  if (isGroundName(name)) return false;
  const up = stripRepeatSuffix(name).toUpperCase();
  if (SUPPLY_NET_NAMES.has(up) || VOLTAGE_RE.test(up)) return true;
  const tokens = up.split(/[\s/_-]+/).filter(Boolean);
  return tokens.length > 0 && tokens.some(t => SUPPLY_NET_NAMES.has(t) || VOLTAGE_RE.test(t));
}

export function powerShortPair(aNet: string, bNet: string): { supply: string; ground: string } | null {
  if (isGroundName(aNet) && isSupplyName(bNet)) return { supply: bNet, ground: aNet };
  if (isSupplyName(aNet) && isGroundName(bNet)) return { supply: aNet, ground: bNet };
  return null;
}

export interface MergePromptInfo {
  aNet: string;
  bNet: string;
  shortRisk: boolean;
  text: string;
  confirmLabel: string;
  cancelLabel: string;
}

export function mergePrompt(aNet: string, bNet: string): MergePromptInfo {
  const short = powerShortPair(aNet, bNet);
  if (short) {
    return {
      aNet,
      bNet,
      shortRisk: true,
      text: `This would short ${short.supply} to ${short.ground}.`,
      confirmLabel: "Join anyway",
      cancelLabel: "Cancel",
    };
  }
  return {
    aNet,
    bNet,
    shortRisk: false,
    text: `This joins ${aNet} and ${bNet}. Make them one?`,
    confirmLabel: "Join them",
    cancelLabel: "Cancel",
  };
}

function cloneNets(nets: Record<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const key of Object.keys(nets)) {
    if (PROTO_KEYS.has(key)) continue;
    out[key] = nets[key].slice();
  }
  return out;
}

function hasNetCaseInsensitive(nets: Record<string, string[]>, candidate: string, ignoreKey?: string): boolean {
  const low = candidate.toLowerCase();
  for (const key of Object.keys(nets)) {
    if (key === ignoreKey) continue;
    if (key.toLowerCase() === low) return true;
  }
  return false;
}

function pinTellingScore(rawName: string): number {
  const name = rawName.trim();
  if (!name || PROTO_KEYS.has(name)) return 0;
  if (/^\d+$/.test(name)) return 1;
  if (/^pin\s*\d+$/i.test(name) || !/[a-z]/i.test(name)) return 2;
  if (/^(?:gpio|io|d|a|p)\d+$/i.test(name)) return 3;
  return 4;
}

export function makeUniqueNetName(baseRaw: string, existingNets: Record<string, string[]>): string {
  let base = baseRaw.trim().slice(0, MAX_NET_NAME_LEN).trim();
  if (!base || PROTO_KEYS.has(base)) base = "Connection";
  if (!hasNetCaseInsensitive(existingNets, base) && !PROTO_KEYS.has(base)) return base;
  let n = 2;
  while (true) {
    const suffix = ` ${n}`;
    const stem = base.slice(0, MAX_NET_NAME_LEN - suffix.length).trimEnd();
    const cand = `${stem || "Connection"}${suffix}`;
    if (!hasNetCaseInsensitive(existingNets, cand) && !PROTO_KEYS.has(cand)) return cand;
    n++;
  }
}

export function suggestNetName(pins: string[], existingNets: Record<string, string[]>): string {
  const names = pins.map(pinNameOf);
  if (names.some(matchGroundPin)) return makeUniqueNetName("GND", existingNets);
  for (const n of names) {
    const sup = matchSupplyPin(n);
    if (sup) return makeUniqueNetName(sup, existingNets);
  }
  let bestName = "";
  let bestScore = 0;
  for (const n of names) {
    const score = pinTellingScore(n);
    if (score > bestScore) {
      bestScore = score;
      bestName = n.trim();
    }
  }
  if (bestScore === 1) {
    const parts: string[] = [];
    for (const ref of pins) {
      const id = partIdOf(ref);
      if (id && !PROTO_KEYS.has(id) && !parts.includes(id)) parts.push(id);
    }
    if (parts.length >= 2) return makeUniqueNetName(`${parts[0]} to ${parts[1]}`, existingNets);
    if (parts.length === 1) return makeUniqueNetName(parts[0], existingNets);
  }
  return makeUniqueNetName(bestName || "Connection", existingNets);
}

export function findPinNet(nets: Record<string, string[]>, pinRef: string): string | null {
  for (const key of Object.keys(nets)) {
    if (PROTO_KEYS.has(key)) continue;
    if (nets[key].includes(pinRef)) return key;
  }
  return null;
}

export type ConnectResult =
  | { ok: true; nets: Record<string, string[]>; net: string; created: boolean }
  | { ok: false; reason: "same-pin" | "already-connected"; message: string; net?: string }
  | { ok: false; reason: "needs-merge"; aNet: string; bNet: string; message: string };

export function connectPins(nets: Record<string, string[]>, a: string, b: string): ConnectResult {
  if (!a || !b || a === b) {
    return { ok: false, reason: "same-pin", message: "Pick two different pins." };
  }
  const aNet = findPinNet(nets, a);
  const bNet = findPinNet(nets, b);

  if (!aNet && !bNet) {
    const next = cloneNets(nets);
    const name = suggestNetName([a, b], next);
    next[name] = [a, b];
    return { ok: true, nets: next, net: name, created: true };
  }
  if (aNet && !bNet) {
    const next = cloneNets(nets);
    next[aNet].push(b);
    return { ok: true, nets: next, net: aNet, created: false };
  }
  if (!aNet && bNet) {
    const next = cloneNets(nets);
    next[bNet].push(a);
    return { ok: true, nets: next, net: bNet, created: false };
  }
  if (aNet === bNet) {
    return { ok: false, reason: "already-connected", net: aNet!, message: "Already connected." };
  }
  const info = mergePrompt(aNet!, bNet!);
  return { ok: false, reason: "needs-merge", aNet: aNet!, bNet: bNet!, message: info.text };
}

export function mergeNets(nets: Record<string, string[]>, keep: string, drop: string): Record<string, string[]> {
  const next = cloneNets(nets);
  if (!Object.hasOwn(next, keep) || !Object.hasOwn(next, drop) || keep === drop) return next;
  const seen = new Set(next[keep]);
  for (const pin of next[drop]) {
    if (!seen.has(pin)) {
      next[keep].push(pin);
      seen.add(pin);
    }
  }
  delete next[drop];
  return next;
}

export function addPinsToNet(nets: Record<string, string[]>, netName: string, pins: string[]): Record<string, string[]> {
  const next = cloneNets(nets);
  if (!Object.hasOwn(next, netName)) return next;
  const seen = new Set(next[netName]);
  for (const pin of pins) {
    if (!pin || seen.has(pin) || findPinNet(next, pin)) continue;
    next[netName].push(pin);
    seen.add(pin);
  }
  return next;
}

export function createNetFromPins(nets: Record<string, string[]>, pins: string[]): { nets: Record<string, string[]>; net: string | null } {
  const next = cloneNets(nets);
  const clean: string[] = [];
  const seen = new Set<string>();
  for (const pin of pins) {
    if (!pin || seen.has(pin) || findPinNet(next, pin)) continue;
    seen.add(pin);
    clean.push(pin);
  }
  if (clean.length < 2) return { nets: next, net: null };
  const name = suggestNetName(clean, next);
  next[name] = clean;
  return { nets: next, net: name };
}

export function removePin(nets: Record<string, string[]>, netName: string, pinRef: string): Record<string, string[]> {
  const next = cloneNets(nets);
  if (!Object.hasOwn(next, netName)) return next;
  const kept = next[netName].filter(p => p !== pinRef);
  if (kept.length < 2) delete next[netName];
  else next[netName] = kept;
  return next;
}

export function removeNet(nets: Record<string, string[]>, netName: string): Record<string, string[]> {
  const next = cloneNets(nets);
  if (Object.hasOwn(next, netName)) delete next[netName];
  return next;
}

export type RenameResult =
  | { ok: true; nets: Record<string, string[]>; name: string }
  | { ok: false; message: string };

export function renameNet(nets: Record<string, string[]>, oldName: string, rawNewName: string): RenameResult {
  if (!Object.hasOwn(nets, oldName) || PROTO_KEYS.has(oldName)) {
    return { ok: false, message: "Connection not found." };
  }
  const name = rawNewName.trim();
  if (!name) return { ok: false, message: "Enter a name." };
  if (name.length > MAX_NET_NAME_LEN) return { ok: false, message: `At most ${MAX_NET_NAME_LEN} characters.` };
  if (PROTO_KEYS.has(name)) return { ok: false, message: "Pick a different name." };
  if (name !== oldName && hasNetCaseInsensitive(nets, name, oldName)) {
    return { ok: false, message: "That name is already used." };
  }
  if (name === oldName) {
    return { ok: true, nets: cloneNets(nets), name };
  }
  const next: Record<string, string[]> = {};
  for (const key of Object.keys(nets)) {
    if (PROTO_KEYS.has(key)) continue;
    next[key === oldName ? name : key] = nets[key].slice();
  }
  return { ok: true, nets: next, name };
}
