#!/usr/bin/env node
/**
 * Build public/looks/*.webp and public/looks/index.json from canonical open-source art:
 *   1. Fritzing breadboard views (fritzing-parts, adafruit-fritzing, seeed-fritzing,
 *      sparkfun-fritzing, elegoo-fritzing, mgesteiro-fritzing)
 *   2. wokwi-elements (MIT)
 *   3. Licensed external Fritzing & KiCad libraries (pinned commits/releases with allowed licences):
 *      - Raspberry Pi Pico / Pico W / Pico 2 official Fritzing parts (BSD)
 *      - squix78/esp8266-fritzing-parts (MIT)
 *      - mkjanke/Fritzing-Parts (GPL-3.0)
 *      - espressif/kicad-libraries (CC BY-SA 4.0)
 *
 * Usage:
 *   node tools/make-looks.mjs [--report /tmp/looks-report.json]
 *   node tools/make-looks.mjs --check
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import {
  LOOK_BODY_ALLOW, LOOK_BODY_TOL_MM, LOOK_MAX_PIN_ERR_MM, LOOK_MAX_SCALE_DRIFT, LOOK_PITCH_MM,
  alignArtToShelf, lookBodyDiffMm, nearestPointOnPolygon2D, pointInPolygon2D, rotateArtPoint, validateLookIndex,
} from "../src/core/looks.ts";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(new URL("..", import.meta.url).pathname);
const SHELF_PATH = path.join(REPO_ROOT, "public", "shelf.json");
const OUT_DIR = path.join(REPO_ROOT, "public", "looks");
const INDEX_PATH = path.join(OUT_DIR, "index.json");
const EXTRA_PATH = path.join(REPO_ROOT, "tools", "looks-extra.json");

// Folder holding the checked-out Fritzing part libraries (see public/shelf-LICENSE.md for repos and commits).
const VENDOR_ROOT = process.env.PB_FRITZING_VENDOR ?? path.join(os.homedir(), "fritzing-vendor");
const EXTERNAL_CACHE = path.join(os.homedir(), "experiments/perfboard-studio-sandbox/looks-sources");

const PX_PER_MM = 12;
const MAX_LONG_PX = 1000;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const TARGET_BUDGET_BYTES = 3_700_000;

const PINNED_EXTERNAL = {
  "rpi-pico-r3.fzpz": { directUrl: "https://pip-assets.raspberrypi.com/categories/610-raspberry-pi-pico/documents/RP-008310-DS-1-Pico-R3-Fritzing.zip", source: "raspberrypi/RP-008310-DS:Pico-R3-Fritzing.fzpz", licence: "BSD", author: "Raspberry Pi (Alasdair Allan / Jack Wills / vanepp)", url: "https://github.com/raspberrypi/documentation" },
  "rpi-picow.fzpz": { directUrl: "https://pip-assets.raspberrypi.com/categories/686-raspberry-pi-pico-w/documents/RP-008316-DS-1-PicoW-Fritzing.zip", source: "raspberrypi/RP-008316-DS:PicoW-Fritzing.fzpz", licence: "BSD", author: "Raspberry Pi (Alasdair Allan / Jack Wills / vanepp / Natalie Turner)", url: "https://github.com/raspberrypi/documentation" },
  "rpi-pico-2.fzpz": { directUrl: "https://pip-assets.raspberrypi.com/categories/1005-raspberry-pi-pico-2/documents/RP-008300-DS-1-Pico-2-Fritzing-20240708.zip", source: "raspberrypi/RP-008300-DS:Pico-2-Fritzing-20240708.fzpz", licence: "BSD", author: "Raspberry Pi", url: "https://github.com/raspberrypi/documentation" },
  "squix78-nodemcu.fzpz": { repo: "squix78/esp8266-fritzing-parts", commit: "a94a6c368cd8f5e6076f66d2fc84ed7da27d2143", rel: "nodemcu-v1.0/NodeMCUV1.0.fzpz", licence: "MIT", author: "Daniel Eichhorn", url: "https://github.com/squix78/esp8266-fritzing-parts" },
  "squix78-ssd1306.fzpz": { repo: "squix78/esp8266-fritzing-parts", commit: "a94a6c368cd8f5e6076f66d2fc84ed7da27d2143", rel: "OLED_SSD1306_I2C_128x64/OLED_096_128x64_I2C_SSD1306.fzpz", licence: "MIT", author: "Daniel Eichhorn", url: "https://github.com/squix78/esp8266-fritzing-parts" },
  "espressif-ESP32-C3-DevKitC-02.kicad_mod": { repo: "espressif/kicad-libraries", commit: "d5b68fd9269c639b3a60681e00b91df33b4db4a3", rel: "footprints/Espressif.pretty/ESP32-C3-DevKitC-02.kicad_mod", licence: "CC BY-SA 4.0 (KiCad Libraries License)", author: "Espressif Systems", url: "https://github.com/espressif/kicad-libraries" },
  "espressif-ESP32-S3-DevKitC.kicad_mod": { repo: "espressif/kicad-libraries", commit: "d5b68fd9269c639b3a60681e00b91df33b4db4a3", rel: "footprints/Espressif.pretty/ESP32-S3-DevKitC.kicad_mod", licence: "CC BY-SA 4.0 (KiCad Libraries License)", author: "Espressif Systems", url: "https://github.com/espressif/kicad-libraries" },
  "mkjanke-esp32c3m1.fzpz": { repo: "mkjanke/Fritzing-Parts", commit: "6e7f8b1c2a83cf98eb58b2f2921323fd4170c986", rel: "ESP32-C3-DevkitM-1/ESP32-C3-DevKitM-1.fzpz", licence: "GPL-3.0", author: "Werner Rothschopf / vanepp / MKJ", url: "https://github.com/mkjanke/Fritzing-Parts" },
  "mb-relay.fzp": { repo: "MakerBuddy/MakerBuddy-IoT-Kit-Fritzing-Parts", commit: "1e3f3058bc822d05cdb75bd8c7a3b757a50cc69c", rel: "fritzing/fzp/relay-module.fzp", licence: "CC BY-SA 4.0", author: "MakerBuddy", url: "https://github.com/MakerBuddy/MakerBuddy-IoT-Kit-Fritzing-Parts" },
  "mb-relay-bb.svg": { repo: "MakerBuddy/MakerBuddy-IoT-Kit-Fritzing-Parts", commit: "1e3f3058bc822d05cdb75bd8c7a3b757a50cc69c", rel: "svg/breadboard/relay-module.svg", licence: "CC BY-SA 4.0", author: "MakerBuddy", url: "https://github.com/MakerBuddy/MakerBuddy-IoT-Kit-Fritzing-Parts" },
  "espressif-ESP32-DevKitC.kicad_mod": { repo: "espressif/kicad-libraries", commit: "d5b68fd9269c639b3a60681e00b91df33b4db4a3", rel: "footprints/Espressif.pretty/ESP32-DevKitC.kicad_mod", licence: "CC BY-SA 4.0 (KiCad Libraries License)", author: "Espressif Systems", url: "https://github.com/espressif/kicad-libraries" },
  "espressif-ESP32-C6-DevKitC-1.kicad_mod": { repo: "espressif/kicad-libraries", commit: "d5b68fd9269c639b3a60681e00b91df33b4db4a3", rel: "footprints/Espressif.pretty/ESP32-C6-DevKitC-1.kicad_mod", licence: "CC BY-SA 4.0 (KiCad Libraries License)", author: "Espressif Systems", url: "https://github.com/espressif/kicad-libraries" },
  "espressif-ESP32-S2-DevKitM.kicad_mod": { repo: "espressif/kicad-libraries", commit: "d5b68fd9269c639b3a60681e00b91df33b4db4a3", rel: "footprints/Espressif.pretty/ESP32-S2-DevKitM.kicad_mod", licence: "CC BY-SA 4.0 (KiCad Libraries License)", author: "Espressif Systems", url: "https://github.com/espressif/kicad-libraries" },
};

function readZipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Not a valid ZIP file");
  const count = buf.readUInt16LE(eocd + 10), out = new Map();
  let pos = buf.readUInt32LE(eocd + 16);
  for (let k = 0; k < count && buf.readUInt32LE(pos) === 0x02014b50; k++) {
    const method = buf.readUInt16LE(pos + 10), compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28), extraLen = buf.readUInt16LE(pos + 30), commentLen = buf.readUInt16LE(pos + 32);
    const lfhOff = buf.readUInt32LE(pos + 42), name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;
    const dataStart = lfhOff + 30 + buf.readUInt16LE(lfhOff + 26) + buf.readUInt16LE(lfhOff + 28);
    const raw = buf.subarray(dataStart, dataStart + compSize);
    if (method === 0) out.set(name, raw);
    else if (method === 8) out.set(name, zlib.inflateRawSync(raw));
  }
  return out;
}

const decodeXmlEntities = s => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
function parseAttrs(str) {
  const attrs = {};
  for (const m of str.matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[m[1]] = decodeXmlEntities(m[2] ?? m[3] ?? "");
  return attrs;
}
function parseSvgLenMm(val) {
  const m = val && /^\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*([a-z%]*)\s*$/i.exec(val);
  if (!m) return null;
  const f = { mm: 1, in: 25.4, cm: 10, pt: 25.4 / 72, pc: 25.4 / 6, px: 25.4 / 72, "": 25.4 / 72 }[m[2].toLowerCase()];
  return f ? +m[1] * f : null;
}
const matMul = (a, b) => [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
const applyMat = (M, x, y) => [M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5]];
function parseSvgTransform(s) {
  let M = [1, 0, 0, 1, 0, 0];
  if (!s) return M;
  for (const [, kind, args] of s.matchAll(/(matrix|translate|scale|rotate)\s*\(([^)]+)\)/g)) {
    const n = (args.match(/[+-]?\d*\.?\d+(?:[eE][+-]?\d+)?/g) ?? []).map(Number);
    let T = null;
    if (kind === "matrix" && n.length === 6) T = n;
    else if (kind === "translate" && n.length >= 1) T = [1, 0, 0, 1, n[0], n[1] ?? 0];
    else if (kind === "scale" && n.length >= 1) T = [n[0], 0, 0, n[1] ?? n[0], 0, 0];
    else if (kind === "rotate" && n.length >= 1) {
      const a = (n[0] * Math.PI) / 180, c = Math.cos(a), si = Math.sin(a);
      T = n.length >= 3 ? matMul([1, 0, 0, 1, n[1], n[2]], matMul([c, si, -si, c, 0, 0], [1, 0, 0, 1, -n[1], -n[2]])) : [c, si, -si, c, 0, 0];
    }
    if (T) M = matMul(M, T);
  }
  return M;
}
function pathBBox(d) {
  const toks = d.match(/[A-Za-z]|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g);
  if (!toks) return null;
  let i = 0, cmd = "", cx = 0, cy = 0, sx = 0, sy = 0, minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const add = (x, y) => { if (Number.isFinite(x) && Number.isFinite(y)) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; } };
  const num = () => Number(toks[i++]);
  while (i < toks.length) {
    if (/^[A-Za-z]$/.test(toks[i])) { cmd = toks[i++]; if (cmd === "Z" || cmd === "z") { cx = sx; cy = sy; continue; } }
    if ("MLT".includes(cmd)) { cx = num(); cy = num(); if (cmd === "M") { sx = cx; sy = cy; cmd = "L"; } add(cx, cy); }
    else if ("mlt".includes(cmd)) { cx += num(); cy += num(); if (cmd === "m") { sx = cx; sy = cy; cmd = "l"; } add(cx, cy); }
    else if (cmd === "H") { cx = num(); add(cx, cy); } else if (cmd === "h") { cx += num(); add(cx, cy); }
    else if (cmd === "V") { cy = num(); add(cx, cy); } else if (cmd === "v") { cy += num(); add(cx, cy); }
    else if (cmd === "C") { add(num(), num()); add(num(), num()); cx = num(); cy = num(); add(cx, cy); }
    else if (cmd === "c") { add(cx + num(), cy + num()); add(cx + num(), cy + num()); cx += num(); cy += num(); add(cx, cy); }
    else if ("SQ".includes(cmd)) { add(num(), num()); cx = num(); cy = num(); add(cx, cy); }
    else if ("sq".includes(cmd)) { add(cx + num(), cy + num()); cx += num(); cy += num(); add(cx, cy); }
    else if (cmd === "A") { i += 5; cx = num(); cy = num(); add(cx, cy); }
    else if (cmd === "a") { i += 5; cx += num(); cy += num(); add(cx, cy); }
    else i++;
  }
  return Number.isFinite(minX) ? [minX, minY, maxX, maxY] : null;
}
function normalizeHex(raw) {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{3}$/.test(s)) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  const rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(s);
  return rgb ? `#${[1, 2, 3].map(k => Math.max(0, Math.min(255, +rgb[k])).toString(16).padStart(2, "0")).join("")}` : null;
}

function parseStyleClassFills(svgText) {
  const map = new Map();
  for (const sm of svgText.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    for (const rm of sm[1].matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const fm = /(?:^|;)\s*fill\s*:\s*([^;]+)/i.exec(rm[2]);
      const hex = fm ? normalizeHex(fm[1]) : null;
      if (!hex) continue;
      for (const sel of rm[1].split(",")) {
        const cm = /^\s*\.([A-Za-z_][\w-]*)\s*$/.exec(sel);
        if (cm) map.set(cm[1], hex);
      }
    }
  }
  return map;
}

function extractFill(attrs, classFills) {
  let fill = attrs.fill;
  if (!fill && attrs.style) {
    const m = /(?:^|;)\s*fill\s*:\s*([^;]+)/i.exec(attrs.style);
    if (m) fill = m[1].trim();
  }
  const direct = normalizeHex(fill);
  if (direct) return direct;
  if (attrs.class && classFills && classFills.size > 0) {
    for (const cls of attrs.class.trim().split(/\s+/)) {
      const cf = classFills.get(cls);
      if (cf) return cf;
    }
  }
  return null;
}

function parseBreadboardSvg(svgText) {
  const svgTagM = /<svg\b([^>]*)>/i.exec(svgText);
  if (!svgTagM) return null;
  const classFills = parseStyleClassFills(svgText);
  const rootAttrs = parseAttrs(svgTagM[1]);
  let wMm = parseSvgLenMm(rootAttrs.width), hMm = parseSvgLenMm(rootAttrs.height);
  let vx = 0, vy = 0, vw = 0, vh = 0;
  const vbNums = (rootAttrs.viewBox?.match(/[+-]?\d*\.?\d+(?:[eE][+-]?\d+)?/g) ?? []).map(Number);
  if (vbNums.length === 4 && vbNums[2] > 0 && vbNums[3] > 0) [vx, vy, vw, vh] = vbNums;
  if (!wMm && vw > 0) wMm = vw * (25.4 / 72);
  if (!hMm && vh > 0) hMm = vh * (25.4 / 72);
  if (!wMm || !hMm || wMm <= 0 || hMm <= 0) return null;
  if (vw <= 0 || vh <= 0) {
    vw = Number(/^\s*([+-]?\d+(?:\.\d+)?)/.exec(rootAttrs.width ?? "")?.[1] ?? wMm);
    vh = Number(/^\s*([+-]?\d+(?:\.\d+)?)/.exec(rootAttrs.height ?? "")?.[1] ?? hMm);
  }
  const sx = wMm / vw, sy = hMm / vh;
  const mapPt = (M, x, y) => { const [ux, uy] = applyMat(M, x, y); return [(ux - vx) * sx, (uy - vy) * sy]; };
  const bboxOf = (pts) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    return [x0, y0, x1, y1];
  };

  const idPts = new Map(), idPathBoxes = new Map(), groupAcc = new Map();
  const smallCircles = [], rects = [], circles = [];
  const stack = [{ tag: "svg", M: [1, 0, 0, 1, 0, 0], id: rootAttrs.id ?? "", inDefs: false }];
  const tagRe = /<!--[\s\S]*?-->|<\/([A-Za-z_][\w:.-]*)\s*>|<([A-Za-z_][\w:.-]*)(\s[^<>]*?)?(\/?)>/g;
  let m;
  while ((m = tagRe.exec(svgText))) {
    if (m[0].startsWith("<!--")) continue;
    if (m[1]) {
      const closeTag = m[1].split(":").pop();
      for (let k = stack.length - 1; k >= 1; k--) if (stack[k].tag === closeTag) { stack.length = k; break; }
      continue;
    }
    const tag = m[2].split(":").pop();
    if (tag === "svg") continue;
    const attrs = m[3] ? parseAttrs(m[3]) : {};
    const parent = stack[stack.length - 1];
    const inDefs = parent.inDefs || /^(defs|clipPath|mask|pattern|symbol)$/.test(tag);
    const M = attrs.transform ? matMul(parent.M, parseSvgTransform(attrs.transform)) : parent.M;
    const eid = attrs.id ?? "";

    if (!inDefs) {
      const groupIds = stack.map(s => s.id).filter(Boolean);
      const fill = extractFill(attrs, classFills);
      let pt = null;

      if (tag === "circle" || tag === "ellipse") {
        const cx = Number(attrs.cx ?? 0), cy = Number(attrs.cy ?? 0), r = Number(attrs.r ?? attrs.rx ?? 0);
        pt = mapPt(M, cx, cy);
        if (r > 0) {
          const p2 = mapPt(M, cx + r, cy), rMm = Math.hypot(p2[0] - pt[0], p2[1] - pt[1]);
          if (rMm >= 0.2 && rMm <= 0.75) smallCircles.push([pt[0], pt[1], rMm]);
          if (rMm >= 1.5) circles.push({ id: eid, groupIds, fill, cx: pt[0], cy: pt[1], r: rMm });
        }
      } else if (tag === "rect") {
        const x = Number(attrs.x ?? 0), y = Number(attrs.y ?? 0), rw = Number(attrs.width ?? 0), rh = Number(attrs.height ?? 0);
        const corners = [mapPt(M, x, y), mapPt(M, x + rw, y), mapPt(M, x + rw, y + rh), mapPt(M, x, y + rh)];
        const [x0, y0, x1, y1] = bboxOf(corners);
        pt = [(x0 + x1) / 2, (y0 + y1) / 2];
        if (x1 - x0 >= 1.2 && y1 - y0 >= 1.2) {
          const rotated = Math.abs(corners[0][0] - corners[1][0]) > 0.25 && Math.abs(corners[0][1] - corners[1][1]) > 0.25;
          rects.push({ id: eid, groupIds, fill, x0, y0, w: x1 - x0, h: y1 - y0, ...(rotated ? { corners } : {}) });
        }
      } else if (tag === "polygon" || tag === "polyline") {
        const nums = (attrs.points?.match(/[+-]?\d*\.?\d+(?:[eE][+-]?\d+)?/g) ?? []).map(Number);
        if (nums.length >= 4) {
          const polyPts = [];
          for (let k = 0; k + 1 < nums.length; k += 2) polyPts.push(mapPt(M, nums[k], nums[k + 1]));
          const [x0, y0, x1, y1] = bboxOf(polyPts);
          if (Number.isFinite(x0)) {
            pt = [(x0 + x1) / 2, (y0 + y1) / 2];
            if (x1 - x0 >= 2 && y1 - y0 >= 2) rects.push({ id: eid, groupIds, fill, x0, y0, w: x1 - x0, h: y1 - y0, ...(polyPts.length >= 3 && polyPts.length <= 12 ? { corners: polyPts } : {}) });
          }
        }
      } else if (tag === "path" && attrs.d && (eid || fill)) {
        const bb = pathBBox(attrs.d);
        if (bb) {
          const [x0, y0, x1, y1] = bboxOf([mapPt(M, bb[0], bb[1]), mapPt(M, bb[2], bb[1]), mapPt(M, bb[2], bb[3]), mapPt(M, bb[0], bb[3])]);
          pt = [(x0 + x1) / 2, (y0 + y1) / 2];
          if (eid && x1 - x0 <= 4 && y1 - y0 <= 4) idPathBoxes.set(eid, [x0, y0, x1, y1]);
          if (x1 - x0 >= 3 && y1 - y0 >= 3 && fill) rects.push({ id: eid, groupIds, fill, x0, y0, w: x1 - x0, h: y1 - y0 });
        }
      }

      if (pt) {
        if (eid && !idPts.has(eid)) idPts.set(eid, pt);
        for (const gid of groupIds) {
          if (/connector|pin/i.test(gid) && !idPts.has(gid)) {
            const acc = groupAcc.get(gid) ?? { sumX: 0, sumY: 0, n: 0 };
            acc.sumX += pt[0]; acc.sumY += pt[1]; acc.n++;
            groupAcc.set(gid, acc);
          }
        }
      }
    }
    if (m[4] !== "/") stack.push({ tag, M, id: eid, inDefs });
  }
  for (const [gid, acc] of groupAcc) if (!idPts.has(gid) && acc.n > 0) idPts.set(gid, [acc.sumX / acc.n, acc.sumY / acc.n]);
  for (const [eid, [x0, y0, x1, y1]] of idPathBoxes) {
    let bestC = null, bestD = Infinity;
    const bx = (x0 + x1) / 2, by = (y0 + y1) / 2;
    for (const [cx, cy] of smallCircles) {
      if (cx >= x0 - 0.15 && cx <= x1 + 0.15 && cy >= y0 - 0.15 && cy <= y1 + 0.15) {
        const d = Math.hypot(cx - bx, cy - by);
        if (d < bestD) { bestD = d; bestC = [cx, cy]; }
      }
    }
    if (bestC) idPts.set(eid, bestC);
  }
  return { wMm, hMm, idPts, rects, circles };
}

function parseFzp(fzpText, pinNameOverrides = null) {
  const tagVal = tag => { const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i").exec(fzpText); return m ? decodeXmlEntities(m[1]).trim() : ""; };
  const bbImage = /<breadboardView>[\s\S]*?<layers\b[^>]*image\s*=\s*["']([^"']+)["']/i.exec(fzpText)?.[1] ?? null;
  const connectors = [];
  for (const [, attrStr, body] of fzpText.matchAll(/<connector\b([^>]*)>([\s\S]*?)<\/connector>/gi)) {
    const cAttrs = parseAttrs(attrStr), cid = cAttrs.id ?? "";
    let cname = cAttrs.name ?? cid;
    if (/^(?:pin\s*\d+|connector\s*\d+|\d+)$/i.test(cname.trim())) {
      const desc = decodeXmlEntities(/<description\b[^>]*>([\s\S]*?)<\/description>/i.exec(body)?.[1] ?? "").replace(/<[^>]+>/g, " ").trim();
      if (desc && !/^(?:pin\s*\d+|connector\s*\d+)$/i.test(desc)) cname = desc;
    }
    if (pinNameOverrides?.[cid]) cname = pinNameOverrides[cid];
    const pM = /<breadboardView>[\s\S]*?<p\b([^>]*)\/?>/i.exec(body);
    if (!pM) continue;
    const pAttrs = parseAttrs(pM[1]);
    if (pAttrs.svgId) connectors.push({ id: cid, name: cname, svgId: pAttrs.svgId, termId: pAttrs.terminalId ?? "" });
  }
  return { title: tagVal("title"), author: tagVal("author"), bbImage: bbImage ? decodeXmlEntities(bbImage) : null, connectors };
}

function extractFritzingArt(fzpText, svgText, opts = {}) {
  const fzp = parseFzp(fzpText, opts.pinNameOverrides), svg = parseBreadboardSvg(svgText);
  if (!svg) return null;
  const artPins = [], seen = new Set();
  for (const c of fzp.connectors) {
    const pt = svg.idPts.get(c.svgId) ?? (c.termId ? svg.idPts.get(c.termId) : null);
    if (!pt) continue;
    const key = `${Math.round(pt[0] * 10)},${Math.round(pt[1] * 10)},${c.name}`;
    if (!seen.has(key)) { seen.add(key); artPins.push({ x: pt[0], y: pt[1], name: c.name }); }
  }
  return { title: fzp.title, author: fzp.author, artW: svg.wMm, artH: svg.hMm, artPins, svg, svgText };
}

function extractWokwiArt(tsPath) {
  const src = fs.readFileSync(tsPath, "utf8");
  const pinStart = src.indexOf("pinInfo");
  const eqPos = pinStart >= 0 ? src.indexOf("=", pinStart) : -1;
  const arrStart = eqPos >= 0 ? src.indexOf("[", eqPos) : -1;
  if (arrStart < 0) return null;
  let depth = 0, arrEnd = -1;
  for (let i = arrStart; i < src.length; i++) {
    if (src[i] === "[") depth++;
    else if (src[i] === "]" && --depth === 0) { arrEnd = i; break; }
  }
  if (arrEnd < 0) return null;
  const PX_TO_MM = 25.4 / 96, artPins = [];
  for (const [, chunk] of src.slice(arrStart, arrEnd + 1).matchAll(/\{([^{}]*\{[^{}]*\}[^{}]*|[^{}]*)\}/g)) {
    if (/noBreadboard\s*:\s*true/.test(chunk)) continue;
    const nm = /name\s*:\s*['"]([^'"]+)['"]/.exec(chunk), xm = /\bx\s*:\s*([+-]?\d+(?:\.\d+)?)/.exec(chunk), ym = /\by\s*:\s*([+-]?\d+(?:\.\d+)?)/.exec(chunk);
    if (nm && xm && ym) artPins.push({ x: +xm[1] * PX_TO_MM, y: +ym[1] * PX_TO_MM, name: nm[1] });
  }
  const svgM = /<svg\b[\s\S]*?<\/svg>/.exec(src);
  if (!svgM) return null;
  let svgText = svgM[0]
    .replace(/\$\{[^}]*(?:ledPower|ledTX|ledRX|led13|led1|led2)[^}]*\}/g, "0")
    .replace(/\$\{[^}]*color[^}]*\}/g, "#1e6e3e").replace(/\$\{[^}]*backlight[^}]*\}/g, "1")
    .replace(/\$\{[^}]*screenWidth[^}]*\}/g, "128").replace(/\$\{[^}]*screenHeight[^}]*\}/g, "64")
    .replace(/\$\{[^}]*\}/g, "");
  if (!/xmlns=/.test(svgText)) svgText = svgText.replace(/<svg\b/, '<svg xmlns="http://www.w3.org/2000/svg"');
  const svg = parseBreadboardSvg(svgText);
  return svg ? { title: path.basename(tsPath, ".ts"), author: "Uri Shaked (Wokwi)", artW: svg.wMm, artH: svg.hMm, artPins, svg, svgText } : null;
}

function extractEspressifKicadModArt(modPath, outlineLayers) {
  const txt = fs.readFileSync(modPath, "utf8");
  const pads = [...txt.matchAll(/\(pad\s+"([^"]+)"\s+thru_hole\s+\S+\s+\(at\s+([+-]?\d*\.?\d+)\s+([+-]?\d*\.?\d+)/g)].map(m => ({ num: m[1], x: +m[2], y: +m[3] }));
  const texts = [...txt.matchAll(/\(fp_text\s+(user|value)\s+"([^"]+)"\s+\(at\s+([+-]?\d*\.?\d+)\s+([+-]?\d*\.?\d+)(?:\s+([+-]?\d*\.?\d+))?(?:\s+unlocked)?\)\s+\(layer\s+"([^"]+)"\)/g)].map(m => ({ kind: m[1], text: m[2], x: +m[3], y: +m[4], layer: m[6] }));
  const lines = [...txt.matchAll(/\(fp_line\s+\(start\s+([+-]?\d*\.?\d+)\s+([+-]?\d*\.?\d+)\)\s+\(end\s+([+-]?\d*\.?\d+)\s+([+-]?\d*\.?\d+)\)[\s\S]*?\(layer\s+"([^"]+)"\)/g)].map(m => ({ x1: +m[1], y1: +m[2], x2: +m[3], y2: +m[4], layer: m[5] }));
  for (const m of txt.matchAll(/\(fp_rect\s+\(start\s+([+-]?\d*\.?\d+)\s+([+-]?\d*\.?\d+)\)\s+\(end\s+([+-]?\d*\.?\d+)\s+([+-]?\d*\.?\d+)\)[\s\S]*?\(layer\s+"([^"]+)"\)/g)) {
    const [x1, y1, x2, y2, layer] = [+m[1], +m[2], +m[3], +m[4], m[5]];
    lines.push({ x1, y1, x2, y2: y1, layer }, { x1: x2, y1, x2, y2, layer }, { x1: x2, y1: y2, x2: x1, y2, layer }, { x1, y1: y2, x2: x1, y2: y1, layer });
  }
  const fabLines = lines.filter(l => l.layer === "F.Fab");
  const useLines = outlineLayers ? lines.filter(l => outlineLayers.includes(l.layer)) : (fabLines.length >= 4 ? fabLines : lines.filter(l => l.layer === "F.SilkS"));
  if (useLines.length < 4 || pads.length < 4) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const l of useLines) { minX = Math.min(minX, l.x1, l.x2); maxX = Math.max(maxX, l.x1, l.x2); minY = Math.min(minY, l.y1, l.y2); maxY = Math.max(maxY, l.y1, l.y2); }
  for (const p of pads) { minX = Math.min(minX, p.x - 1.27); maxX = Math.max(maxX, p.x + 1.27); minY = Math.min(minY, p.y - 1.27); maxY = Math.max(maxY, p.y + 1.27); }
  const wMm = maxX - minX, hMm = maxY - minY, ox = minX, oy = minY, midX = (minX + maxX) / 2;
  const userTexts = texts.filter(t => t.kind === "user" && !/^REF\*+$/i.test(t.text));
  const artPins = pads.map(p => {
    const pLeft = p.x < midX;
    let best = null, bestD = Infinity;
    for (const t of userTexts) {
      if (/^(USB|UART|ANT|ESP32.*)$/i.test(t.text) || Math.abs(t.y - p.y) > 0.9) continue;
      if ((t.x < midX) !== pLeft && Math.abs(t.x - p.x) > 4.0) continue;
      const d = Math.hypot(t.x - p.x, (t.y - p.y) * 4);
      if (d < bestD && d <= 10.0) { bestD = d; best = t; }
    }
    return { x: p.x - ox, y: p.y - oy, name: best ? best.text : p.num };
  });
  const usbTxt = userTexts.find(t => /^USB$/i.test(t.text));
  const usbAtBottom = (usbTxt ? usbTxt.y - oy : hMm - 4) > hMm / 2;
  const esc = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const canW = Math.min(18, wMm - 7), canH = 16, canX = (wMm - canW) / 2, canY = usbAtBottom ? 5 : hMm - 21;
  const uW = 8, uH = 5.6, uX = usbTxt ? Math.max(2, Math.min(wMm - 10, usbTxt.x - ox - 4)) : (wMm - 8) / 2, uY = usbAtBottom ? hMm - uH : 0;
  const btnY = usbAtBottom ? hMm - 9.5 : 6;
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${wMm.toFixed(3)}mm" height="${hMm.toFixed(3)}mm" viewBox="0 0 ${wMm.toFixed(3)} ${hMm.toFixed(3)}">`,
    `<rect id="pcb-board" x="0" y="0" width="${wMm.toFixed(3)}" height="${hMm.toFixed(3)}" rx="1" fill="#181c22"/>`,
    `<rect id="rf-antenna" x="${canX.toFixed(2)}" y="${(usbAtBottom ? 0.4 : hMm - 5).toFixed(2)}" width="${canW.toFixed(2)}" height="4.6" fill="#111418" stroke="#363c44" stroke-width="0.2"/>`,
    `<rect id="rf-can" x="${canX.toFixed(2)}" y="${canY.toFixed(2)}" width="${canW.toFixed(2)}" height="${canH}" rx="0.6" fill="#bfc5cc" stroke="#7d848d" stroke-width="0.25"/>`,
    `<rect id="usb-port" x="${uX.toFixed(2)}" y="${uY.toFixed(2)}" width="${uW}" height="${uH}" rx="0.4" fill="#cfd4da" stroke="#737a82" stroke-width="0.25"/>`,
    `<rect id="btn-left" x="${(wMm * 0.22).toFixed(2)}" y="${btnY.toFixed(2)}" width="3" height="3.8" rx="0.3" fill="#cfd4da" stroke="#555" stroke-width="0.18"/>`,
    `<rect id="btn-right" x="${(wMm * 0.78 - 3).toFixed(2)}" y="${btnY.toFixed(2)}" width="3" height="3.8" rx="0.3" fill="#cfd4da" stroke="#555" stroke-width="0.18"/>`,
    `<g stroke="#d8dee4" stroke-width="0.16" fill="none" opacity="0.7">${lines.filter(l => l.layer === "F.SilkS").map(l => `<line x1="${(l.x1 - ox).toFixed(2)}" y1="${(l.y1 - oy).toFixed(2)}" x2="${(l.x2 - ox).toFixed(2)}" y2="${(l.y2 - oy).toFixed(2)}"/>`).join("")}</g>`,
    ...pads.map(p => `<circle cx="${(p.x - ox).toFixed(2)}" cy="${(p.y - oy).toFixed(2)}" r="0.92" fill="#d9b252" stroke="#997828" stroke-width="0.15"/><circle cx="${(p.x - ox).toFixed(2)}" cy="${(p.y - oy).toFixed(2)}" r="0.48" fill="#111"/>`),
    ...texts.map(t => {
      const tx = t.x - ox, ty = t.y - oy;
      if (t.kind === "value") return `<text x="${(wMm / 2).toFixed(2)}" y="${(canY + 8.5).toFixed(2)}" text-anchor="middle" font-family="DejaVu Sans Mono, monospace" font-weight="bold" font-size="1.5" fill="#262b32">${esc(t.text)}</text>`;
      const onLeft = tx < wMm * 0.35, onRight = tx > wMm * 0.65;
      return `<text x="${(onLeft ? tx + 0.9 : onRight ? tx - 0.9 : tx).toFixed(2)}" y="${(ty + 0.36).toFixed(2)}" text-anchor="${onLeft ? "start" : onRight ? "end" : "middle"}" font-family="DejaVu Sans Mono, monospace" font-weight="bold" font-size="1.05" fill="#f2f5f8">${esc(t.text.split("/")[0].replace(/~$/, ""))}</text>`;
    }),
    "</svg>",
  ];
  const svgText = parts.join("\n");
  return { title: path.basename(modPath, ".kicad_mod"), author: "Espressif Systems", artW: wMm, artH: hMm, artPins, svg: parseBreadboardSvg(svgText), svgText };
}

// ============================================================================
// PCB color, tall solids, and screen glass detection
// ============================================================================
const r2 = n => Math.round(n * 100) / 100;
const hexToRgb = hex => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
const rgbLuma = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

function detectPcbColor(svg, artW, artH) {
  const totalArea = artW * artH, cands = [];
  for (const r of svg.rects) {
    if (!r.fill) continue;
    const area = r.w * r.h;
    if (area < totalArea * 0.35 || area > totalArea * 1.15) continue;
    const [cr, cg, cb] = hexToRgb(r.fill), luma = rgbLuma(cr, cg, cb), mx = Math.max(cr, cg, cb), mn = Math.min(cr, cg, cb);
    if (luma > 235 || (mx - mn <= 12 && luma >= 65 && luma <= 220 && area < totalArea * 0.85)) continue;
    const sat = mx === 0 ? 0 : (mx - mn) / mx;
    cands.push({ fill: r.fill, score: (/board|pcb|substrate|base/i.test(`${r.id} ${r.groupIds.join(" ")}`) ? 10 : 0) + (area / totalArea) * 2 + sat * 0.5 });
  }
  return cands.sort((a, b) => b.score - a.score)[0]?.fill ?? "#1c2026";
}

function transformPolyToShelf(pts, artW, artH, rotDeg, scale, tx, ty) {
  return pts.map(([x, y]) => { const [u, v] = rotateArtPoint(x, y, artW, artH, rotDeg); return [r2(scale * u + tx), r2(scale * v + ty)]; });
}
function transformRectToShelf(rect, artW, artH, rotDeg, scale, tx, ty) {
  const pts = transformPolyToShelf([[rect.x0, rect.y0], [rect.x0 + rect.w, rect.y0], [rect.x0 + rect.w, rect.y0 + rect.h], [rect.x0, rect.y0 + rect.h]], artW, artH, rotDeg, scale, tx, ty);
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const x0 = Math.min(...xs), y0 = Math.min(...ys);
  return [r2(x0), r2(y0), r2(Math.max(...xs) - x0), r2(Math.max(...ys) - y0)];
}
const isDarkGlassColor = hex => { if (!hex) return false; const [r, g, b] = hexToRgb(hex); return rgbLuma(r, g, b) <= 52 && Math.max(r, g, b) - Math.min(r, g, b) <= 35; };
const isLcdGlassColor = hex => { if (!hex) return false; const [r, g, b] = hexToRgb(hex); return (g > r + 15 && g > b + 10 && g >= 70 && g <= 190) || (b > r + 30 && b > g + 15 && b >= 110 && b <= 220); };
const isMetallicColor = hex => { if (!hex) return false; const [r, g, b] = hexToRgb(hex), l = rgbLuma(r, g, b); return l >= 145 && l <= 232 && Math.max(r, g, b) - Math.min(r, g, b) <= 22; };
function rectsOverlap(a, b) {
  const ix0 = Math.max(a[0], b[0]), iy0 = Math.max(a[1], b[1]), ix1 = Math.min(a[0] + a[2], b[0] + b[2]), iy1 = Math.min(a[1] + a[3], b[1] + b[3]);
  const minArea = Math.min(a[2] * a[3], b[2] * b[3]);
  return ix1 > ix0 && iy1 > iy0 && minArea > 0 ? ((ix1 - ix0) * (iy1 - iy0)) / minArea : 0;
}

function extractSolidsFromSvg(svg, align, shelfEntry) {
  const { rotDeg, scale, tx, ty, sizeMm, originMm } = align;
  const [bw, bl] = sizeMm;
  const [bx0, by0] = originMm;
  const boardArea = bw * bl;
  const isDisplay = shelfEntry.kind === "display" || /oled|tft|lcd|display|screen/i.test(shelfEntry.name);
  const solids = [];
  let screen = null;

  if (isDisplay) {
    const isCharLcd = /lcd|16x2|1602|2004/i.test(shelfEntry.name);
    const glassCands = [];
    for (const r of svg.rects) {
      if (!r.fill || r.corners) continue;
      const sr = transformRectToShelf(r, svg.wMm, svg.hMm, rotDeg, scale, tx, ty);
      const area = sr[2] * sr[3];
      if (area < boardArea * 0.16 || area > boardArea * 0.88) continue;
      const named = /screen|display|glass|oled|tft|lcd|panel/i.test(`${r.id} ${r.groupIds.join(" ")}`);
      const darkOk = isDarkGlassColor(r.fill);
      const lcdOk = isCharLcd && isLcdGlassColor(r.fill);
      if (!darkOk && !lcdOk && !named) continue;
      if (sr[0] < bx0 - 1 || sr[1] < by0 - 1 || sr[0] + sr[2] > bx0 + bw + 1 || sr[1] + sr[3] > by0 + bl + 1) continue;
      glassCands.push({ rect: sr, score: (named ? 10 : 0) + (lcdOk ? 4 : 0) + (darkOk ? 3 : 0) + area / boardArea });
    }
    if (glassCands.length > 0) {
      glassCands.sort((a, b) => b.score - a.score);
      const best = glassCands[0];
      const h = isCharLcd ? 3.2 : 1.4;
      solids.push({ kind: "screen", rect: best.rect, h, color: "#15191f" });
      const padX = r2(best.rect[2] * 0.05), padY = r2(best.rect[3] * 0.08);
      screen = {
        rect: [r2(best.rect[0] + padX), r2(best.rect[1] + padY), r2(best.rect[2] - padX * 2), r2(best.rect[3] - padY * 2)],
        z_mm: r2(1.6 + h),
      };
    }
  }

  if (/hc-?sr04|ultrasonic/i.test(shelfEntry.name)) {
    const bigCircles = svg.circles
      .filter(c => c.r >= 5.5 && c.r <= 11)
      .map(c => {
        const [u, v] = rotateArtPoint(c.cx, c.cy, svg.wMm, svg.hMm, rotDeg);
        return { cx: scale * u + tx, cy: scale * v + ty, r: scale * c.r };
      })
      .sort((a, b) => b.r - a.r);
    const picked = [];
    for (const c of bigCircles) {
      if (picked.some(p => Math.hypot(p.cx - c.cx, p.cy - c.cy) < p.r)) continue;
      picked.push(c);
      solids.push({ kind: "sensor", rect: [r2(c.cx - c.r), r2(c.cy - c.r), r2(c.r * 2), r2(c.r * 2)], h: 11.5, color: "#bfc6ce", round: true });
    }
  }

  const compCands = [];
  for (const r of svg.rects) {
    const sr = transformRectToShelf(r, svg.wMm, svg.hMm, rotDeg, scale, tx, ty);
    const poly = r.corners ? transformPolyToShelf(r.corners, svg.wMm, svg.hMm, rotDeg, scale, tx, ty) : undefined;
    const area = sr[2] * sr[3];
    if (area < 6 || area > boardArea * 0.55) continue;
    const tag = `${r.id} ${r.groupIds.join(" ")}`;
    const nearEdge = sr[0] <= bx0 + 2.5 || sr[1] <= by0 + 2.5 || sr[0] + sr[2] >= bx0 + bw - 2.5 || sr[1] + sr[3] >= by0 + bl - 2.5;

    if (/usb/i.test(tag) || (nearEdge && isMetallicColor(r.fill) && Math.min(sr[2], sr[3]) >= 4.0 && Math.max(sr[2], sr[3]) <= 12.5)) {
      compCands.push({ kind: "usb", rect: sr, poly, h: 3.2, color: "#c2c8cf", pri: 10 });
    } else if (/rf-can|shield|wroom|mini-1|esp-12|radio/i.test(tag) || (isMetallicColor(r.fill) && sr[2] >= 9.5 && sr[3] >= 9.5 && area <= boardArea * 0.45)) {
      compCands.push({ kind: "can", rect: sr, poly, h: 2.8, color: "#b8c0c8", pri: 9 });
    } else if (/btn|button|reset|boot/i.test(tag) && Math.max(sr[2], sr[3]) <= 6.5) {
      compCands.push({ kind: "button", rect: sr, poly, h: 1.8, color: "#c5cbd2", pri: 6 });
    } else if (!isDisplay && isDarkGlassColor(r.fill) && Math.min(sr[2], sr[3]) >= 3.0 && Math.max(sr[2], sr[3]) <= 14.0 && area <= boardArea * 0.28) {
      compCands.push({ kind: "chip", rect: sr, poly, h: 1.2, color: "#22262c", pri: 5 });
    }
  }
  compCands.sort((a, b) => b.pri - a.pri || (b.rect[2] * b.rect[3]) - (a.rect[2] * a.rect[3]));
  for (const c of compCands) {
    if (solids.length >= 8) break;
    if (solids.some(s => rectsOverlap(s.rect, c.rect) > 0.35)) continue;
    solids.push({ kind: c.kind, rect: c.rect, ...(c.poly ? { poly: c.poly } : {}), h: c.h, color: c.color });
  }
  return { solids, screen };
}

// ============================================================================
// Pure-Node RGBA pixel analysis: PCB outline, overhangs, side colors, 0.4mm edge check
// ============================================================================
function decodePngRgba(buf) {
  let pos = 8, w = 0, h = 0, ct = 6;
  const idats = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; }
    else if (type === "IDAT") idats.push(data);
    else if (type === "IEND") break;
  }
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : 4;
  const raw = zlib.inflateSync(Buffer.concat(idats));
  const stride = w * bpp;
  const out = Buffer.alloc(w * h * 4);
  const scan = Buffer.alloc(w * h * bpp);
  const paeth = (a, b, c) => {
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], s = y * (stride + 1) + 1, d = y * stride;
    for (let x = 0; x < stride; x++) {
      const cur = raw[s + x], l = x >= bpp ? scan[d + x - bpp] : 0, u = y > 0 ? scan[d - stride + x] : 0, ul = x >= bpp && y > 0 ? scan[d - stride + x - bpp] : 0;
      scan[d + x] = f === 1 ? (cur + l) & 255 : f === 2 ? (cur + u) & 255 : f === 3 ? (cur + ((l + u) >> 1)) & 255 : f === 4 ? (cur + paeth(l, u, ul)) & 255 : cur;
    }
    for (let x = 0; x < w; x++) {
      const si = d + x * bpp, di = (y * w + x) * 4;
      out[di] = scan[si]; out[di + 1] = scan[si + 1]; out[di + 2] = scan[si + 2]; out[di + 3] = bpp === 4 ? scan[si + 3] : 255;
    }
  }
  return { w, h, data: out };
}

function rdpSimplify(pts, eps) {
  if (pts.length <= 4) return pts;
  const sqDist = (p, a, b) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    if (l2 < 1e-9) return Math.hypot(p[0] - a[0], p[1] - a[1]);
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
    return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
  };
  const rec = (arr) => {
    let maxD = 0, idx = 0;
    for (let i = 1; i < arr.length - 1; i++) {
      const d = sqDist(arr[i], arr[0], arr[arr.length - 1]);
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > eps) return [...rec(arr.slice(0, idx + 1)).slice(0, -1), ...rec(arr.slice(idx))];
    return [arr[0], arr[arr.length - 1]];
  };
  // Simplify open loop starting at top-left vertex, then drop closing duplicate
  const closed = [...pts, pts[0]];
  const simp = rec(closed).slice(0, -1);
  return simp.length >= 3 ? simp : pts.slice(0, 4);
}

/**
 * Derive true PCB board outline polygon (excluding protruding USB plugs, narrow antennas,
 * and bare header legs) directly from the rotated RGBA pixel alpha channel.
 */
