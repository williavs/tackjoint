// Agent API: verbs over one project (the same .perfboard.json the app opens).
// Pure: no files, no browser. tools/perfboard.ts wraps it for the shell; a page can call run() too.
// Every verb answers plain JSON, and every change comes back with the fresh Check result.
import { analyze, joints, validateLayout } from "./access.ts";
import { autowire } from "./autowire.ts";
import { holeIdAt, holeXY, makeLayout, parseHoleId, pinCoords, rotateLocal } from "./board.ts";
import { type PadsOf, bodyBoxMm, boardRectMm, displayTurn, gluedBoxMm, gluedOf, padsOwner, partX, thickness } from "./extras.ts";
import type { LookEntry, LookIndex } from "./looks.ts";
import { MAX_PBM_BYTES, type ModelFit, type TurnAxis, type Vec3, applyModelToPart, applyTurns, base64ToBytes, clearModelFromPart, modelSummary, pbmHeader } from "./pbm.ts";
import { BOARD_PRESETS, MAX_BOARD_HOLES, MIN_BOARD_HOLES, type Project, applyPartRemove, buildCustomPart, createProject, makePartId, makeBoardGeom, setBoardPlated, setBoardStrips, toBoard, validateProject } from "./project.ts";
import { SEARCH_SYNONYMS, type ShelfEntry, type ShelfFile, addShelfPart, normQuery } from "./shelf.ts";
import type { Board, Placement, Side } from "./types.ts";
import { partSimCapability } from "../sim/inspect.ts";
import type { PwCatalog } from "../third_party/perfwright/core/doc.mjs";

export type Flags = Record<string, string | true>;
export interface BakedModelInput { name: string; pbm: Uint8Array; triangles: number }
export interface AgentEnv { shelf: ShelfFile; cat?: PwCatalog; looks?: LookIndex; bakedModel?: BakedModelInput }
export interface AgentReply { ok: boolean; [key: string]: unknown }

export const BOOLEAN_FLAGS = new Set(["offboard", "move", "starter", "force", "all", "surface", "quiet", "redo-all", "clear"]);
const BATCH_REFUSED = new Set(["describe", "parts", "show", "check", "try", "picture", "steps", "code", "batch", "new", "model"]);
const PAD_R = 0.9;

export class AgentError extends Error {
  code: string;
  choices?: string[];
  constructor(code: string, message: string, choices?: string[]) {
    super(message);
    this.code = code;
    this.choices = choices;
  }
}

const ROTS = [0, 90, 180, 270];
const str = (f: Flags, k: string): string | undefined => (typeof f[k] === "string" ? (f[k] as string) : undefined);

export function parseTokens(argv: string[]) {
  const pos: string[] = [], flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--") || a.length < 3) { pos.push(a); continue; }
    const key = a.slice(2), next = argv[i + 1];
    if (key === "plated" || key === "stripboard") flags[key] = next && (pos[0] === "board" || /^(on|off)$/i.test(next)) && !next.startsWith("--") ? argv[++i] : true;
    else if (key === "move" && pos[0] === "model" && next !== undefined && !next.startsWith("--")) flags[key] = argv[++i];
    else if (BOOLEAN_FLAGS.has(key) || i + 1 >= argv.length) flags[key] = true;
    else flags[key] = argv[++i];
  }
  return { pos, flags };
}

function splitLine(line: string): string[] {
  const out: string[] = [];
  let cur: string | null = null, q = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === "\\" && q === '"' && i + 1 < line.length && (line[i + 1] === '"' || line[i + 1] === "\\")) cur = (cur ?? "") + line[++i];
      else if (c === q) q = "";
      else cur = (cur ?? "") + c;
    } else if (c === '"' || c === "'") { q = c; cur ??= ""; }
    else if (/\s/.test(c)) { if (cur !== null) { out.push(cur); cur = null; } }
    else cur = (cur ?? "") + c;
  }
  if (q) throw new AgentError("usage", "Unclosed quote in batch line.");
  if (cur !== null) out.push(cur);
  return out;
}

function bodyHoles(ax: number, ay: number, w: number, l: number, p = 2.54) {
  const span = (c: number, s: number): [number, number] => {
    const a = Math.ceil((c - s / 2 - PAD_R) / p - 1e-6), b = Math.floor((c + s / 2 + PAD_R) / p + 1e-6);
    return a <= b ? [a || 0, b || 0] : [Math.round(c / p) || 0, Math.round(c / p) || 0];
  };
  const [c0, c1] = span(ax, w), [r0, r1] = span(ay, l);
  return { cols: c1 - c0 + 1, rows: r1 - r0 + 1, from: [c0, r0] as [number, number] };
}

function partBodyHoles(p: number, part: Project["parts"][string]) {
  const x = partX(part);
  if (part.kind === "offboard") {
    if (!x.size_mm) return undefined;
    const p1 = (part as { shape?: { pin1_at_mm?: [number, number] } }).shape?.pin1_at_mm;
    return bodyHoles(p1 ? -p1[0] : 0, p1 ? p1[1] : 0, x.size_mm[0], x.size_mm[1], p);
  }
  const holes = part.body ?? { w: part.w, h: part.h };
  const [w, l] = x.size_mm ?? [holes.w * p, holes.h * p];
  const [ax, ay] = x.pin1_at_mm ? [-x.pin1_at_mm[0], x.pin1_at_mm[1]] : [(holes.w - 1) / 2 * p, (holes.h - 1) / 2 * p];
  return bodyHoles(ax, ay, w, l, p);
}

function coversOf(board: Board, id: string, pl: Placement): string {
  const b = bodyBoxMm(board, id, pl), p = board.board.pitch_mm, { cols, rows } = board.board;
  const h = bodyHoles(b.cx, (rows - 1) * p - b.cy, b.w, b.l, p);
  const clamp = (v: number, hi: number) => Math.max(0, Math.min(hi, v));
  return `${holeIdAt(board, clamp(h.from[0], cols - 1), clamp(h.from[1], rows - 1))}-${holeIdAt(board, clamp(h.from[0] + h.cols - 1, cols - 1), clamp(h.from[1] + h.rows - 1, rows - 1))}`;
}

const isSimPart = (env: AgentEnv, part: { label: string; source?: string; pins: string[]; kind?: string }) =>
  env.cat ? partSimCapability(part, env.cat) : {};

/** Closest names to a wrong one: shared words first, then shared letters. */
export function nearest(want: string, names: string[], n = 6): string[] {
  const w = want.toLowerCase(), words = w.split(/[^a-z0-9]+/).filter(Boolean);
  const score = (name: string) => {
    const s = name.toLowerCase();
    let v = s === w ? 100 : s.includes(w) || w.includes(s) ? 20 : 0;
    for (const t of words) if (t.length > 1 && s.includes(t)) v += 5 + t.length;
    for (let i = 0; i < Math.min(s.length, w.length) && s[i] === w[i]; i++) v += 1;
    return v;
  };
  return names.map(name => [score(name), name] as const).filter(x => x[0] > 0).sort((a, b) => b[0] - a[0]).slice(0, n).map(x => x[1]);
}