function extractPcbOutlineFromRgba(img, originMm, sizeMm) {
  const { w, h, data } = img;
  const [ox, oy] = originMm;
  const [bw, bl] = sizeMm;
  const alphaAt = (x, y) => data[(y * w + x) * 4 + 3] >= 128;

  const rowL = new Int32Array(h).fill(-1), rowR = new Int32Array(h).fill(-1), rowCnt = new Int32Array(h);
  const colCnt = new Int32Array(w);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!alphaAt(x, y)) continue;
      if (rowL[y] < 0) rowL[y] = x;
      rowR[y] = x;
      rowCnt[y]++;
      colCnt[x]++;
    }
  }
  const nonZeroR = [...rowCnt].filter(c => c > 0).sort((a, b) => a - b);
  const nonZeroC = [...colCnt].filter(c => c > 0).sort((a, b) => a - b);
  if (nonZeroR.length < 4 || nonZeroC.length < 4) {
    return { outline: [[ox, oy], [r2(ox + bw), oy], [r2(ox + bw), r2(oy + bl)], [ox, r2(oy + bl)]], pcbSizeMm: sizeMm, pcbBoxPx: [0, 0, w - 1, h - 1] };
  }
  const wRef = nonZeroR[Math.floor(nonZeroR.length * 0.75)];
  const hRef = nonZeroC[Math.floor(nonZeroC.length * 0.75)];

  // Core PCB band: rows & cols with >= 72% of reference opaque occupancy
  let y0 = 0; while (y0 < h && rowCnt[y0] < wRef * 0.72) y0++;
  let y1 = h - 1; while (y1 > y0 && rowCnt[y1] < wRef * 0.72) y1--;
  let x0 = 0; while (x0 < w && colCnt[x0] < hRef * 0.72) x0++;
  let x1 = w - 1; while (x1 > x0 && colCnt[x1] < hRef * 0.72) x1--;

  // Allow smooth rounded corners up to 3.5 mm beyond core band ONLY if single contiguous wide span (>= 52% wRef)
  const maxCornerY = Math.min(Math.round((3.5 / bl) * h), Math.floor(h * 0.12));
  const isCornerRow = (y, prevSpan) => {
    if (y < 0 || y >= h || rowCnt[y] < wRef * 0.52) return false;
    const span = rowR[y] - rowL[y] + 1;
    // Must be contiguous (solid >= 85% of span) and taper smoothly (not a sharp step like a USB plug)
    return rowCnt[y] >= span * 0.85 && span <= prevSpan + 2 && prevSpan - span <= Math.max(8, w * 0.16) && rowL[y] >= x0 - 2 && rowR[y] <= x1 + 2;
  };
  let prevTop = rowR[y0] - rowL[y0] + 1;
  for (let k = 0; k < maxCornerY && isCornerRow(y0 - 1, prevTop); k++) { y0--; prevTop = rowR[y0] - rowL[y0] + 1; }
  let prevBot = rowR[y1] - rowL[y1] + 1;
  for (let k = 0; k < maxCornerY && isCornerRow(y1 + 1, prevBot); k++) { y1++; prevBot = rowR[y1] - rowL[y1] + 1; }

  // Trace clamped left & right perimeter across [y0..y1]
  const toMm = (px, py) => [r2(ox + (px / w) * bw), r2(oy + (py / h) * bl)];
  const rightPts = [], leftPts = [];
  for (let y = y0; y <= y1; y++) {
    const lx = rowL[y] < 0 ? x0 : Math.max(x0, Math.min(x1, rowL[y]));
    const rx = rowR[y] < 0 ? x1 : Math.max(x0, Math.min(x1, rowR[y]));
    rightPts.push(toMm(rx + 1, y + (y === y1 ? 1 : 0)));
    leftPts.push(toMm(lx, y + (y === y1 ? 1 : 0)));
  }
  leftPts.reverse();
  const rawPoly = [...rightPts, ...leftPts];
  const outline = rdpSimplify(rawPoly, 0.25);

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [px, py] of outline) {
    if (px < minX) minX = px; if (px > maxX) maxX = px;
    if (py < minY) minY = py; if (py > maxY) maxY = py;
  }
  return {
    outline,
    pcbSizeMm: [r2(maxX - minX), r2(maxY - minY)],
    pcbBoxPx: [x0, y0, x1, y1],
  };
}

/** Detect protruding solid components outside the PCB slab (e.g. Nano mini-USB plug, C3 antenna), ignoring bare pins. */
function detectOverhangSolids(img, pcbBoxPx, originMm, sizeMm) {
  const { w, h, data } = img;
  const [x0, y0, x1, y1] = pcbBoxPx;
  const [ox, oy] = originMm, [bw, bl] = sizeMm;
  const mmPerPxX = bw / w, mmPerPxY = bl / h;
  const bands = [
    [0, 0, w, y0],         // top overhang
    [0, y1 + 1, w, h],     // bottom overhang
    [0, y0, x0, y1 + 1],   // left overhang
    [x1 + 1, y0, w, y1 + 1], // right overhang
  ];
  const out = [];
  for (const [bx0, by0, bx1, by1] of bands) {
    if (bx1 - bx0 < 3 || by1 - by0 < 3) continue;
    // Find contiguous bounding box of opaque pixels in this overhang band
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, cnt = 0;
    for (let y = by0; y < by1; y++) {
      for (let x = bx0; x < bx1; x++) {
        if (data[(y * w + x) * 4 + 3] < 128) continue;
        cnt++;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
    if (cnt < 20) continue;
    const sw = (maxX - minX + 1) * mmPerPxX;
    const sl = (maxY - minY + 1) * mmPerPxY;
    const fillRatio = cnt / ((maxX - minX + 1) * (maxY - minY + 1));
    // Skip disconnected bare header legs (low fill ratio or narrow pins)
    if (fillRatio < 0.55 || sw < 4.0 || sl < 1.0) continue;
    // Extend slightly into PCB so plug/antenna connects seamlessly onto the board
    const rx0 = r2(ox + minX * mmPerPxX);
    const ry0 = r2(oy + minY * mmPerPxY);
    out.push({ kind: "usb", rect: [rx0, ry0, r2(sw), r2(sl)], h: 3.2, color: "#9aa0a8", isOverhang: true });
  }
  return out;
}

function solidPolygon(solid) {
  if (solid.poly && solid.poly.length >= 3) return solid.poly;
  const [x0, y0, w, l] = solid.rect;
  if (solid.round) {
    const cx = x0 + w / 2, cy = y0 + l / 2, rx = w / 2, ry = l / 2;
    return Array.from({ length: 32 }, (_, i) => {
      const a = (i / 32) * Math.PI * 2;
      return [cx + Math.cos(a) * rx, cy + Math.sin(a) * ry];
    });
  }
  return [[x0, y0], [x0 + w, y0], [x0 + w, y0 + l], [x0, y0 + l]];
}

const rgbDist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const toHexRgb = (r, g, b) =>
  `#${[r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`;

function modeBucketColor(samples, step = 8) {
  if (samples.length === 0) return null;
  const buckets = new Map();
  for (const [r, g, b] of samples) {
    const qr = Math.floor(r / step), qg = Math.floor(g / step), qb = Math.floor(b / step);
    const key = `${qr},${qg},${qb}`;
    let acc = buckets.get(key);
    if (!acc) { acc = { qr, qg, qb, r: 0, g: 0, b: 0, n: 0 }; buckets.set(key, acc); }
    acc.r += r; acc.g += g; acc.b += b; acc.n++;
  }
  // 3x3x3 neighbour-sum cluster vote so values near a bucket boundary (e.g. 176) never split a dominant colour
  let best = null, bestScore = -1;
  for (const acc of buckets.values()) {
    let sc = 0;
    for (let dr = -1; dr <= 1; dr++) for (let dg = -1; dg <= 1; dg++) for (let db = -1; db <= 1; db++) {
      const nb = buckets.get(`${acc.qr + dr},${acc.qg + dg},${acc.qb + db}`);
      if (nb) sc += nb.n;
    }
    if (sc > bestScore || (sc === bestScore && acc.n > (best?.n ?? -1))) { bestScore = sc; best = acc; }
  }
  if (!best) return null;
  let sr = 0, sg = 0, sb = 0, sn = 0;
  for (let dr = -1; dr <= 1; dr++) for (let dg = -1; dg <= 1; dg++) for (let db = -1; db <= 1; db++) {
    const nb = buckets.get(`${best.qr + dr},${best.qg + dg},${best.qb + db}`);
    if (nb) { sr += nb.r; sg += nb.g; sb += nb.b; sn += nb.n; }
  }
  return sn > 0 ? toHexRgb(sr / sn, sg / sn, sb / sn) : null;
}

/**
 * Sample the most common colour along the PCB outline just inside the edge.
 * Uses quantized RGB mode so gold pads, white silkscreen, or black holes along the perimeter do not skew the slab edge.
 */
function sampleOutlineEdgeColor(outline, img, originMm, sizeMm, solids = []) {
  if (!outline || outline.length < 3) return null;
  const [ox, oy] = originMm, [bw, bl] = sizeMm;
  const { w, h, data } = img;
  const pxPerMmX = w / bw, pxPerMmY = h / bl;
  const solidPolys = solids.map(solidPolygon);
  // In +y-down coords: CCW (area2 < 0) has inward normal to the right of edge (dy, -dx)? Verify directly per edge with pointInPolygon2D.
  const samples = [];
  for (let i = 0; i < outline.length; i++) {
    const [ax, ay] = outline[i], [bx, by] = outline[(i + 1) % outline.length];
    const edx = bx - ax, edy = by - ay, len = Math.hypot(edx, edy);
    if (len < 0.3) continue;
    let inx = -edy / len, iny = edx / len;
    const midX = (ax + bx) / 2, midY = (ay + by) / 2;
    if (!pointInPolygon2D(midX + inx * 0.2, midY + iny * 0.2, outline)) {
      inx = -inx; iny = -iny;
    }
    const steps = Math.max(2, Math.ceil(len / 0.3));
    for (let k = 1; k < steps; k++) {
      const t = k / steps;
      const ex = ax + edx * t, ey = ay + edy * t;
      for (const inset of [0.4, 0.7]) {
        const sx = ex + inx * inset, sy = ey + iny * inset;
        if (solidPolys.some(p => pointInPolygon2D(sx, sy, p))) continue;
        const px = Math.round((sx - ox) * pxPerMmX);
        const py = Math.round((sy - oy) * pxPerMmY);
        if (px < 0 || py < 0 || px >= w || py >= h) continue;
        const idx = (py * w + px) * 4;
        if (data[idx + 3] < 200) continue;
        samples.push([data[idx], data[idx + 1], data[idx + 2]]);
      }
    }
  }
  return modeBucketColor(samples, 8);
}

/** Sample the most common colour across the interior of the PCB outline for edge-vs-board comparison. */
function sampleBoardInteriorColor(outline, img, originMm, sizeMm) {
  if (!outline || outline.length < 3) return null;
  const [ox, oy] = originMm, [bw, bl] = sizeMm;
  const { w, h, data } = img;
  const samples = [];
  const stepX = Math.max(1, Math.floor(w / 48));
  const stepY = Math.max(1, Math.floor(h / 48));
  for (let py = stepY; py < h - stepY; py += stepY) {
    const my = oy + (py / h) * bl;
    for (let px = stepX; px < w - stepX; px += stepX) {
      const mx = ox + (px / w) * bw;
      if (!pointInPolygon2D(mx, my, outline)) continue;
      const idx = (py * w + px) * 4;
      if (data[idx + 3] < 200) continue;
      samples.push([data[idx], data[idx + 1], data[idx + 2]]);
    }
  }
  return modeBucketColor(samples, 8);
}

/** For every pin lying outside the PCB outline (> 0.2 mm), return [pinX, pinY, edgeX, edgeY] in mm. */
function computeOutsidePinLegs(pins, outline) {
  if (!outline || outline.length < 3) return [];
  const legs = [];
  for (const [dx, dy] of pins) {
    const px = dx * LOOK_PITCH_MM, py = dy * LOOK_PITCH_MM;
    if (pointInPolygon2D(px, py, outline)) continue;
    const { dist, pt } = nearestPointOnPolygon2D(px, py, outline);
    if (dist > 0.2) legs.push([r2(px), r2(py), r2(pt[0]), r2(pt[1])]);
  }
  return legs;
}

/** Sample mean RGB just inside a solid's perimeter in the picture, slightly darkened for side walls. */
function sampleSolidSideColor(solid, img, originMm, sizeMm) {
  const poly = solidPolygon(solid);
  const cx = poly.reduce((a, p) => a + p[0], 0) / poly.length;
  const cy = poly.reduce((a, p) => a + p[1], 0) / poly.length;
  const [ox, oy] = originMm, [bw, bl] = sizeMm;
  const { w, h, data } = img;
  let rSum = 0, gSum = 0, bSum = 0, n = 0;

  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.max(2, Math.ceil(len / 0.5));
    for (let k = 1; k < steps; k++) {
      const t = k / steps;
      const ex = a[0] + (b[0] - a[0]) * t, ey = a[1] + (b[1] - a[1]) * t;
      const dx = cx - ex, dy = cy - ey, d = Math.hypot(dx, dy) || 1;
      const inset = Math.min(0.35, d * 0.4);
      const sx = ex + (dx / d) * inset, sy = ey + (dy / d) * inset;
      const px = Math.max(0, Math.min(w - 1, Math.round(((sx - ox) / bw) * (w - 1))));
      const py = Math.max(0, Math.min(h - 1, Math.round(((sy - oy) / bl) * (h - 1))));
      const idx = (py * w + px) * 4;
      if (data[idx + 3] < 128) continue;
      rSum += data[idx]; gSum += data[idx + 1]; bSum += data[idx + 2]; n++;
    }
  }
  if (n === 0) return solid.color;
  const dark = 0.8;
  const hex = (v) => Math.max(0, Math.min(255, Math.round((v / n) * dark))).toString(16).padStart(2, "0");
  return `#${hex(rSum)}${hex(gSum)}${hex(bSum)}`;
}

/**
 * Automatic picture-edge verification: every edge of a solid must fall within 0.4 mm
 * of a strong colour or alpha edge in the rendered picture. Returns true if valid.
 */
function verifySolidEdges(solid, img, originMm, sizeMm) {
  const poly = solidPolygon(solid);
  const [ox, oy] = originMm, [bw, bl] = sizeMm;
  const { w, h, data } = img;
  const pxPerMmX = w / bw, pxPerMmY = h / bl;
  const samplePx = (mmX, mmY) => {
    const px = Math.round((mmX - ox) * pxPerMmX);
    const py = Math.round((mmY - oy) * pxPerMmY);
    if (px < 0 || py < 0 || px >= w || py >= h) return [0, 0, 0, 0];
    const i = (py * w + px) * 4;
    return [data[i], data[i + 1], data[i + 2], data[i + 3]];
  };

  let totalHits = 0, totalSamples = 0, goodEdges = 0;
  const minEdgeCount = poly.length;

  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const edx = b[0] - a[0], edy = b[1] - a[1], len = Math.hypot(edx, edy);
    if (len < 0.8) { goodEdges++; continue; }
    const nx = -edy / len, ny = edx / len;
    const steps = Math.max(3, Math.floor(len / 0.45));
    let edgeHits = 0, edgeSamples = 0;

    for (let k = 1; k < steps; k++) {
      const t = k / steps;
      const mx = a[0] + edx * t, my = a[1] + edy * t;
      let bestGrad = 0;
      // Search +-0.4 mm perpendicular to the edge in 0.1 mm steps
      for (let off = -0.4; off <= 0.401; off += 0.1) {
        const p1 = samplePx(mx + nx * (off - 0.22), my + ny * (off - 0.22));
        const p2 = samplePx(mx + nx * (off + 0.22), my + ny * (off + 0.22));
        const aDiff = Math.abs(p1[3] - p2[3]);
        const cDiff = (p1[3] >= 128 && p2[3] >= 128)
          ? Math.hypot(p1[0] - p2[0], p1[1] - p2[1], p1[2] - p2[2])
          : aDiff * 0.9;
        if (cDiff > bestGrad) bestGrad = cDiff;
      }
      edgeSamples++;
      totalSamples++;
      if (bestGrad >= 36) { edgeHits++; totalHits++; }
    }
    if (edgeSamples === 0 || edgeHits / edgeSamples >= 0.55) goodEdges++;
  }

  if (totalSamples === 0) return false;
  // Every edge of a 4-sided solid (or >= 80% of edges for 16-gon round solids) must match a strong edge within 0.4 mm
  const edgeRatio = goodEdges / minEdgeCount;
  const needEdgeRatio = poly.length <= 4 ? 1.0 : 0.8;
  return edgeRatio >= needEdgeRatio && totalHits / totalSamples >= 0.68;
}