function partOf(p: Project, id: string | undefined) {
  if (!id || !Object.hasOwn(p.parts, id)) {
    throw new AgentError("unknown-part", `No part "${id ?? ""}" in this project.`, Object.keys(p.parts));
  }
  return p.parts[id];
}
const pinNames = (part: Project["parts"][string]): string[] =>
  [...new Set(part.kind === "onboard" ? part.pins.map(x => x[2]) : part.pins)];

/** What Check shows on screen, as data. `done` means: every part placed, every connection joined, no errors.
 *  Errors come in full. Warnings come as a count and one example per kind, unless `all` is set. */
export function checkOf(p: Project, all = false, quiet = false) {
  const board = toBoard(p);
  const bad = validateLayout(board, p.layout);
  if (bad.length) throw new AgentError("invalid-project", bad[0]);
  const an = analyze(board, p.layout);
  const slim = ({ code, at, items, text }: (typeof an.problems)[number]) => ({
    code, at, items,
    text: code === "wire-wrong-face" && items[0] ? `${text} Or run: wire <file> --fix ${items[0]}.` : text,
  });
  const errors = an.problems.filter(x => x.level === "error").map(slim), warns = an.problems.filter(x => x.level !== "error").map(slim);
  const kinds: Record<string, { count: number; example: string }> = {};
  for (const w of warns) (kinds[w.code] ??= { count: 0, example: w.text }).count++;
  const unplaced = Object.entries(p.parts).filter(([id, part]) => part.kind === "onboard" && !p.layout.placed[id]).map(([id]) => id);
  const open = an.netStatus.filter(n => n.state !== "ok").map(n => ({ net: n.net, state: n.state, missing: n.missing, shortedWith: n.shortedWith }));
  return {
    done: errors.length === 0 && unplaced.length === 0 && open.length === 0 && Object.keys(p.nets).length > 0,
    unplaced,
    connections: { total: an.netStatus.length, joined: an.netStatus.length - open.length, open: quiet ? open.length : open },
    errors,
    warnings: quiet ? { total: warns.length } : all ? warns : { total: warns.length, kinds },
  };
}

function nextHints(p: Project, chk: ReturnType<typeof checkOf>): string[] {
  if (!Object.keys(p.parts).length) return ["parts <words> to search the shelf, then add <shelfId>"];
  if (!Object.keys(p.nets).length) return ["connect <name> <part.pin> <part.pin> ... for each connection, then place"];
  if (chk.unplaced.length) return [`place ${chk.unplaced[0]} auto (or a hole such as ${p.board.colLabels[1]}${p.board.rowLabels[1]})`];
  if ((Array.isArray(chk.connections.open) ? chk.connections.open.length : chk.connections.open) > 0) return ["wire (routes every open connection), or connect/disconnect to change what should be joined"];
  if (chk.errors.length) return ["fix the errors, then check"];
  return ["try (run code on the wired board), steps (solder order)"];
}

function searchShelf(env: AgentEnv, words: string[], limit: number) {
  const q = words.map(x => normQuery(x)).filter(Boolean);
  const hits = env.shelf.parts
    .map(e => {
      const hay = normQuery(`${e.id} ${e.name} ${e.kind}`);
      if (!q.every(t => (SEARCH_SYNONYMS[t] ?? [t]).some(a => hay.includes(a)))) return null;
      const nameLow = normQuery(e.name);
      return [(e.common ? 50 : 0) + (q.some(t => (SEARCH_SYNONYMS[t] ?? [t]).some(a => nameLow.startsWith(a))) ? 10 : 0) - hay.length / 100, e] as const;
    })
    .filter((x): x is readonly [number, ShelfEntry] => x !== null)
    .sort((a, b) => b[0] - a[0]);
  return {
    found: hits.length,
    parts: hits.slice(0, limit).map(([, e]) => {
      const pins = [...new Set(e.pins.map(x => x[2]))];
      return {
        id: e.id, name: e.name, kind: e.kind, pinCount: e.pins.length,
        pins: pins.length > 16 ? [...pins.slice(0, 16), `... ${pins.length - 16} more`] : pins,
        size_mm: [e.body.w, e.body.l, e.body.h],
        body: bodyHoles(e.at[0], e.at[1], e.body.w, e.body.l),
        ...isSimPart(env, { label: e.name, source: e.id, pins: e.pins.map(x => x[2]), kind: e.kind }),
        ...(e.off ? { offBoard: true } : {}), ...(e.guess ? { sizeIsGuess: true } : {}), ...(e.stripOnly ? { sizeUnknown: true } : {}),
      };
    }),
  };
}

/** Where the part fits best: near the pins it is connected to, one hole clear of other parts, and no Check error/overhang/joint cover. */
function autoPlacement(p: Project, id: string, side: Side, rots: number[]): Placement {
  const board = toBoard(p), { cols, rows, pitch_mm: pitch } = p.board;
  const others = Object.entries(p.layout.placed).map(([oid, pl]) => ({ box: bodyBoxMm(board, oid, pl), pins: pinCoords(board, oid, pl) }));
  const sideJointXY = joints(board, p.layout).filter(j => j.face === side).map(j => holeXY(board, ...parseHoleId(board, j.node)!));
  const taken = new Set([...others.flatMap(o => o.pins.map(pc => pc.node)), ...(p.layout.cuts ?? [])]), edge = boardRectMm(board);
  // for each of this part's pins: the placed holes it has to be joined to
  const pulls: Record<string, [number, number][]> = {};
  for (const refs of Object.values(p.nets)) {
    const there = others.flatMap(o => o.pins.filter(pc => refs.includes(pc.pinRef)).map(pc => [pc.c, pc.r] as [number, number]));
    for (const ref of refs) if (ref.startsWith(`${id}.`) && there.length) (pulls[ref.slice(id.length + 1)] ??= []).push(...there);
  }
  const cands: [number, Placement][] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) for (const rot of rots) {
    const pl: Placement = { side, col: p.board.colLabels[c], row: p.board.rowLabels[r], rot, pin1_checked: "yes" };
    const pcs = pinCoords(board, id, pl);
    if (pcs.some(pc => !pc.inBounds || !pc.node || taken.has(pc.node))) continue;
    const box = bodyBoxMm(board, id, pl);
    const hit = others.some(o => o.box.side === box.side
      && Math.abs(o.box.cx - box.cx) < (o.box.w + box.w) / 2 && Math.abs(o.box.cy - box.cy) < (o.box.l + box.l) / 2);
    const crowded = !hit && others.some(o => o.box.side === box.side
      && Math.abs(o.box.cx - box.cx) < (o.box.w + box.w) / 2 + pitch && Math.abs(o.box.cy - box.cy) < (o.box.l + box.l) / 2 + pitch);
    const over = Math.max(edge.x0 - (box.cx - box.w / 2), box.cx + box.w / 2 - edge.x1, edge.y0 - (box.cy - box.l / 2), box.cy + box.l / 2 - edge.y1, 0);
    const covers = sideJointXY.filter(([x, y]) => Math.abs(x - box.cx) <= box.w / 2 + PAD_R && Math.abs(y - box.cy) <= box.l / 2 + PAD_R).length;
    let cost = (hit ? 1e7 : 0) + (over > 0.05 ? 1e6 + over * 400 : 0) + covers * 1e5 + (crowded ? 1000 : 0);
    for (const pc of pcs) {
      if (pc.c === 0 || pc.r === 0 || pc.c === cols - 1 || pc.r === rows - 1) cost += 2; // keep the outer ring free for wires
      const to = pulls[pc.pinName];
      cost += to ? Math.min(...to.map(([tc, tr]) => Math.abs(tc - pc.c) + Math.abs(tr - pc.r)))
        : (Math.abs(pc.c - (cols - 1) / 2) + Math.abs(pc.r - (rows - 1) / 2)) / (4 * pcs.length);
    }
    cands.push([cost + rot / 1000, pl]);
  }
  const base = analyze(board, p.layout).problems.filter(x => x.level === "error").length;
  let best: { pl: Placement; over: number; covers: number; cost: number } | null = null;
  let checked = 0;
  for (const [cost, pl] of cands.sort((a, b) => a[0] - b[0])) {
    const probs = analyze(board, { ...p.layout, placed: { ...p.layout.placed, [id]: pl } }).problems;
    if (probs.filter(x => x.level === "error").length > base || probs.some(x => x.level === "error" && x.items.includes(id))) continue;
    const over = probs.some(x => x.code === "body-overhang" && x.items.includes(id)) ? 1 : 0;
    const covers = probs.filter(x => x.code === "solder-first" && x.items.includes(id)).length;
    if (over === 0 && covers === 0) return pl;
    if (!best || over < best.over || (over === best.over && (covers < best.covers || (covers === best.covers && cost < best.cost)))) {
      best = { pl, over, covers, cost };
    }
    if (++checked >= 120) break;
  }
  if (best) return best.pl;
  throw new AgentError("no-room", `No free spot for "${id}" on the ${side}. Use a bigger board, the other side, or move a part.`);
}