// ============================================================================
// Rasteriser: rsvg-convert -> magick (rotate + PNG for pixel analysis + WebP)
// ============================================================================
async function rasteriseSvgToWebp(svgText, align, outWebpPath, tmpDir) {
  const [sizeW, sizeL] = align.sizeMm;
  const longMm = Math.max(sizeW, sizeL);
  const effPxPerMm = Math.min(PX_PER_MM, MAX_LONG_PX / longMm);
  const targetW = Math.max(16, Math.min(MAX_LONG_PX, Math.round(sizeW * effPxPerMm)));
  const targetH = Math.max(16, Math.min(MAX_LONG_PX, Math.round(sizeL * effPxPerMm)));
  const rawW = align.rotDeg === 90 || align.rotDeg === 270 ? targetH : targetW;
  const rawH = align.rotDeg === 90 || align.rotDeg === 270 ? targetW : targetH;

  const base = path.basename(outWebpPath, ".webp");
  const tmpSvg = path.join(tmpDir, `${base}.svg`);
  const tmpPng = path.join(tmpDir, `${base}.png`);
  const tmpRotPng = path.join(tmpDir, `${base}-rot.png`);
  fs.writeFileSync(tmpSvg, svgText, "utf8");

  await execFileAsync("rsvg-convert", ["-w", String(rawW), "-h", String(rawH), "-f", "png", "-o", tmpPng, tmpSvg], { timeout: 30_000 });
  const rotArgs = [tmpPng];
  if (align.rotDeg !== 0) rotArgs.push("-rotate", String(align.rotDeg));
  rotArgs.push("-resize", `${targetW}x${targetH}!`, "PNG32:" + tmpRotPng);
  await execFileAsync("magick", rotArgs, { timeout: 30_000 });
  await execFileAsync("magick", [tmpRotPng, "-quality", "74", "-define", "webp:method=6", outWebpPath], { timeout: 30_000 });

  const img = decodePngRgba(fs.readFileSync(tmpRotPng));
  const bytes = fs.statSync(outWebpPath).size;
  return { px: [targetW, targetH], bytes, img };
}

function readWebpDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 30 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP") {
    return null;
  }
  const chunk = buf.toString("ascii", 12, 16);
  if (chunk === "VP8X" && buf.length >= 30) {
    const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return [w, h];
  }
  if (chunk === "VP8 " && buf.length >= 30) {
    const w = buf.readUInt16LE(26) & 0x3fff;
    const h = buf.readUInt16LE(28) & 0x3fff;
    return [w, h];
  }
  if (chunk === "VP8L" && buf.length >= 25) {
    const bits = buf.readUInt32LE(21);
    const w = (bits & 0x3fff) + 1;
    const h = ((bits >> 14) & 0x3fff) + 1;
    return [w, h];
  }
  return null;
}

// ============================================================================
// Source indexing & matching
// ============================================================================
function slugify(s) {
  return s
    .toLowerCase()
    .replace(/^(adafruit|potentiometer|terminalblock|pinheader|pinsocket|batteryholder|converter|display|relay|fuse|buzzer)[_-]+/i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function loadLocalFritzingCoreIndex() {
  const root = path.join(VENDOR_ROOT, "fritzing-parts");
  const items = [];
  for (const sub of ["core", "contrib"]) {
    const dir = path.join(root, sub);
    if (!fs.existsSync(dir)) continue;
    for (const fn of fs.readdirSync(dir).sort()) {
      if (!fn.endsWith(".fzp")) continue;
      const fzpPath = path.join(dir, fn);
      const stem = fn.slice(0, -4);
      items.push({
        sub,
        fn,
        stem,
        slug: slugify(stem),
        fzpPath,
        svgDir: path.join(root, "svg", sub),
      });
    }
  }
  return items;
}

function loadFzpFromCoreItem(item) {
  const fzpText = fs.readFileSync(item.fzpPath, "utf8");
  const fzp = parseFzp(fzpText);
  if (!fzp.bbImage) return null;
  const svgPath = path.join(item.svgDir, fzp.bbImage);
  if (!fs.existsSync(svgPath)) return null;
  const svgText = fs.readFileSync(svgPath, "utf8");
  return extractFritzingArt(fzpText, svgText);
}

function loadFzpzArt(fzpzPath, opts = {}) {
  let entries = readZipEntries(fs.readFileSync(fzpzPath));
  // Unwrap zip-inside-zip (e.g. Raspberry Pi official RP-*.zip containing *.fzpz)
  if (![...entries.keys()].some(k => k.endsWith(".fzp"))) {
    const inner = [...entries.entries()].find(([k]) => k.endsWith(".fzpz"));
    if (inner) entries = readZipEntries(inner[1]);
  }
  let fzpText = null, svgText = null;
  for (const [name, buf] of entries) {
    if (name.endsWith(".fzp") && !fzpText) fzpText = buf.toString("utf8");
    if (/breadboard.*\.svg$/i.test(name) && !svgText) svgText = buf.toString("utf8");
  }
  if (!fzpText || !svgText) return null;
  return extractFritzingArt(fzpText, svgText, opts);
}

async function ensurePinnedExternal() {
  fs.mkdirSync(EXTERNAL_CACHE, { recursive: true });
  for (const [localName, info] of Object.entries(PINNED_EXTERNAL)) {
    const dest = path.join(EXTERNAL_CACHE, localName);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 50) continue;
    const url = info.directUrl ?? `https://raw.githubusercontent.com/${info.repo}/${info.commit}/${info.rel}`;
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`Failed to fetch ${url}: ${resp.status}`);
    fs.writeFileSync(dest, Buffer.from(await resp.arrayBuffer()));
  }
}