const pinHoles = (board: Board, id: string, pl: Placement) =>
  Object.fromEntries(pinCoords(board, id, pl).map(pc => [pc.pinName, holeIdAt(board, pc.c, pc.r)]));

function findLook(env: AgentEnv, shelfId: string | undefined): LookEntry | undefined {
  return shelfId && env.looks ? env.looks.looks.find(l => l.id === shelfId || l.shelf_ids?.includes(shelfId)) : undefined;
}

/** Facing facts for a placed part: USB connector board edge (from look solids) and display uprightness (from shared displayTurn). */
function partFacing(part: Project["parts"][string], pl: Placement, env: AgentEnv, pitch: number): { usb?: string; upright?: boolean; uprightRot?: number } | null {
  if (part.kind !== "onboard") return null;
  const rot = (((pl.rot ?? 0) % 360) + 360) % 360;
  const look = findLook(env, part.source);
  const shelf = part.source ? env.shelf.parts.find(e => e.id === part.source) : undefined;
  const out: { usb?: string; upright?: boolean; uprightRot?: number } = {};
  const usbSolid = look?.solids?.find(s => s.kind === "usb");
  if (usbSolid && look) {
    const [ox, oy] = look.origin_mm, [sw, sl] = look.size_mm;
    const ux = usbSolid.rect[0] + usbSolid.rect[2] / 2, uy = usbSolid.rect[1] + usbSolid.rect[3] / 2;
    const [, vx, vy] = ([[ux - ox, -1, 0], [ox + sw - ux, 1, 0], [uy - oy, 0, -1], [oy + sl - uy, 0, 1]] as [number, number, number][]).sort((a, b) => a[0] - b[0])[0];
    let [rx, ry] = rotateLocal(vx, vy, rot);
    if (pl.side === "back") rx = -rx;
    out.usb = rx < 0 ? "left edge" : rx > 0 ? "right edge" : ry > 0 ? "front edge" : "back edge";
  }
  if (shelf?.kind === "display" || partX(part).screen_turn !== undefined) {
    const holes = part.body ?? { w: part.w, h: part.h };
    const [bw, bl] = partX(part).size_mm ?? [holes.w * pitch, holes.h * pitch];
    const [gw, gl] = look?.screen ? [look.screen.rect[2], look.screen.rect[3]] : [bw, bl];
    const isWideText = /tm1637|sevenseg|7-?seg|ca56|cc56|sa56|sc56|lcd/i.test(`${part.source ?? ""} ${part.label}`);
    const turn = displayTurn(part, gw, gl, isWideText);
    out.uprightRot = (360 - turn) % 360;
    out.upright = (rot + turn) % 360 === 0;
  }
  return out.usb !== undefined || out.upright !== undefined ? out : null;
}