function buildCuratedCandidates(coreIndex, extra = {}) {
  const coreByFn = new Map(coreIndex.map(it => [it.fn, it]));
  const adafruitParts = path.join(VENDOR_ROOT, "adafruit-fritzing", "parts");
  const seeedXiao = path.join(VENDOR_ROOT, "seeed-fritzing", "XIAO Boards");
  const elegooBin = path.join(VENDOR_ROOT, "elegoo-fritzing", "bin");
  const mgesteiro = path.join(VENDOR_ROOT, "mgesteiro-fritzing");
  const wokwiSrc = path.join(VENDOR_ROOT, "wokwi-elements", "src");

  const coreCand = (fn) => {
    const it = coreByFn.get(fn);
    return it ? { tier: 1, source: `fritzing-parts/${it.sub}/${fn}`, licence: "CC BY-SA 3.0", url: "https://github.com/fritzing/fritzing-parts", load: () => loadFzpFromCoreItem(it) } : null;
  };
  const fzpzCand = (tier, fullPath, source, licence, url, opts = {}) =>
    fs.existsSync(fullPath) ? { tier, source, licence, url, authorFallback: opts.author, load: () => loadFzpzArt(fullPath, opts) } : null;
  const extFzpz = (key, opts = {}) => {
    const info = PINNED_EXTERNAL[key];
    const source = info.source ?? `${info.repo}@${info.commit.slice(0, 7)}:${info.rel}`;
    return fzpzCand(3, path.join(EXTERNAL_CACHE, key), source, info.licence, info.url, { author: info.author, ...opts });
  };
  const pairCand = (tier, fzpPath, svgPath, source, licence, url, opts = {}) =>
    fs.existsSync(fzpPath) && fs.existsSync(svgPath)
      ? { tier, source, licence, url, authorFallback: opts.author, load: () => extractFritzingArt(fs.readFileSync(fzpPath, "utf8"), fs.readFileSync(svgPath, "utf8"), opts) }
      : null;
  const wokwiCand = (tsFile) => {
    const full = path.join(wokwiSrc, tsFile);
    return fs.existsSync(full) ? { tier: 2, source: `wokwi-elements/src/${tsFile}`, licence: "MIT", url: "https://github.com/wokwi/wokwi-elements", authorFallback: "Uri Shaked (Wokwi)", load: () => extractWokwiArt(full) } : null;
  };
  const espressifModCand = (id, cacheName) => {
    const info = PINNED_EXTERNAL[cacheName], full = path.join(EXTERNAL_CACHE, cacheName);
    return fs.existsSync(full) ? { tier: 3, source: `${info.repo}@${info.commit.slice(0, 7)}:${info.rel}`, licence: info.licence, url: info.url, authorFallback: info.author, load: () => extractEspressifKicadModArt(full, extra[id]?.outline_layers) } : null;
  };
  const seeedCand = (fn) => fzpzCand(1, path.join(seeedXiao, fn), `seeed-fritzing/XIAO Boards/${fn}`, "CC BY-SA 4.0", "https://github.com/Seeed-Studio/fritzing_parts", { author: "Seeed Studio" });

  return {
    "pw-pro-mini": [coreCand("Arduino-Pro-Mini-v13-a4+5.fzp"), coreCand("Arduino-Pro-Mini_5v-v14.fzp")].filter(Boolean),
    "pw-sparkfun-pro-mini": [coreCand("Arduino-Pro-Mini-v13-a4+5.fzp"), coreCand("Arduino-Pro-Mini_5v-v14.fzp")].filter(Boolean),
    "pw-arduino-uno": [coreCand("arduino_Uno_Rev3(fix).fzp"), wokwiCand("arduino-uno-element.ts")].filter(Boolean),
    "pw-esp32-devkit-v1": [wokwiCand("esp32-devkit-v1-element.ts")].filter(Boolean),
    "pw-esp32-devkitc": [espressifModCand("pw-esp32-devkitc", "espressif-ESP32-DevKitC.kicad_mod")].filter(Boolean),
    "pw-esp32-c6-devkitc-1": [espressifModCand("pw-esp32-c6-devkitc-1", "espressif-ESP32-C6-DevKitC-1.kicad_mod")].filter(Boolean),
    "pw-esp32-s2-devkitm-1": [espressifModCand("pw-esp32-s2-devkitm-1", "espressif-ESP32-S2-DevKitM.kicad_mod")].filter(Boolean),
    "pw-esp32-c3-devkitm-1": [extFzpz("mkjanke-esp32c3m1.fzpz")].filter(Boolean),
    "pw-esp32-s3-devkitc-1": [espressifModCand("pw-esp32-s3-devkitc-1", "espressif-ESP32-S3-DevKitC.kicad_mod")].filter(Boolean),
    "pw-esp32-c3-devkitc-02": [espressifModCand("pw-esp32-c3-devkitc-02", "espressif-ESP32-C3-DevKitC-02.kicad_mod")].filter(Boolean),
    // Upstream Raspberry Pi FZP typo: connector25 description says "CP20/I2C SDA" instead of "GP20"
    "pw-rpi-pico": [extFzpz("rpi-pico-r3.fzpz", { pinNameOverrides: { connector25: "GP20" } })].filter(Boolean),
    "pw-rpi-pico-w": [extFzpz("rpi-picow.fzpz", { pinNameOverrides: { connector25: "GP20" } })].filter(Boolean),
    "pw-rpi-pico-2": [extFzpz("rpi-pico-2.fzpz", { pinNameOverrides: { connector25: "GP20" } }), extFzpz("rpi-pico-r3.fzpz", { pinNameOverrides: { connector25: "GP20" } })].filter(Boolean),
    "pw-rpi-pico-2-w": [extFzpz("rpi-picow.fzpz", { pinNameOverrides: { connector25: "GP20" } })].filter(Boolean),
    "pw-seeed-xiao-esp32c3": [seeedCand("Seeed Studio XIAO ESP32C3.fzpz")].filter(Boolean),
    "pw-seeed-xiao-esp32s3": [seeedCand("Seeed Studio XIAO ESP32S3.fzpz")].filter(Boolean),
    "pw-seeed-xiao-esp32c6": [seeedCand("Seeed Studio XIAO ESP32C6.fzpz")].filter(Boolean),
    "pw-seeed-xiao-rp2040": [seeedCand("Seeed Studio XIAO RP2040.fzpz")].filter(Boolean),
    "pw-nodemcu-devkit-1-0": [extFzpz("squix78-nodemcu.fzpz"), coreCand("Amica_NodeMCU_DEVKIT_1.0.fzp")].filter(Boolean),
    "pw-wemos-d1-mini": [coreCand("WeMos-D1-mini-male-headers-above_fixed.fzp")].filter(Boolean),
    "pw-ssd1306-i2c-vcc-gnd": [extFzpz("squix78-ssd1306.fzpz", { pinNameOverrides: { connector4: "SDA" } })].filter(Boolean),
    "pw-ssd1306-i2c-gnd-vcc": [extFzpz("squix78-ssd1306.fzpz", { pinNameOverrides: { connector4: "SDA" } }), wokwiCand("ssd1306-element.ts")].filter(Boolean),
    "pw-mpu6050": [wokwiCand("mpu6050-element.ts"), coreCand("InvenSense_MPU6050.fzp")].filter(Boolean),
    "pw-dfplayer-mini": [coreCand("DFRobot-DFPlayer-Mini.fzp")].filter(Boolean),
    "pw-lcd-1602": [coreCand("lcd-GDM1602K.fzp"), wokwiCand("lcd1602-element.ts")].filter(Boolean),
    "pw-lcd-2004": [wokwiCand("lcd2004-element.ts")].filter(Boolean),
    "pw-dht22": [coreCand("DHT22_Humidity_and_Temperature_Sensor__5a66c01a9adead9b6c488a2653070fb3_C9.fzp"), wokwiCand("dht22-element.ts")].filter(Boolean),
    "pw-ds3231": [coreCand("rtc_ds3231_breakout.fzp")].filter(Boolean),
    "pw-ds3231-rtc": [coreCand("rtc_ds3231_breakout.fzp")].filter(Boolean),
    "pw-ky-040-encoder": [fzpzCand(1, path.join(mgesteiro, "rotary-encoder/rotary-encoder_Rt.fzpz"), "mgesteiro-fritzing/rotary-encoder/rotary-encoder_Rt.fzpz", "CC BY-SA 4.0", "https://github.com/mgesteiro/fritzing-parts"), wokwiCand("ky-040-element.ts")].filter(Boolean),
    "pw-hx711": [wokwiCand("hx711-element.ts")].filter(Boolean),
    "pw-hc-sr501": [pairCand(1, path.join(elegooBin, "part.PIR_D-SUN_HC-SR501_a40c8023c5d0e7a32de5fb810474cde6_15.fzp"), path.join(elegooBin, "svg.breadboard.PIR_D-SUN_HC-SR501_3cba48ca1f21583627cc3750079ed9d0_3_breadboard.svg"), "elegoo-fritzing/bin/part.PIR_D-SUN_HC-SR501", "MIT", "https://github.com/marcinwisniowski/ElegooFritzingBin"), wokwiCand("pir-motion-sensor-element.ts")].filter(Boolean),
    "pw-max7219-matrix": [pairCand(1, path.join(elegooBin, "part.8x8_LED_Matrix_MAX7219_51b9a6ce740cc4cd4350f7299c78f477_2.fzp"), path.join(elegooBin, "svg.breadboard.8x8_LED_Matrix_MAX7219_036cf9f0e8611c5f96f22a786e32091b_3_breadboard.svg"), "elegoo-fritzing/bin/part.8x8_LED_Matrix_MAX7219", "MIT", "https://github.com/marcinwisniowski/ElegooFritzingBin")].filter(Boolean),
    "pw-relay-module-1ch": [pairCand(1, path.join(elegooBin, "part.KY-019_ae98ead2539134cc4752193f7521911c_8.fzp"), path.join(elegooBin, "svg.breadboard.KY-019_6af047e3f45884c268096adf330d3325_2_breadboard.svg"), "elegoo-fritzing/bin/part.KY-019", "MIT", "https://github.com/marcinwisniowski/ElegooFritzingBin"), pairCand(3, path.join(EXTERNAL_CACHE, "mb-relay.fzp"), path.join(EXTERNAL_CACHE, "mb-relay-bb.svg"), `MakerBuddy/MakerBuddy-IoT-Kit-Fritzing-Parts@${PINNED_EXTERNAL["mb-relay.fzp"].commit.slice(0, 7)}:relay-module`, "CC BY-SA 4.0", "https://github.com/MakerBuddy/MakerBuddy-IoT-Kit-Fritzing-Parts", { author: "MakerBuddy" })].filter(Boolean),
    "pw-adafruit-tft-1-14": [fzpzCand(1, path.join(adafruitParts, "Adafruit Color Newxie TFT Display.fzpz"), "adafruit-fritzing/parts/Adafruit Color Newxie TFT Display.fzpz", "CC BY-SA 3.0", "https://github.com/adafruit/Fritzing-Library")].filter(Boolean),
  };
}

// ============================================================================
// Match fz-* and af-* entries back to their exact source files
// ============================================================================
function findCoreMatchesForFz(entry, coreIndex) {
  const idBody = entry.id.replace(/^fz-/, "").replace(/-\d+$/, "");
  const scored = [];
  for (const it of coreIndex) {
    let sc = 0;
    if (it.slug === idBody) sc += 100;
    else if (it.slug.startsWith(idBody) || idBody.startsWith(it.slug.slice(0, 18))) sc += 60;
    const nameSlug = slugify(entry.name);
    if (it.slug === nameSlug) sc += 80;
    else if (it.slug.includes(nameSlug.slice(0, 14)) || nameSlug.includes(it.slug.slice(0, 14))) sc += 30;
    if (sc > 0) scored.push({ it, sc });
  }
  scored.sort((a, b) => b.sc - a.sc);
  return scored.slice(0, 8).map(s => ({
    tier: 1,
    kind: "fritzing-core",
    source: `fritzing-parts/${s.it.sub}/${s.it.fn}`,
    licence: "CC BY-SA 3.0",
    url: "https://github.com/fritzing/fritzing-parts",
    load: () => loadFzpFromCoreItem(s.it),
  }));
}

function loadAdafruitFzpzIndex() {
  const dir = path.join(VENDOR_ROOT, "adafruit-fritzing", "parts");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter(fn => fn.endsWith(".fzpz"))
    .sort()
    .map(fn => {
      const stem = fn.slice(0, -5);
      return {
        fn,
        stem,
        fullPath: path.join(dir, fn),
        slug: slugify(stem),
        low: stem.toLowerCase(),
      };
    });
}

function findAdafruitMatchesForAf(entry, afIndex) {
  const idBody = entry.id.replace(/^af-/, "").replace(/-\d+$/, "");
  const nameLow = entry.name.toLowerCase();
  const nameSlug = slugify(entry.name);
  const sizeToks = nameLow.match(/\b\d+\.\d+\b|\b\d+x\d+\b/g) ?? [];
  const scored = [];
  for (const it of afIndex) {
    let sc = 0;
    if (it.low === nameLow) sc += 200;
    if (it.slug === nameSlug) sc += 150;
    if (it.slug.startsWith(idBody) && idBody.length >= 8) sc += 100;
    else if (idBody.length >= 10 && it.slug.includes(idBody.slice(0, 14))) sc += 50;
    // Penalize conflicting diagonal/resolution tokens (e.g. 0.96 vs 1.3 OLED)
    const itSizes = it.low.match(/\b\d+\.\d+\b|\b\d+x\d+\b/g) ?? [];
    for (const st of sizeToks) {
      if (it.low.includes(st)) sc += 80;
      else if (itSizes.length > 0) sc -= 120;
    }
    // Token overlap
    const toks = nameLow.split(/[^a-z0-9]+/).filter(t => t.length >= 3 && t !== "adafruit");
    let hits = 0;
    for (const t of toks) if (it.low.includes(t)) hits++;
    if (toks.length > 0 && hits === toks.length) sc += 60;
    else if (hits >= 2) sc += hits * 12;
    if (sc >= 50) scored.push({ it, sc });
  }
  scored.sort((a, b) => b.sc - a.sc || a.it.fn.length - b.it.fn.length);
  return scored.slice(0, 5).map(s => ({
    tier: 1,
    kind: "adafruit-fritzing",
    source: `adafruit-fritzing/parts/${s.it.fn}`,
    licence: "CC BY-SA 3.0",
    url: "https://github.com/adafruit/Fritzing-Library",
    authorFallback: "Adafruit Industries",
    load: () => loadFzpzArt(s.it.fullPath),
  }));
}

// ============================================================================
// Main build & --check
// ============================================================================
function applyExtraEntry(hit, raw, shelfById) {
  const { shift_mm: shift, outline_layers: _ol, ...fields } = raw;
  if (shift) {
    const [dx, dy] = shift;
    hit.origin_mm = [r2(hit.origin_mm[0] + dx), r2(hit.origin_mm[1] + dy)];
    if (hit.outline) hit.outline = hit.outline.map(([x, y]) => [r2(x + dx), r2(y + dy)]);
    for (const s of hit.solids ?? []) {
      s.rect = [r2(s.rect[0] + dx), r2(s.rect[1] + dy), s.rect[2], s.rect[3]];
      if (s.poly) s.poly = s.poly.map(([x, y]) => [r2(x + dx), r2(y + dy)]);
    }
    if (hit.screen) hit.screen = { ...hit.screen, rect: [r2(hit.screen.rect[0] + dx), r2(hit.screen.rect[1] + dy), hit.screen.rect[2], hit.screen.rect[3]] };
  }
  Object.assign(hit, fields);
  if (shift || fields.outline) {
    const pins = shelfById.get(hit.shelf_ids[0])?.pins;
    const legs = pins ? computeOutsidePinLegs(pins, hit.outline) : [];
    if (legs.length) hit.legs = legs; else delete hit.legs;
  }
}