export const DESCRIBE = {
  what: "Plan a perfboard build in one project file. The app opens the same file. Every answer is JSON; every change returns check.",
  call: "node tools/perfboard.ts <verb> <file.perfboard.json> [arguments] [--flag value] [--quiet]",
  holes: "A hole is column label + row label, as printed on the board, e.g. 07T. show lists both label sets.",
  pins: "A pin is partId.pinName, e.g. u1.D3. add and show list each part's pin names.",
  verbs: {
    describe: "this text",
    new: "new <file> [--name text] [--board 4x6|3x7|5x7|2x8|7x9 | --cols N --rows N] [--plated] [--stripboard]",
    board: "board <file> [--plated on|off] [--stripboard on|off]",
    cut: "cut <file> <hole ...>   cut back copper strips; uncut <file> <hole ...> restores",
    batch: "batch <file> [--from cmds.txt] [--quiet]   run changing commands (one per line, stdin or --from, # comments, double quotes); stops on first error keeping prior changes",
    parts: "parts [words...] [--limit N]   search the shelf; rows include body holes, simulated (bool), simNote and controls",
    add: "add <file> <shelfId> [--id u1] [--label text] [--value 330] [--offboard] [--raised mm] [--surface]   answers the new part id and its pins; --raised is the gap under a part that sits on a header or socket (2.5 for pin headers, 11 for a socket); --surface means its legs are soldered on the face it sits on, not pushed through",
    model: "model <file> <partId> <file.step|file.glb|file.gltf> [--turn x|y|z[,..]] [--move x,y,z] [--fit origin|centre] [--clear]   attach/remove a 3D model; auto-fits body size",
    custom: "custom <file> <name> [--id id] --pins a,b,c [--pins2 d,e,f --apart 3] [--size w,l,h] [--body left|right] [--screen-turn 90|180|270] [--raised mm] [--surface] [--sim shelfId] [--offboard] [--pads-of partId]   a part that is not on the shelf: one row of pins, or two rows --apart holes from each other; size in mm (across the pin row, along it, height), pin 1 first. --body: the pins run along one edge and the body lies to that side, seen with pin 1 at the top. --sim: in Try it, behave like that shelf part (use its pin names). --pads-of: extra solder pads physically on that part (with --offboard)",
    place: "place <file> <partId> <hole|auto> [--side front|back] [--rot 0|90|180|270]   hole is where pin 1 goes; auto picks a spot near the parts it is connected to, so connect first and place the biggest part first",
    remove: "remove <file> <partId>   also drops its connections and wires",
    connect: "connect <file> <name> <part.pin> <part.pin> ...   pins that must be joined; adds to the connection if it exists",
    disconnect: "disconnect <file> <name> [part.pin ...]   no pins: drop the whole connection",
    wire: "wire <file> [--plan 1|2|3] [--redo-all] [--fix id]   routes open nets; keeps hand links, --redo-all replaces all, --fix re-routes one wire",
    link: "link <file> <hole|part.pin> <hole|part.pin> [--side front|back] [--kind jumper|solder] [--via 03C,03F]   one wire by hand, where the router will not go; unlink <file> <wireId> removes one",
    glue: "glue <file> <part> <hole|auto> [--side front|back] [--rot 0|90|180|270] [--lift mm]   stick an --offboard part on the board (body placed, pins stay on wires; --lift default 2 mm); unglue <file> <part> undoes it",
    unwire: "unwire <file>   removes all wires",
    check: "check <file> [--all]   the Check result alone; --all lists every warning instead of a count and one example per kind",
    show: "show <file>   board, parts with their holes, connections, wires",
    steps: "steps <file>   solder order, wire cut list, continuity test sheet",
    code: "code <file> <sketch.ino|main.py> | --starter   attach code, or write a test program for this wiring",
    try: "try <file> [--seconds 1] [--press sw1@0.2-0.5] [--set knob=0.5[@t]] [--firmware merged.bin|boot,part,app.bin] [--screen out.png] [--frames dir] [--sound out.wav]   runs code on the wired board (lights, buttons, volts, faults, screen, beeper tones, I2S sound, ESP32 codeDrove). --set drives pots (0..1) and sliders (0..1 or natural unit, e.g. climate.temp=25). ESP32 --firmware needs a merged flash image from 0x0 or comma-separated bootloader,partitions,app .bin files (not app-only). Runs: Arduino .ino, AVR .hex (ATmega328P), ESP32 .bin, Python .py (Pi), MicroPython .py (Pico/ESP32; modules: ads1x15, ahtx0, array, asyncio, bh1750, binascii, bme280, collections, dht, ds1302, ds1307, ds18x20, errno, framebuf, functools, gc, gpio_lcd, hcsr04, hx711, hx711_gpio, i2c_lcd, imu, ina219, json, lcd_api, machine, math, max7219, mcp23017, micropython, neopixel, onewire, os, pcf8574, pico_i2c_lcd, picozero, random, re, rotary_irq_rp2, rp2, select, servo, sh1106, sht31, ssd1306, struct, sys, time, tm1637)",
    picture: "picture <file> <out.svg> [--side front|back]   a drawing of one face: bodies at checked size, pins and wires coloured by connection",
  },
  check: "done is true when every part is placed, every connection is joined and there are no errors. errors[] has code, where (at, items) and text. warnings do not block done: you get the count and one example per kind. --quiet on changing verbs drops open-connection and warning lists, keeping counts.",
  errors: "ok:false with error.code, error.message and, when a name was wrong, error.choices with the valid or nearest names. Nothing is written on an error.",
  limits: { board: `${MIN_BOARD_HOLES} to ${MAX_BOARD_HOLES} holes each way`, parts: 200, wires: 2000, connections: 500 },
  example: [
    "new night.perfboard.json --name 'Night light' --board 5x7",
    "parts night.perfboard.json arduino nano",
    "add night.perfboard.json fz-arduino-nano3-fix",
    "add night.perfboard.json kc-led-d5-0mm",
    "add night.perfboard.json kc-r-axial-din0207-l6-3m --value 330",
    "connect night.perfboard.json LED_DRIVE u1.D3 r1.1",
    "connect night.perfboard.json LED_MID r1.2 led1.A",
    "connect night.perfboard.json GND led1.K u1.GND",
    "place night.perfboard.json u1 auto",
    "place night.perfboard.json r1 auto",
    "place night.perfboard.json led1 auto",
    "wire night.perfboard.json",
    "code night.perfboard.json --starter",
    "try night.perfboard.json --seconds 1",
  ],
};