async function runBuild(reportPath, onlyIds = null) {
  await ensurePinnedExternal();

  const shelf = JSON.parse(fs.readFileSync(SHELF_PATH, "utf8"));
  const shelfById = new Map(shelf.parts.map(p => [p.id, p]));
  const extra = fs.existsSync(EXTRA_PATH) ? JSON.parse(fs.readFileSync(EXTRA_PATH, "utf8")) : {};
  const coreIndex = loadLocalFritzingCoreIndex();
  const afIndex = loadAdafruitFzpzIndex();
  const curatedMap = buildCuratedCandidates(coreIndex, extra);

  const COVERAGE_IDS = new Set(
    "fz-arduino-nano3-fix fz-arduino-pro-mini-v13 pw-pro-mini pw-sparkfun-pro-mini pw-arduino-uno pw-esp32-devkit-v1 pw-esp32-devkitc pw-esp32-c3-devkitm-1 pw-esp32-s3-devkitc-1 pw-esp32-c3-devkitc-02 pw-esp32-c6-devkitc-1 pw-esp32-s2-devkitm-1 real-esp32-s3-supermini-hw747 pw-seeed-xiao-esp32c3 pw-seeed-xiao-esp32s3 pw-seeed-xiao-esp32c6 pw-seeed-xiao-rp2040 pw-rpi-pico pw-rpi-pico-w pw-rpi-pico-2 pw-rpi-pico-2-w pw-ssd1306-i2c-gnd-vcc pw-ssd1306-i2c-vcc-gnd af-adafruit-oled-mon-5 af-mono-0-96in-128x64-ol af-adafruit-oled-mon-2 pw-sh1106-oled pw-st7789-13 pw-adafruit-tft-1-14 fz-hc-sr04-bf8299a-002 fz-invensense-mpu6050 pw-mpu6050 af-adafruit-mpu6050 af-adafruit-bme280 fz-sparkfun-bme280-break pw-bme280 pw-tp4056-module fz-dfrobot-dfplayer-mini pw-dfplayer-mini pw-relay-module-1ch pw-nodemcu-devkit-1-0 pw-wemos-d1-mini".split(" "),
  );

  const kindOrder = { board: 0, display: 1, sensor: 2, module: 3, wireless: 4, audio: 5, power: 6, driver: 7, relay: 8 };
  const candidatesToEval = shelf.parts
    .filter(p => !p.step && (!onlyIds || onlyIds.has(p.id)))
    .sort((a, b) => {
      const pa = COVERAGE_IDS.has(a.id) ? 0 : a.id.startsWith("pw-") ? 1 : a.id.startsWith("fz-") ? 2 : 3;
      const pb = COVERAGE_IDS.has(b.id) ? 0 : b.id.startsWith("pw-") ? 1 : b.id.startsWith("fz-") ? 2 : 3;
      if (pa !== pb) return pa - pb;
      const ca = typeof a.common === "number" ? a.common : 9999;
      const cb = typeof b.common === "number" ? b.common : 9999;
      if (ca !== cb) return ca - cb;
      const ka = kindOrder[a.kind] ?? 20;
      const kb = kindOrder[b.kind] ?? 20;
      if (ka !== kb) return ka - kb;
      return a.id.localeCompare(b.id);
    });

  const accepted = [], rejected = [], pinFindings = [], guessContradictions = [], overhangs = [];
  const artCache = new Map();
  const loadArtCached = (cand) => {
    if (artCache.has(cand.source)) return artCache.get(cand.source);
    let art = null;
    try { art = cand.load(); } catch { art = null; }
    artCache.set(cand.source, art);
    return art;
  };

  for (const entry of candidatesToEval) {
    const cands = curatedMap[entry.id] ?? (entry.id.startsWith("fz-") ? findCoreMatchesForFz(entry, coreIndex) : entry.id.startsWith("af-") ? findAdafruitMatchesForAf(entry, afIndex) : []);
    if (!cands.length) continue;

    let winner = null;
    const triedFails = [];
    for (const cand of cands) {
      const art = loadArtCached(cand);
      if (!art || art.artPins.length < 2) { triedFails.push({ source: cand.source, reason: "could not parse breadboard SVG/connectors", disagreements: [] }); continue; }
      const res = alignArtToShelf(entry.pins, art.artPins, art.artW, art.artH);
      if (res.ok) {
        winner = { entry, cand, art, align: res };
        if (res.nameDiffs.length > 0 || res.orderDiff) pinFindings.push({ shelfId: entry.id, shelfName: entry.name, source: cand.source, accepted: true, orderDiff: res.orderDiff, nameDiffs: res.nameDiffs.slice(0, 12) });
        break;
      }
      triedFails.push({ source: cand.source, reason: res.reason, bestScale: res.bestScale, bestMaxErrMm: res.bestMaxErrMm, disagreements: res.disagreements });
      if (res.disagreements?.length) pinFindings.push({ shelfId: entry.id, shelfName: entry.name, source: cand.source, accepted: false, disagreements: res.disagreements });
    }

    if (winner) {
      const { art, align, cand } = winner;
      const { solids, screen } = extractSolidsFromSvg(art.svg, align, entry);
      accepted.push({ entry, cand, art, align, pcb: detectPcbColor(art.svg, art.artW, art.artH), solids, screen });
    } else if (triedFails.length) {
      const best = triedFails.find(f => f.disagreements.length) ?? triedFails.find(f => f.bestMaxErrMm !== undefined) ?? triedFails[0];
      rejected.push({ shelfId: entry.id, shelfName: entry.name, ...best });
    }
  }

  const grouped = [], groupKeyMap = new Map();
  for (const item of accepted) {
    const key = `${item.cand.source}|${item.align.rotDeg}|${item.align.originMm[0].toFixed(1)}|${item.align.originMm[1].toFixed(1)}|${item.align.sizeMm[0].toFixed(1)}|${item.align.sizeMm[1].toFixed(1)}`;
    let g = groupKeyMap.get(key);
    if (!g) { g = { ...item, shelfIds: [item.entry.id] }; groupKeyMap.set(key, g); grouped.push(g); }
    else { g.shelfIds.push(item.entry.id); if (!g.solids.length && item.solids.length) g.solids = item.solids; if (!g.screen && item.screen) g.screen = item.screen; }
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-looks-"));
  const rasterResults = new Array(grouped.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= grouped.length) return;
      const g = grouped[idx], lookId = g.entry.id.replace(/[^a-z0-9._-]+/gi, "-").toLowerCase(), tmpWebp = path.join(tmpDir, `${lookId}.webp`);
      try { rasterResults[idx] = { ok: true, lookId, tmpWebp, ...(await rasteriseSvgToWebp(g.art.svgText, g.align, tmpWebp, tmpDir)) }; }
      catch (err) { rasterResults[idx] = { ok: false, lookId, error: String(err) }; }
    }
  }));

  const finalLooks = [];
  const keptFiles = new Set();
  let totalBytes = 0;
  let droppedForBudget = 0;
  let solidsKept = 0;
  let solidsDropped = 0;
  const edgeBoardDiffs = [];
  const legLooks = [];

  for (let i = 0; i < grouped.length; i++) {
    const g = grouped[i];
    const rr = rasterResults[i];
    if (!rr || !rr.ok) {
      rejected.push({ shelfId: g.entry.id, shelfName: g.entry.name, source: g.cand.source, reason: `rasterise failed: ${rr?.error ?? "unknown"}` });
      continue;
    }
    if (totalBytes + rr.bytes > TARGET_BUDGET_BYTES) { droppedForBudget++; continue; }

    // Derive true PCB outline from alpha & capture solid overhangs (USB plugs, antennas)
    const { outline, pcbSizeMm, pcbBoxPx } = extractPcbOutlineFromRgba(rr.img, g.align.originMm, g.align.sizeMm);
    const overSolids = detectOverhangSolids(rr.img, pcbBoxPx, g.align.originMm, g.align.sizeMm);
    const candSolids = [...g.solids];
    for (const os of overSolids) {
      if (!candSolids.some(s => rectsOverlap(s.rect, os.rect) > 0.3)) candSolids.push(os);
    }

    // Verify every solid against picture edges (<= 0.4 mm) & sample side color from picture
    const verifiedSolids = [];
    for (const s of candSolids) {
      const clean = { kind: s.kind, rect: s.rect, ...(s.poly ? { poly: s.poly } : {}), h: s.h, color: s.color, ...(s.round ? { round: true } : {}) };
      if (verifySolidEdges(clean, rr.img, g.align.originMm, g.align.sizeMm)) {
        clean.color = sampleSolidSideColor(clean, rr.img, g.align.originMm, g.align.sizeMm);
        verifiedSolids.push(clean);
        solidsKept++;
      } else {
        solidsDropped++;
      }
    }

    const file = `${rr.lookId}.webp`;
    const destWebp = path.join(OUT_DIR, file);
    fs.copyFileSync(rr.tmpWebp, destWebp);
    keptFiles.add(file);
    totalBytes += rr.bytes;

    // Slab edge colour = most common colour along the outline just inside the edge (from the shipped WebP)
    const { stdout: webpRgba } = await execFileAsync("magick", [destWebp, "-depth", "8", "rgba:-"], { encoding: "buffer", maxBuffer: 8 * 1024 * 1024, timeout: 15_000 });
    const webpImg = { w: rr.px[0], h: rr.px[1], data: webpRgba };
    const edgeColor = sampleOutlineEdgeColor(outline, webpImg, g.align.originMm, g.align.sizeMm) ?? g.pcb;
    const boardColor = sampleBoardInteriorColor(outline, webpImg, g.align.originMm, g.align.sizeMm) ?? g.pcb;
    const ebDist = r2(rgbDist(hexToRgb(edgeColor), hexToRgb(boardColor)));
    if (ebDist >= 60) {
      edgeBoardDiffs.push({ id: rr.lookId, edge: edgeColor, board: boardColor, svgPcb: g.pcb, dist: ebDist });
    }

    // Header legs for every look where a pin lies outside the PCB outline
    const legs = computeOutsidePinLegs(g.entry.pins, outline);
    if (legs.length > 0) legLooks.push({ id: rr.lookId, legCount: legs.length, totalPins: g.entry.pins.length });

    // Compare guessed shelf body against true PCB outline (pcbSizeMm) & record overhangs separately
    const ow = r2(g.align.sizeMm[0] - pcbSizeMm[0]), ol = r2(g.align.sizeMm[1] - pcbSizeMm[1]);
    if (ow > 0.5 || ol > 0.5) {
      overhangs.push({ shelfId: g.entry.id, shelfName: g.entry.name, pcbSize: pcbSizeMm, artSize: g.align.sizeMm, overhang: [ow, ol] });
    }
    for (const sid of g.shelfIds) {
      const se = shelfById.get(sid);
      if (!se?.guess) continue;
      const dw = r2(pcbSizeMm[0] - se.body.w), dl = r2(pcbSizeMm[1] - se.body.l);
      if (dw > 0.5 || dl > 0.5) {
        guessContradictions.push({ shelfId: se.id, shelfName: se.name, shelfBody: [se.body.w, se.body.l], pcbSize: pcbSizeMm, artSize: g.align.sizeMm, diff: [dw, dl], source: g.cand.source });
      }
    }

    finalLooks.push({
      id: rr.lookId,
      file,
      size_mm: g.align.sizeMm,
      origin_mm: g.align.originMm,
      outline,
      pcb_size_mm: pcbSizeMm,
      ...(legs.length > 0 ? { legs } : {}),
      px: rr.px,
      pcb: edgeColor,
      thick_mm: 1.6,
      ...(verifiedSolids.length > 0 ? { solids: verifiedSolids } : {}),
      ...(g.screen ? { screen: g.screen } : {}),
      max_err_mm: g.align.maxErrMm,
      scale: g.align.scale,
      rot_deg: g.align.rotDeg,
      source: g.cand.source,
      ...(g.art.author || g.cand.authorFallback ? { author: g.art.author || g.cand.authorFallback } : {}),
      licence: g.cand.licence,
      url: g.cand.url,
      shelf_ids: g.shelfIds,
    });
  }

  if (onlyIds && fs.existsSync(INDEX_PATH)) {
    const builtIds = new Set(finalLooks.map(l => l.id));
    for (const prev of JSON.parse(fs.readFileSync(INDEX_PATH, "utf8")).looks ?? []) {
      if (builtIds.has(prev.id)) continue;
      finalLooks.push(prev);
      if (prev.file) { keptFiles.add(prev.file); totalBytes += fs.statSync(path.join(OUT_DIR, prev.file)).size; }
    }
  }

  // Move any stale unreferenced .webp files out of OUT_DIR to sandbox cache (same filesystem)
  const staleDir = path.join(EXTERNAL_CACHE, "stale-looks");
  for (const fn of fs.readdirSync(OUT_DIR)) {
    if (fn === "index.json" || keptFiles.has(fn)) continue;
    fs.mkdirSync(staleDir, { recursive: true });
    fs.renameSync(path.join(OUT_DIR, fn), path.join(staleDir, fn));
  }

  // Apply hand-maintained overlays from tools/looks-extra.json last so edits survive regenerate
  for (const [id, raw] of Object.entries(extra)) {
    if (onlyIds && !onlyIds.has(id)) continue;
    const hit = finalLooks.find(l => l.id === id);
    if (hit) applyExtraEntry(hit, raw, shelfById);
    else finalLooks.push({ id, ...raw });
  }

  // Sort looks deterministically by id
  finalLooks.sort((a, b) => a.id.localeCompare(b.id));

  const indexObj = {
    made: new Date().toISOString().slice(0, 10),
    total_bytes: totalBytes,
    looks: finalLooks,
  };

  const validShelfIds = new Set(shelf.parts.map(p => p.id));
  const err = validateLookIndex(indexObj, validShelfIds);
  if (err) throw new Error(`Generated index failed validation: ${err}`);

  fs.writeFileSync(INDEX_PATH, JSON.stringify(indexObj, null, 2) + "\n", "utf8");

  const coveredShelfIds = new Set();
  for (const lk of finalLooks) for (const sid of lk.shelf_ids) coveredShelfIds.add(sid);

  const summary = {
    totalLooks: finalLooks.length,
    webpLooks: finalLooks.filter(l => l.file).length,
    stepLooks: finalLooks.filter(l => l.step).length,
    coveredShelfParts: coveredShelfIds.size,
    totalBytes,
    totalMb: +(totalBytes / (1024 * 1024)).toFixed(2),
    droppedForBudget,
    solidsKept,
    solidsDropped,
    looksWithOutline: finalLooks.filter(l => l.outline && l.outline.length >= 3).length,
    rejectedCount: rejected.length,
    pinFindingsCount: pinFindings.length,
    guessContradictionsCount: guessContradictions.length,
    overhangsCount: overhangs.length,
    coverageStatus: [...COVERAGE_IDS].sort().map(id => {
      const e = shelfById.get(id);
      const lk = finalLooks.find(l => l.shelf_ids.includes(id));
      const rej = rejected.find(r => r.shelfId === id);
      return { id, onShelf: Boolean(e), name: e?.name ?? null, lookId: lk?.id ?? null, kind: lk ? (lk.step ? "step" : "webp") : "perfwright/box", source: lk?.source ?? rej?.source ?? null, licence: lk?.licence ?? null, maxErrMm: lk?.max_err_mm ?? null, solids: lk?.solids?.length ?? 0, rejectedReason: rej?.reason ?? null };
    }),
    rejected,
    pinFindings,
    guessContradictions,
    overhangs,
    edgeBoardDiffs,
    legLooks,
  };

  if (reportPath) fs.writeFileSync(reportPath, JSON.stringify(summary, null, 2) + "\n", "utf8");
  console.log(
    `make-looks ok: looks=${summary.totalLooks} (webp=${summary.webpLooks}, outlines=${summary.looksWithOutline}, with_legs=${legLooks.length}) ` +
      `shelf_covered=${summary.coveredShelfParts}/${shelf.parts.length} bytes=${totalBytes} (${summary.totalMb} MB / 4.00 MB) ` +
      `solids_kept=${solidsKept} solids_dropped=${solidsDropped} edge_board_diffs=${edgeBoardDiffs.length} overhangs=${overhangs.length}`,
  );
  if (edgeBoardDiffs.length) {
    console.log("Looks where edge and board colour differ strongly (RGB dist >= 60):");
    for (const d of edgeBoardDiffs) console.log(`  ${d.id.padEnd(32)} edge=${d.edge} board=${d.board} dist=${d.dist}`);
  }
  if (legLooks.length) {
    console.log(`Looks with outside-outline header legs (${legLooks.length}):`);
    for (const l of legLooks) console.log(`  ${l.id.padEnd(32)} ${l.legCount}/${l.totalPins} pins`);
  }
  console.log("Coverage list:");
  for (const c of summary.coverageStatus) {
    if (!c.onShelf) continue;
    const status = c.lookId
      ? `OK [${c.kind}] err=${c.maxErrMm}mm (${c.source}, ${c.licence})`
      : `FALLBACK (${c.rejectedReason ?? "no open-source art"})`;
    console.log(`  ${c.id.padEnd(32)} ${status}`);
  }
}

async function runCheck() {
  const problems = [];
  if (!fs.existsSync(INDEX_PATH)) {
    console.error("make-looks check FAILED: public/looks/index.json missing");
    process.exit(1);
  }
  const shelf = JSON.parse(fs.readFileSync(SHELF_PATH, "utf8"));
  const validShelfIds = new Set(shelf.parts.map(p => p.id));
  const idx = JSON.parse(fs.readFileSync(INDEX_PATH, "utf8"));

  const valErr = validateLookIndex(idx, validShelfIds);
  if (valErr) problems.push(`index validation: ${valErr}`);

  const licMd = fs.readFileSync(path.join(REPO_ROOT, "public", "shelf-LICENSE.md"), "utf8").toLowerCase();
  const urlKey = u => {
    const m = /^https:\/\/([^/]+\/[^/]+\/[^/]+)/i.exec(u);
    return (m && /github\.com|gitlab\.com|git\./i.test(u) ? m[1] : u).toLowerCase();
  };
  for (const lk of idx.looks ?? []) {
    const pref = String(lk.source ?? "").split("/")[0].toLowerCase();
    const words = pref.split(/[-_]+/).filter(Boolean);
    if (!pref || (!licMd.includes(pref) && !words.every(w => licMd.includes(w)))) {
      problems.push(`look ${lk.id} source "${lk.source}" has no entry in public/shelf-LICENSE.md`);
    }
    if (!lk.url || !licMd.includes(urlKey(lk.url))) {
      problems.push(`look ${lk.id} url "${lk.url}" has no entry in public/shelf-LICENSE.md`);
    }
  }

  const shelfById = new Map(shelf.parts.map(p => [p.id, p]));
  const referenced = new Set();
  let actualBytes = 0;
  const imgCheckQueue = [];
  let legsChecked = 0;
  const seenAllow = new Set();

  for (const lk of idx.looks ?? []) {
    for (const sid of lk.outline?.length >= 3 ? (lk.shelf_ids ?? []) : []) {
      const se = shelfById.get(sid), diff = se ? lookBodyDiffMm(lk, se.body, se.at) : 0;
      if (diff > LOOK_BODY_TOL_MM) {
        if (Object.hasOwn(LOOK_BODY_ALLOW, sid)) seenAllow.add(sid);
        else problems.push(`drawing-vs-body mismatch on ${sid} (${lk.id}): ${diff.toFixed(2)} mm > ${LOOK_BODY_TOL_MM} mm`);
      }
    }
    if (!lk.file) continue;
    referenced.add(lk.file);
    const full = path.join(OUT_DIR, lk.file);
    if (!fs.existsSync(full)) { problems.push(`missing webp file: ${lk.file}`); continue; }
    actualBytes += fs.statSync(full).size;
    const dims = readWebpDimensions(full);
    if (!dims) problems.push(`invalid webp header: ${lk.file}`);
    else if (lk.px && (dims[0] !== lk.px[0] || dims[1] !== lk.px[1])) problems.push(`px mismatch for ${lk.file}`);
    if (!lk.outline || lk.outline.length < 3) problems.push(`missing PCB outline: ${lk.id}`);
    else {
      const se = shelfById.get(lk.shelf_ids[0]);
      if (se) {
        const expectedLegs = computeOutsidePinLegs(se.pins, lk.outline);
        const gotLegs = lk.legs ?? [];
        if (gotLegs.length !== expectedLegs.length) {
          problems.push(`legs count mismatch on ${lk.id}: index=${gotLegs.length} expected=${expectedLegs.length}`);
        } else {
          for (let j = 0; j < expectedLegs.length; j++) {
            const a = gotLegs[j], b = expectedLegs[j];
            if (Math.hypot(a[0] - b[0], a[1] - b[1]) > 0.05 || Math.hypot(a[2] - b[2], a[3] - b[3]) > 0.05) {
              problems.push(`leg #${j} mismatch on ${lk.id}`);
            }
          }
          legsChecked += gotLegs.length;
        }
      }
      imgCheckQueue.push({ lk, full });
    }
  }

  for (const id of Object.keys(LOOK_BODY_ALLOW)) if (!seenAllow.has(id)) problems.push(`stale LOOK_BODY_ALLOW entry: ${id}`);
  for (const fn of fs.readdirSync(OUT_DIR)) {
    if (fn !== "index.json" && !referenced.has(fn)) problems.push(`unreferenced file in public/looks/: ${fn}`);
  }
  if (actualBytes !== idx.total_bytes) problems.push(`total_bytes mismatch: index=${idx.total_bytes} actual=${actualBytes}`);
  if (actualBytes >= MAX_TOTAL_BYTES) problems.push(`total WebP bytes ${actualBytes} exceeds 4 MB limit`);

  // Verify every look's slab edge colour AND every kept solid's 0.4 mm picture edge check
  let solidsChecked = 0;
  let edgesChecked = 0;
  let qi = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (true) {
      const k = qi++;
      if (k >= imgCheckQueue.length) return;
      const { lk, full } = imgCheckQueue[k];
      const { stdout } = await execFileAsync("magick", [full, "-depth", "8", "rgba:-"], { encoding: "buffer", maxBuffer: 8 * 1024 * 1024, timeout: 15_000 });
      const img = { w: lk.px[0], h: lk.px[1], data: stdout };
      const sampledEdge = sampleOutlineEdgeColor(lk.outline, img, lk.origin_mm, lk.size_mm);
      if (sampledEdge) {
        edgesChecked++;
        let d = rgbDist(hexToRgb(sampledEdge), hexToRgb(lk.pcb));
        if (d > 30 && lk.solids?.length) {
          const bare = sampleOutlineEdgeColor(lk.outline, img, lk.origin_mm, lk.size_mm, lk.solids);
          if (bare) d = Math.min(d, rgbDist(hexToRgb(bare), hexToRgb(lk.pcb)));
        }
        if (d > 30) {
          problems.push(`edge colour mismatch on ${lk.id}: index=${lk.pcb} sampled=${sampledEdge} (dist=${d.toFixed(1)})`);
        }
      }
      for (let sIdx = 0; sIdx < (lk.solids?.length ?? 0); sIdx++) {
        solidsChecked++;
        if (!verifySolidEdges(lk.solids[sIdx], img, lk.origin_mm, lk.size_mm)) {
          problems.push(`solid #${sIdx} (${lk.solids[sIdx].kind}) in ${lk.id} fails 0.4 mm picture edge check`);
        }
      }
    }
  }));

  const extra = fs.existsSync(EXTRA_PATH) ? JSON.parse(fs.readFileSync(EXTRA_PATH, "utf8")) : {};
  const coreIndex = loadLocalFritzingCoreIndex(), afIndex = loadAdafruitFzpzIndex(), curatedMap = buildCuratedCandidates(coreIndex, extra);
  const polyBox = p => p.reduce((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [Infinity, Infinity, -Infinity, -Infinity]);
  const geomDiff = (a, b) => Math.max(...[0, 1].map(i => Math.max(Math.abs(a.origin_mm[i] - b.origin_mm[i]), Math.abs(a.size_mm[i] - b.size_mm[i]), Math.abs(a.pcb_size_mm[i] - b.pcb_size_mm[i]))), ...polyBox(a.outline).map((v, i) => Math.abs(v - polyBox(b.outline)[i])));
  const reproQueue = [];
  let reproChecked = 0, reproSkipped = 0;
  for (const lk of idx.looks ?? []) {
    const se = shelfById.get(lk.shelf_ids[0]);
    if (!lk.file) { if (!extra[lk.id]) { reproSkipped++; continue; } const d = geomDiff(extra[lk.id], lk); if (d > 0.01) problems.push(`repro drift on ${lk.id}: ${d.toFixed(3)} mm`); reproChecked++; continue; }
    const cands = se ? (curatedMap[se.id] ?? (se.id.startsWith("fz-") ? findCoreMatchesForFz(se, coreIndex) : se.id.startsWith("af-") ? findAdafruitMatchesForAf(se, afIndex) : [])) : [];
    const cand = cands.find(c => c.source === lk.source);
    if (!cand) { reproSkipped++; continue; }
    reproQueue.push({ lk, se, cand });
  }
  if (reproQueue.length) {
    const reproTmp = fs.mkdtempSync(path.join(os.tmpdir(), "pb-looks-repro-"));
    let ri = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (ri < reproQueue.length) {
        const { lk, se, cand } = reproQueue[ri++];
        const art = cand.load(), al = art && alignArtToShelf(se.pins, art.artPins, art.artW, art.artH);
        if (!al?.ok) { problems.push(`repro align failed on ${lk.id}: ${al?.reason ?? "art load failed"}`); continue; }
        const rr = await rasteriseSvgToWebp(art.svgText, al, path.join(reproTmp, `${lk.id}.webp`), reproTmp);
        const { outline, pcbSizeMm } = extractPcbOutlineFromRgba(rr.img, al.originMm, al.sizeMm);
        const got = { size_mm: al.sizeMm, origin_mm: al.originMm, outline, pcb_size_mm: pcbSizeMm, legs: computeOutsidePinLegs(se.pins, outline), shelf_ids: lk.shelf_ids };
        if (extra[lk.id]) applyExtraEntry(got, extra[lk.id], shelfById);
        const d = geomDiff(got, lk);
        if (d > 0.01 || (got.legs?.length ?? 0) !== (lk.legs?.length ?? 0) || Math.abs(al.maxErrMm - lk.max_err_mm) > 0.01) problems.push(`repro drift on ${lk.id}: ${d.toFixed(3)} mm (legs ${got.legs?.length ?? 0} vs ${lk.legs?.length ?? 0})`);
        reproChecked++;
      }
    }));
  }

  if (!fs.existsSync(VENDOR_ROOT)) {
    console.log(`make-looks check note: ${reproSkipped} drawing(s) not rebuilt because PB_FRITZING_VENDOR folder is missing`);
  }
  if (problems.length > 0) {
    console.error(`make-looks check FAILED (${problems.length} issue(s)):`);
    for (const p of problems.slice(0, 30)) console.error("  -", p);
    process.exit(1);
  }
  console.log(
    `make-looks check ok: looks=${idx.looks.length} webp=${referenced.size} edges_verified=${edgesChecked} legs_verified=${legsChecked} solids_verified=${solidsChecked} ` +
      `repro_checked=${reproChecked} repro_skipped=${reproSkipped} ` +
      `bytes=${actualBytes} (${(actualBytes / (1024 * 1024)).toFixed(2)} MB < 4.00 MB) max_err<=${LOOK_MAX_PIN_ERR_MM}mm scale_drift<=${LOOK_MAX_SCALE_DRIFT * 100}%`,
  );
}

const args = process.argv.slice(2);
if (args.includes("--check")) {
  await runCheck();
} else {
  const repIdx = args.indexOf("--report"), onlyIdx = args.indexOf("--only");
  const onlyIds = onlyIdx >= 0 ? new Set(args[onlyIdx + 1].split(",").filter(Boolean)) : null;
  await runBuild(repIdx >= 0 ? args[repIdx + 1] : null, onlyIds);
}