/** Run one verb. Returns the reply and, when the project changed, the new project to save. */
export function run(verb: string, args: string[], flags: Flags, project: Project | null, env: AgentEnv): { reply: AgentReply; project?: Project } {
  const quiet = flags.quiet === true;
  const done = (proj: Project, did: string, extra?: Record<string, unknown>) => finish(proj, did, extra, quiet);
  if (verb === "describe") return { reply: { ok: true, ...DESCRIBE } };
  if (verb === "parts") {
    const words = args.length ? args : (str(flags, "find") ?? "").split(/\s+/).filter(Boolean);
    return { reply: { ok: true, ...searchShelf(env, words, Number(str(flags, "limit") ?? 8)) } };
  }
  if (verb === "new") {
    const preset = str(flags, "board");
    const hit = BOARD_PRESETS.find(b => b.key === (preset ?? "5x7"));
    const cols = Number(str(flags, "cols") ?? hit?.cols), rows = Number(str(flags, "rows") ?? hit?.rows);
    if (preset && !hit) throw new AgentError("unknown-board", `No board size "${preset}".`, BOARD_PRESETS.map(b => b.key));
    const sized = !str(flags, "cols") && !str(flags, "rows") && hit;
    const strips = flags.stripboard === true || str(flags, "stripboard")?.toLowerCase() === "on";
    const plated = !strips && (flags.plated === true || str(flags, "plated")?.toLowerCase() === "on");
    const baseGeom = makeBoardGeom(cols, rows, sized ? hit.size_mm : undefined);
    const geom = strips ? setBoardStrips(baseGeom, true) : plated ? setBoardPlated(baseGeom, true) : baseGeom;
    const made = createProject({
      id: `b_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`,
      name: str(flags, "name") ?? "Board 1",
      board: geom,
    });
    return done(made, "new", { board: { cols, rows, columns: made.board.colLabels, rowLabels: made.board.rowLabels, plated, ...(strips ? { stripboard: true } : {}) } });
  }
  if (!project) throw new AgentError("no-project", "This verb needs a project file. Make one with: new <file>.");
  const p = structuredClone(project);
  const board = toBoard(p);

  switch (verb) {
    case "board": {
      const pl = str(flags, "plated")?.toLowerCase();
      const st = str(flags, "stripboard")?.toLowerCase();
      if (!pl && !st) throw new AgentError("usage", "board <file> [--plated on|off] [--stripboard on|off]", ["on", "off"]);
      if (pl && pl !== "on" && pl !== "off") throw new AgentError("usage", "board <file> --plated on|off", ["on", "off"]);
      if (st && st !== "on" && st !== "off") throw new AgentError("usage", "board <file> --stripboard on|off", ["on", "off"]);
      if (st !== undefined) {
        p.board = setBoardStrips(p.board, st === "on");
        if (st === "off") delete p.layout.cuts;
      }
      if (pl !== undefined) p.board = setBoardPlated(p.board, pl === "on");
      return done(p, st !== undefined ? `board stripboard ${st}` : `board plated ${pl}`, {
        board: { plated: Boolean(p.board.plated), stripboard: Boolean(p.board.strips) },
      });
    }
    case "cut":
    case "uncut": {
      if (!args.length) throw new AgentError("usage", `${verb} <file> <hole> [hole ...]`);
      for (const h of args) {
        if (!parseHoleId(board, h)) throw new AgentError("unknown-hole", `"${h}" is not a hole on this board.`);
      }
      const cur = new Set(p.layout.cuts ?? []);
      for (const h of args) { if (verb === "cut") cur.add(h); else cur.delete(h); }
      if (cur.size) p.layout.cuts = [...cur]; else delete p.layout.cuts;
      return done(p, `${verb === "cut" ? "cut" : "uncut"} ${args.join(", ")}`, { cuts: p.layout.cuts ?? [] });
    }
    case "check": return { reply: { ok: true, check: checkOf(p, flags.all === true), next: nextHints(p, checkOf(p)) } };
    case "show": {
      const parts = Object.fromEntries(Object.entries(p.parts).map(([id, part]) => {
        const pl = p.layout.placed[id], body = partBodyHoles(p.board.pitch_mm, part);
        const f = pl ? partFacing(part, pl, env, p.board.pitch_mm) : null;
        const facing = f ? { ...(f.usb ? { usb: f.usb } : {}), ...(f.upright !== undefined ? { upright: f.upright } : {}) } : undefined;
        const mod = modelSummary(part);
        return [id, {
          label: part.label, ...(part.source ? { shelfId: part.source } : {}), ...(part.value ? { value: part.value } : {}),
          ...(body ? { body } : {}),
          ...(mod ? { model: mod } : {}),
          ...isSimPart(env, { label: part.label, source: part.source, pins: pinNames(part), kind: part.kind }),
          ...(part.kind === "offboard" ? { offBoard: true, pins: part.pins, ...(gluedOf(part) ? { glued: gluedOf(part) } : {}), ...(padsOwner(board, id) ? { pads_of: padsOwner(board, id) } : {}) }
            : pl ? { at: `${pl.col}${pl.row}`, side: pl.side, rot: pl.rot ?? 0, covers: coversOf(board, id, pl), ...(facing ? { facing } : {}), pins: pinHoles(board, id, pl) }
              : { placed: false, pins: pinNames(part) }),
        }];
      }));
      return {
        reply: {
          ok: true, name: p.name,
          board: { cols: p.board.cols, rows: p.board.rows, columns: p.board.colLabels, rowLabels: p.board.rowLabels, size_mm: p.board.size_mm, plated: Boolean(p.board.plated), ...(p.board.strips ? { stripboard: true } : {}) },
          parts, connections: p.nets,
          ...(p.layout.cuts?.length ? { cuts: p.layout.cuts } : {}),
          wires: p.layout.wires.map(w => ({ id: w.id, from: w.a, to: w.b, side: w.side, kind: w.kind ?? "jumper", ...(w.via?.length ? { via: w.via } : {}) })),
          ...(p.code ? { code: { name: p.code.name, bytes: p.code.text.length, ...(p.code.firmware ? { firmware: { ...p.code.firmware, parts: p.code.firmware.parts.map(x => (typeof x === "string" ? x : x.name)) } } : {}) } } : {}),
          check: checkOf(p),
        },
      };
    }
    case "steps": {
      const an = analyze(board, p.layout);
      const cutById = new Map(an.cutList.map(c => [c.id, c])), threaded = new Map(an.threads.flatMap(t => [[t.front, t], [t.back, t]] as const)), seen = new Set<string>();
      const cutList = an.cutList.flatMap(c => {
        const t = threaded.get(c.id);
        if (!t) return [c];
        if (seen.has(t.hole)) return [];
        seen.add(t.hole);
        const f = cutById.get(t.front)!, k = cutById.get(t.back)!, far = (x: typeof f) => (x.from === t.hole ? x.to : x.from);
        const pathMm = f.path_mm !== null && k.path_mm !== null ? f.path_mm + k.path_mm + thickness(board) : null;
        return [{ id: `${f.id}+${k.id}`, kind: f.kind, from: far(f), to: far(k), through: t.hole, length_mm: pathMm === null ? null : Math.ceil(pathMm + 6 - 1e-9), path_mm: pathMm, note: pathMm === null ? `One piece through ${t.hole}: measure in the case.` : `${Math.round(pathMm * 10) / 10} mm path (one piece through ${t.hole}) + 6 mm stripped ends, rounded up.` }];
      });
      return {
        reply: {
          ok: true,
          steps: an.order.steps.map(s => ({ n: s.n, kind: s.kind, id: s.id, solderOn: s.solderFace, holes: s.holes, text: s.text })),
          ...(an.order.cycle ? { cannotOrder: an.order.cycle } : {}),
          cutList, testSheet: an.testSheet,
        },
      };
    }
    case "add": {
      const entry = env.shelf.parts.find(e => e.id === args[0]);
      if (!entry) {
        throw new AgentError("unknown-shelf-part", `No shelf part "${args[0] ?? ""}". Search with: parts <words>.`,
          nearest(args[0] ?? "", env.shelf.parts.map(e => e.id)));
      }
      if (Object.hasOwn(p.parts, str(flags, "id") ?? "")) throw new AgentError("id-taken", `A part "${str(flags, "id")}" exists already.`);
      const id = addShelfPart(p, env.shelf, entry, { id: str(flags, "id"), label: str(flags, "label"), value: str(flags, "value"), ...(flags.offboard ? { asOffboard: true } : {}) });
      const part = p.parts[id];
      if (part.kind === "onboard" && str(flags, "raised")) part.standoff_mm = Number(str(flags, "raised"));
      if (part.kind === "onboard" && flags.surface) partX(part).mount = "smd";
      const pins = pinNames(part), up = new Set(pins.map(x => x.toUpperCase()));
      const note = /max98357/i.test(entry.id) || (up.has("DIN") && up.has("BCLK") && up.has("LRC"))
        ? `Speaker terminals are not header pins. Model them with: custom <file> <name> --pins +,- --offboard --pads-of ${id}` : undefined;
      return done(p, `added ${id}`, { part: id, kind: part.kind, pins, ...(note ? { note } : {}) });
    }
    case "model": {
      const id = args[0] ?? "", part = partOf(p, id);
      if (flags.clear) { clearModelFromPart(part); return done(p, `cleared model on ${id}`, { part: id, model: null }); }
      const turns = (str(flags, "turn") ?? "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean).map(tok => {
        if (tok !== "x" && tok !== "y" && tok !== "z") throw new AgentError("usage", `--turn expects x, y or z (got "${tok}").`, ["x", "y", "z"]);
        return tok as TurnAxis;
      });
      const rawFit = str(flags, "fit");
      if (flags.fit !== undefined && rawFit !== "origin" && rawFit !== "centre") throw new AgentError("usage", `--fit expects origin or centre (got "${rawFit ?? ""}").`, ["origin", "centre"]);
      let move: Vec3 = [0, 0, 0];
      if (flags.move !== undefined) {
        const nums = (str(flags, "move") ?? "").split(",").map(Number);
        if (nums.length !== 3 || !nums.every(Number.isFinite)) throw new AgentError("usage", "--move expects x,y,z in mm.");
        move = [nums[0], nums[1], nums[2]];
      }
      const baked = env.bakedModel;
      const pbmBytes = baked?.pbm ?? (part.model ? base64ToBytes(part.model.pbm, MAX_PBM_BYTES) : null);
      if (!pbmBytes) throw new AgentError("usage", "model <file> <partId> <model.step> [--turn x|y|z[,..]] [--move x,y,z] [--fit origin|centre] [--clear]");
      const hdr = pbmHeader(pbmBytes), name = (baked?.name ?? part.model?.name ?? "model.step").slice(0, 120);
      const rotate = applyTurns(baked ? [0, 0, 0] : [...(part.model?.rotate ?? [0, 0, 0])] as Vec3, turns);
      const fitMode = (rawFit as ModelFit | undefined) ?? (!baked && !turns.some(t => t !== "z") ? part.model?.fit : undefined);
      const fit = hdr ? applyModelToPart(part, pbmBytes, name, rotate, p.board.pitch_mm, move, fitMode) : null;
      if (!fit || !hdr) throw new AgentError("bad-model", "This file could not be read as a 3D model.");
      return done(p, `set model on ${id}`, { part: id, model: { name, fit: fit.fit, size_mm: fit.size_mm, below_board_mm: fit.below_board_mm, triangles: baked?.triangles ?? hdr.triCount, bytes: pbmBytes.byteLength, rotate: fit.rotate, offset: fit.offset }, size_mm: fit.size_mm });
    }
    case "custom": {
      const name = args.join(" "), row1 = (str(flags, "pins") ?? "").split(",").filter(Boolean), row2 = (str(flags, "pins2") ?? "").split(",").filter(Boolean);
      if (!name || !row1.length) throw new AgentError("usage", "custom <file> <name> --pins a,b,c [--pins2 d,e,f --apart 3] [--size w,l,h] [--offboard]");
      if (row2.length && row2.length !== row1.length) throw new AgentError("usage", "pins and pins2 must have the same number of names.");
      const size = (str(flags, "size") ?? "").split(",").map(Number);
      const id = str(flags, "id") ?? makePartId(name, Object.keys(p.parts), p.board);
      if (Object.hasOwn(p.parts, id)) throw new AgentError("id-taken", `A part "${id}" exists already.`);
      // bothDown: both rows count from the same end, so pins[i] faces pins2[i]
      const part = buildCustomPart({
        name, where: flags.offboard ? "offboard" : "onboard", twoRows: row2.length > 0, pinsPerRow: row1.length,
        rowsApart: Number(str(flags, "apart") ?? 1), bothDown: true, pinNames: [...row1, ...row2],
        widthMm: size[0] || null, lengthMm: size[1] || null, heightMm: size[2] || null, onHeader: false,
      });
      const simAs = str(flags, "sim");
      if (simAs) {
        if (!env.shelf.parts.some(e => e.id === simAs)) throw new AgentError("unknown-shelf-part", `No shelf part "${simAs}" to behave like.`, nearest(simAs, env.shelf.parts.map(e => e.id)));
        part.source = simAs;
      }
      const padsOf = str(flags, "pads-of");
      if (flags["pads-of"] !== undefined) {
        if (!flags.offboard) throw new AgentError("not-offboard", "--pads-of can only be used with --offboard.");
        const owner = partOf(p, padsOf);
        if (padsOwner(board, padsOf!) || (owner.kind === "offboard" && typeof (owner as PadsOf).pads_of === "string"))
          throw new AgentError("pads-chain", `"${padsOf}" is itself a pads part; point --pads-of at its owner instead.`);
        (part as PadsOf).pads_of = padsOf;
      }
      if (part.kind === "offboard" && size.length === 3 && size.every(v => v > 0)) part.size_mm = size as [number, number, number];   // its body, for gluing and the case
      if (part.kind === "onboard" && str(flags, "raised")) part.standoff_mm = Number(str(flags, "raised"));
      if (part.kind === "onboard" && flags.surface) partX(part).mount = "smd";
      const turn = Number(str(flags, "screen-turn") ?? 0);
      if (![0, 90, 180, 270].includes(turn)) throw new AgentError("usage", "--screen-turn is 0, 90, 180 or 270.", ["0", "90", "180", "270"]);
      if (part.kind === "onboard" && turn) partX(part).screen_turn = turn as 90 | 180 | 270;
      const bodySide = str(flags, "body");
      if (part.kind === "onboard" && bodySide) {
        if (row2.length || !size[0] || !["left", "right"].includes(bodySide)) throw new AgentError("usage", "--body left|right needs one pin row and --size.", ["left", "right"]);
        // pin row along one edge of the body: body centre is half a width (less half a hole) to that side of pin 1, and half the pin row down
        const cx = (size[0] / 2 - 1.27) * (bodySide === "right" ? 1 : -1), cy = ((row1.length - 1) / 2) * p.board.pitch_mm;
        partX(part).pin1_at_mm = [-cx, cy];
      }
      p.parts[id] = part;
      return done(p, `made ${id}`, { part: id, kind: part.kind, ...(padsOf ? { pads_of: padsOf } : {}), pins: part.kind === "onboard" ? part.pins.map(x => ({ pin: x[2], across: x[0], down: x[1] })) : part.pins });
    }
    case "place": {
      const [id, where] = args;
      const part = partOf(p, id);
      if (part.kind !== "onboard") throw new AgentError("off-board", `"${id}" hangs off the board on leads; it has no place.`);
      const side = (str(flags, "side") ?? p.layout.placed[id]?.side ?? "front") as Side;
      if (side !== "front" && side !== "back") throw new AgentError("bad-side", "side must be front or back.", ["front", "back"]);
      const rotFlag = str(flags, "rot");
      if (rotFlag !== undefined && !ROTS.includes(Number(rotFlag))) throw new AgentError("bad-rot", "rot must be 0, 90, 180 or 270.", ROTS.map(String));
      delete p.layout.placed[id];
      let pl: Placement;
      if (where === "auto") pl = autoPlacement(p, id, side, rotFlag !== undefined ? [Number(rotFlag)] : ROTS);
      else {
        const at = where ? parseHoleId(board, where) : null;
        if (!at) {
          throw new AgentError("unknown-hole", `"${where ?? ""}" is not a hole on this board. Use column + row, or auto.`,
            [`${p.board.colLabels[0]}${p.board.rowLabels[0]}`, `${p.board.colLabels.at(-1)}${p.board.rowLabels.at(-1)}`]);
        }
        pl = { side, col: p.board.colLabels[at[0]], row: p.board.rowLabels[at[1]], rot: Number(rotFlag ?? 0), pin1_checked: "yes" };
        const out = pinCoords(board, id, pl).find(pc => !pc.inBounds);
        if (out) throw new AgentError("off-the-edge", `Pin "${out.pinName}" of "${id}" would land outside the board there.`);
      }
      p.layout.placed[id] = pl;
      const f = partFacing(part, pl, env, p.board.pitch_mm);
      const hint = f?.upright === false ? `Picture is turned; use --rot ${f.uprightRot} to sit upright.` : undefined;
      return done(p, `placed ${id}`, { part: id, at: `${pl.col}${pl.row}`, side: pl.side, rot: pl.rot, covers: coversOf(board, id, pl), ...(hint ? { hint } : {}), pins: pinHoles(board, id, pl) });
    }
    case "glue": {
      // a part on leads, stuck to the board: only its body gets a place, its pins stay on wires
      const id = args[0] ?? "", part = partOf(p, id);
      if (part.kind !== "offboard") throw new AgentError("in-holes", `"${id}" goes in holes: use place. To glue it instead, add it with --offboard.`);
      if (args[1] === "auto") {
        // ponytail: tries every hole, both turns; first by least overhang, then nearest the middle. Scoring by lead length can come later.
        const sides = (str(flags, "side") ? [str(flags, "side")] : ["back", "front"]) as Side[], lift = str(flags, "lift"), r = boardRectMm(board);
        const base = checkOf(p).errors.length, tries: { g: { side: Side; at: string; rot?: number; lift_mm?: number }; cost: number }[] = [];
        for (const side of sides) for (const rot of [0, 90]) for (const col of p.board.colLabels) for (const row of p.board.rowLabels) {
          const g = { side, at: `${col}${row}`, ...(rot ? { rot } : {}), ...(lift !== undefined ? { lift_mm: Number(lift) } : {}) };
          (part as { glued?: unknown }).glued = g;
          const b = gluedBoxMm(toBoard(p), id)!;
          const over = Math.max(0, r.x0 - (b.cx - b.w / 2), b.cx + b.w / 2 - r.x1, r.y0 - (b.cy - b.l / 2), b.cy + b.l / 2 - r.y1);
          tries.push({ g, cost: over * 100 + Math.hypot(b.cx - (r.x0 + r.x1) / 2, b.cy - (r.y0 + r.y1) / 2) + (side === sides[0] ? 0 : 1000) });
        }
        for (const t of tries.sort((a, b) => a.cost - b.cost)) {
          (part as { glued?: unknown }).glued = t.g;
          if (checkOf(p).errors.length <= base) return done(p, `glued ${id} on the ${t.g.side} over ${t.g.at}`, { glued: t.g });
        }
        delete (part as { glued?: unknown }).glued;
        throw new AgentError("no-room", `No free spot to glue "${id}". Give a hole and --lift to stick it on top of another part.`);
      }
      if (!args[1] || !parseHoleId(board, args[1])) throw new AgentError("unknown-hole", `glue <file> <part> <hole under its centre> [--side front|back] [--rot 0|90|180|270] [--lift mm]. "${args[1] ?? ""}" is not a hole.`, [`${p.board.colLabels[0]}${p.board.rowLabels[0]}`, `${p.board.colLabels.at(-1)}${p.board.rowLabels.at(-1)}`]);
      const side = (str(flags, "side") ?? "front") as Side, rot = Number(str(flags, "rot") ?? 0), lift = str(flags, "lift");
      if (side !== "front" && side !== "back") throw new AgentError("usage", "--side is front or back.", ["front", "back"]);
      if (![0, 90, 180, 270].includes(rot)) throw new AgentError("usage", "--rot is 0, 90, 180 or 270.", ["0", "90", "180", "270"]);
      (part as { glued?: unknown }).glued = { side, at: args[1], ...(rot ? { rot } : {}), ...(lift !== undefined ? { lift_mm: Number(lift) } : {}) };
      return done(p, `glued ${id} on the ${side} over ${args[1]}`);
    }
    case "unglue": {
      const id = args[0] ?? "", part = partOf(p, id);
      if (!gluedOf(part)) throw new AgentError("not-glued", `"${id}" is not glued.`, Object.keys(p.parts).filter(k => gluedOf(p.parts[k])));
      delete (part as { glued?: unknown }).glued;
      return done(p, `unglued ${id}`);
    }
    case "remove": {
      partOf(p, args[0]);
      Object.assign(p, applyPartRemove(p, args[0]));
      return done(p, `removed ${args[0]}`);
    }
    case "connect": {
      const [name, ...pins] = args;
      if (!name || !pins.length) throw new AgentError("usage", "connect <file> <name> <part.pin> <part.pin> ...");
      for (const ref of pins) {
        const dot = ref.indexOf(".");
        const part = partOf(p, dot > 0 ? ref.slice(0, dot) : ref);
        const names = pinNames(part), pin = dot > 0 ? ref.slice(dot + 1) : "";
        if (!names.includes(pin)) throw new AgentError("unknown-pin", `"${ref}": that part has no pin "${pin}".`, names.map(n => `${ref.slice(0, dot > 0 ? dot : ref.length)}.${n}`));
        const other = Object.entries(p.nets).find(([n, refs]) => n !== name && refs.includes(ref));
        if (other) {
          if (!flags.move) throw new AgentError("pin-in-other-connection", `"${ref}" is already in connection "${other[0]}". Add --move to move it, or use that name.`, [other[0]]);
          p.nets[other[0]] = other[1].filter(x => x !== ref);
          if (p.nets[other[0]].length < 2) delete p.nets[other[0]];
        }
      }
      p.nets[name] = [...new Set([...(p.nets[name] ?? []), ...pins])];
      if (p.nets[name].length < 2) throw new AgentError("usage", "A connection needs at least two pins.");
      return done(p, `connected ${name}`, { connection: name, pins: p.nets[name] });
    }
    case "disconnect": {
      const [name, ...pins] = args;
      if (!name || !Object.hasOwn(p.nets, name)) throw new AgentError("unknown-connection", `No connection "${name ?? ""}".`, Object.keys(p.nets));
      const left = pins.length ? p.nets[name].filter(x => !pins.includes(x)) : [];
      if (left.length >= 2) p.nets[name] = left; else delete p.nets[name];
      return done(p, `disconnected ${name}`);
    }
    case "link": {
      // one wire by hand: each end is a hole, or a part.pin (its hole is looked up; an off-board pin stays a name)
      const ends = args.slice(0, 2).map(e => {
        if (parseHoleId(board, e)) return e;
        const dot = e.indexOf("."), id = e.slice(0, Math.max(dot, 0)), part = partOf(p, id), pl = p.layout.placed[id];
        if (part.kind === "offboard") return e;
        if (!pl) throw new AgentError("not-placed", `"${id}" is not placed yet.`);
        const hole = pinHoles(board, id, pl)[e.slice(dot + 1)];
        if (!hole) throw new AgentError("unknown-pin", `"${e}": that part has no pin "${e.slice(dot + 1)}".`, pinNames(part).map(n => `${id}.${n}`));
        return hole;
      });
      if (ends.length < 2) throw new AgentError("usage", "link <file> <hole|part.pin> <hole|part.pin> [--side front|back] [--kind jumper|solder] [--via 03C,03F]");
      const side = (str(flags, "side") ?? (board.board.strips === true ? "front" : "back")) as Side, kind = (str(flags, "kind") ?? (ends.some(e => e.includes(".")) ? "lead" : "jumper")) as "jumper" | "solder" | "lead";
      const via = (str(flags, "via") ?? "").split(",").filter(Boolean);
      let n = 1;
      while (p.layout.wires.some(w => w.id === `m${n}`)) n++;
      p.layout.wires.push({ id: `m${n}`, a: ends[0], b: ends[1], side, kind, ...(via.length ? { via } : {}) });
      return done(p, `linked ${ends[0]} to ${ends[1]} on the ${side}`, { wire: `m${n}` });
    }
    case "unlink": {
      if (!p.layout.wires.some(w => w.id === args[0])) throw new AgentError("unknown-wire", `No wire "${args[0] ?? ""}".`, p.layout.wires.map(w => w.id));
      p.layout.wires = p.layout.wires.filter(w => w.id !== args[0]);
      return done(p, `removed wire ${args[0]}`);
    }
    case "unwire": {
      p.layout.wires = [];
      return done(p, "removed all wires");
    }
    case "wire": {
      const beforeWires = p.layout.wires;
      const beforeAn = analyze(board, p.layout);
      const beforeJoined = beforeAn.netStatus.filter(x => x.state === "ok").length;
      const beforeErrors = beforeAn.problems.filter(x => x.level === "error").length;
      const fixId = str(flags, "fix");
      if (fixId !== undefined && !beforeWires.some(w => w.id === fixId))
        throw new AgentError("unknown-wire", `No wire "${fixId}".`, beforeWires.map(w => w.id));
      const redoAll = flags["redo-all"] === true;
      const baseWires = fixId !== undefined ? beforeWires.filter(w => w.id !== fixId) : redoAll ? [] : beforeWires.filter(w => !/^aw\d+$/.test(w.id));
      let res = autowire(board, makeLayout(p.layout.placed, baseWires, redoAll ? undefined : p.layout.cuts));
      const evalStats = (pl: { wires: typeof beforeWires; cuts?: string[] }) => {
        const an = analyze(board, makeLayout(p.layout.placed, pl.wires, pl.cuts ?? p.layout.cuts));
        return { joined: an.netStatus.filter(x => x.state === "ok").length, errors: an.problems.filter(x => x.level === "error").length };
      };
      if (!redoAll && fixId === undefined && baseWires.length < beforeWires.length) {
        const top = res.plans[0] ? evalStats(res.plans[0]) : null;
        if (!top || top.errors > beforeErrors || top.joined <= beforeJoined) {
          const inc = autowire(board, p.layout);
          const incTop = inc.plans[0] ? evalStats(inc.plans[0]) : null;
          if (incTop && (!top || incTop.errors < top.errors || (incTop.errors === top.errors && incTop.joined > top.joined))) res = inc;
        }
      }
      const n = Number(str(flags, "plan") ?? 1), plan = res.plans[n - 1];
      if (!plan && res.plans.length) throw new AgentError("no-such-plan", `There are ${res.plans.length} plans.`, res.plans.map((_, i) => String(i + 1)));
      const fmtPlans = () => res.plans.map((pl, i) => ({ plan: i + 1, joined: `${pl.joined}/${pl.total}`, pieces: pl.pieces, wire_mm: Math.round(pl.length), boardTurns: pl.turns, warnings: pl.warnings }));
      if (plan && beforeWires.length > 0) {
        const next = evalStats(plan);
        if (next.joined < beforeJoined || next.errors > beforeErrors) {
          return done(p, `kept existing wires (router got ${next.joined}/${plan.total} joined, ${next.errors} errors vs ${beforeJoined}/${plan.total}, ${beforeErrors} errors)`, {
            kept: true, plans: fmtPlans(),
            ...(res.unjoined.length ? { couldNotJoin: res.unjoined } : {}),
            ...(res.suggestedMove ? { suggestedMove: res.suggestedMove } : {}),
            ...(res.unplacedParts.length ? { skippedUnplaced: res.unplacedParts } : {}),
          });
        }
      }
      if (!plan && res.unjoined.length) {
        if (beforeWires.length > 0 && beforeJoined > 0) {
          return done(p, `kept existing wires (could not join more than ${beforeJoined}/${beforeAn.netStatus.length})`, {
            kept: true, plans: [], couldNotJoin: res.unjoined,
            ...(res.suggestedMove ? { suggestedMove: res.suggestedMove } : {}),
            ...(res.unplacedParts.length ? { skippedUnplaced: res.unplacedParts } : {}),
          });
        }
        throw new AgentError("cannot-route", `No wires could be routed. ${res.unjoined.slice(0, 4).map(u => `${u.net}: ${u.reason}`).join(" ")}`
          + (res.suggestedMove ? " A tested move is in choices." : ""), res.suggestedMove ? [JSON.stringify(res.suggestedMove).slice(0, 300)] : undefined);
      }
      if (!plan && fixId !== undefined && res.unjoined.length === 0) {
        p.layout.wires = baseWires;
        return done(p, `removed ${fixId} (connection already joined)`, { plans: [] });
      }
      if (!plan) {
        const now = checkOf(p);
        if (now.errors.length) throw new AgentError("fix-errors-first", `Nothing was routed: the board has ${now.errors.length} error(s). First one: ${now.errors[0].text}`);
        if (now.unplaced.length) throw new AgentError("place-parts-first", "Nothing was routed: place every part first.", now.unplaced);
      }
      if (plan) {
        p.layout.wires = plan.wires;
        if (plan.cuts) { if (plan.cuts.length) p.layout.cuts = plan.cuts; else delete p.layout.cuts; }
      }
      return done(p, plan ? (fixId ? `fixed ${fixId} with plan ${n} of ${res.plans.length}` : `wired with plan ${n} of ${res.plans.length}`) : "nothing to route", {
        plans: fmtPlans(),
        ...(res.unjoined.length ? { couldNotJoin: res.unjoined } : {}),
        ...(res.suggestedMove ? { suggestedMove: res.suggestedMove } : {}),
        ...(res.unplacedParts.length ? { skippedUnplaced: res.unplacedParts } : {}),
      });
    }
    default:
      throw new AgentError("unknown-verb", `No verb "${verb}".`, Object.keys(DESCRIBE.verbs));
  }
}

export function runBatch(lines: string[], project: Project, env: AgentEnv, flags: Flags = {}): { reply: AgentReply; project?: Project } {
  let cur = project, applied = 0;
  const results: Record<string, unknown>[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i], trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    try {
      const { pos, flags: lineFlags } = parseTokens(splitLine(trimmed));
      const [verb, ...args] = pos;
      if (BATCH_REFUSED.has(verb)) throw new AgentError("batch-refused", `"${verb}" cannot be used inside batch; run it on its own.`);
      const out = run(verb, args, lineFlags, cur, env);
      if (out.project) cur = out.project;
      applied++;
      const net = verb === "connect" || verb === "disconnect" ? args[0] : undefined;
      const id = net ? undefined : (typeof out.reply.part === "string" ? out.reply.part : typeof out.reply.wire === "string" ? out.reply.wire : ["remove", "glue", "unglue", "unlink"].includes(verb) ? args[0] : undefined);
      results.push({ verb, ...(net ? { net } : id ? { id } : {}), ok: true });
    } catch (e) {
      if (!(e instanceof AgentError)) throw e;
      return {
        reply: { ok: false, failedAt: i + 1, line: raw, error: { code: e.code, message: e.message, ...(e.choices?.length ? { choices: e.choices } : {}) }, applied },
        ...(applied > 0 ? { project: cur } : {}),
      };
    }
  }
  return { reply: { ok: true, applied, results, check: checkOf(cur, false, flags.quiet === true) }, ...(applied > 0 ? { project: cur } : {}) };
}

/** Validate, stamp and answer with the fresh check. */
export function finish(p: Project, did: string, extra: Record<string, unknown> = {}, quiet = false): { reply: AgentReply; project: Project } {
  p.updated = new Date().toISOString();
  const bad = validateProject(p);
  if (bad) throw new AgentError("invalid-project", bad);
  const check = checkOf(p, false, quiet);
  return { reply: { ok: true, did, ...extra, check, next: nextHints(p, check) }, project: p };
}
