#!/usr/bin/env python3
"""
Build public/shelf.json for perfboard-studio from canonical open-source libraries:
  0. KiCad Footprints + 3D Packages (CC BY-SA 4.0, design exception)
  1. Adafruit Fritzing Library (CC BY-SA 3.0)
  2. Fritzing Core Parts Library (CC BY-SA 3.0)
  3. Adafruit CAD Parts (MIT) - matched by PID/exact name for Fritzing breakout heights

All downloaded STEP files and API caches live under:
  ~/experiments/perfboard-studio-sandbox/spike-parts-case/

Pin-naming convention citations (verified directly in local kicad-footprints clone):
  - Diode pad 1 = K, pad 2 = A:
      Diode_THT.pretty/D_DO-41_SOD81_P10.16mm_Horizontal.kicad_mod
      (fp_text ... "K" at (0, -2.1) on F.SilkS & F.Fab over pad 1 at (0, 0); KiCad KLC F5.1/F5.2)
  - LED (2-pin) pad 1 = K, pad 2 = A:
      LED_THT.pretty/LED_D5.0mm.kicad_mod
      (pad 1 rect at (0, 0) with flat cathode edge on F.Fab/F.SilkS at x < 0; pad 2 circle at (2.54, 0); KiCad KLC F5.1)
  - Polarised capacitor pad 1 = +, pad 2 = -:
      Capacitor_THT.pretty/CP_Radial_D5.0mm_P2.50mm.kicad_mod
      (pad 1 roundrect at (0, 0) with "+" marker on F.Fab/F.SilkS; pad 2 circle at (2.5, 0); KiCad KLC F5.2)
  - Buzzer (2-pin) pad 1 = +, pad 2 = -:
      Buzzer_Beeper.pretty/Buzzer_12x9.5RM7.6.kicad_mod
      (fp_text ... "+" at (-0.01, -2.54) on F.SilkS & F.Fab over pad 1 at (0, 0))
  - Battery holder (2-pin) pad 1 = +, pad 2 = -:
      Battery.pretty/BatteryHolder_Eagle_12BH611-GR.kicad_mod
      (fp_text ... "+" at (-7, 0) on F.Fab beside pad 1 at (0, 0), "-" at (-7, -12.7) beside pad 2 at (0, -12.7))
  - Tactile switch SW_PUSH_6mm rigid bend exception:
      Button_Switch_THT.pretty/SW_PUSH_6mm.kicad_mod
      (pads: 1 at (0, 0), 1 at (6.5, 0), 2 at (0, 4.5), 2 at (6.5, 4.5) -> real spacing 4.5 x 6.5 mm;
       snapped to 2 x 3 holes = 5.08 x 7.62 mm -> per-lead shift max((7.62-6.5)/2, (5.08-4.5)/2) = 0.56 mm)
"""
from __future__ import annotations

import datetime
import os
import json
import math
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import xml.etree.ElementTree as ET

REPO_ROOT = Path(__file__).resolve().parent.parent
OUT_SHELF = REPO_ROOT / "public" / "shelf.json"

SANDBOX = Path.home() / "experiments/perfboard-studio-sandbox/spike-parts-case"
FP_DIR = SANDBOX / "kicad-footprints"
STEP_CACHE = SANDBOX / "step-cache"
STEP_HEIGHTS_CACHE = SANDBOX / "step-heights.json"
ADAFRUIT_STEP_CACHE = SANDBOX / "adafruit-step-cache"
ADAFRUIT_STEP_HEIGHTS_CACHE = SANDBOX / "adafruit-step-heights.json"
GITLAB_TREES_CACHE = SANDBOX / "gitlab-trees.json"
BUILD_REPORT = SANDBOX / "shelf-build-report.json"

SHELLSMITH_PUBLIC = Path.home() / "experiments/perfboard-studio-sandbox/shellsmith/public"
SS_KICAD_JSON = SHELLSMITH_PUBLIC / "kicad.json"
SS_ADAFRUIT_JSON = SHELLSMITH_PUBLIC / "adafruit.json"

# Folder holding the checked-out Fritzing part libraries (see public/shelf-LICENSE.md for repos and commits).
VENDOR = Path(os.environ.get("PB_FRITZING_VENDOR", Path.home() / "fritzing-vendor"))
ADAFRUIT_FRITZING = VENDOR / "adafruit-fritzing"
FRITZING_PARTS = VENDOR / "fritzing-parts"

PITCH = 2.54
TOL = 0.15
MAX_BEND = 1.3
MAX_BOARD_COLS_7X9 = 26
MAX_BOARD_ROWS_7X9 = 31
MIN_BODY_MM = 1.0
MAX_BODY_MM = 200.0
MAX_PIN_BODY_DIST = 6.0

KICAD_3D_RAW_BASE = "https://gitlab.com/api/v4/projects/kicad%2Flibraries%2Fkicad-packages3D/repository/files/"
ADAFRUIT_CAD_RAW_BASE = "https://raw.githubusercontent.com/adafruit/Adafruit_CAD_Parts/main/"
KICAD_FP_PAGE_BASE = "https://gitlab.com/kicad/libraries/kicad-footprints/-/blob/master/"
ADAFRUIT_FRITZING_PAGE_BASE = "https://github.com/adafruit/Fritzing-Library/blob/master/"
FRITZING_CORE_PAGE_BASE = "https://github.com/fritzing/fritzing-parts/blob/master/core/"

CREDITS = [
    {
        "name": "KiCad Official Footprints and 3D Libraries",
        "licence": "CC BY-SA 4.0 (electronic designs exempt)",
        "url": "https://gitlab.com/kicad/libraries/kicad-footprints",
    },
    {
        "name": "Adafruit Fritzing Library",
        "licence": "CC BY-SA 3.0",
        "url": "https://github.com/adafruit/Fritzing-Library",
    },
    {
        "name": "Fritzing Parts Library (core)",
        "licence": "CC BY-SA 3.0",
        "url": "https://github.com/fritzing/fritzing-parts",
    },
    {
        "name": "Adafruit Fritzing Library + Adafruit CAD Parts",
        "licence": "CC BY-SA 3.0 (pins/outline) + MIT (3D height)",
        "url": "https://github.com/adafruit/Adafruit_CAD_Parts",
    },
]

sys.path.insert(0, str(Path(__file__).resolve().parent))
from kicad_sexp import check_grid, norm_model_key, parse_footprint, parse_sexp  # noqa: E402


def compact_num(v: float):
    x = round(v, 2)
    if x == 0:
        return 0
    return int(x) if float(x).is_integer() else x


def r2(v: float):
    return compact_num(v)


def r3(v: float):
    x = round(v, 3)
    if x == 0:
        return 0
    return int(x) if float(x).is_integer() else x


def dist_to_rect(px: float, py: float, x0: float, y0: float, x1: float, y1: float) -> float:
    dx = x0 - px if px < x0 else (px - x1 if px > x1 else 0.0)
    dy = y0 - py if py < y0 else (py - y1 if py > y1 else 0.0)
    return math.hypot(dx, dy)


def make_id(prefix: str, raw: str, used: set[str]) -> str:
    slug = re.sub(r"^(adafruit|potentiometer|terminalblock|pinheader|pinsocket|batteryholder|converter|display|relay|fuse|buzzer)[_-]+", "", raw, flags=re.I)
    slug = re.sub(r"[^a-z0-9]+", "-", slug.lower()).strip("-")
    base = f"{prefix}-{slug}"[:24].rstrip("-")
    if not base or base in ("__proto__", "constructor", "prototype"):
        base = f"{prefix}-part"
    cand = base
    n = 2
    while cand in used:
        cand = f"{base[:20]}-{n}"
        n += 1
    used.add(cand)
    return cand


def make_unique_name(name: str, used_lower: set[str], fallback_suffix: str = "") -> str:
    clean = re.sub(r"\s+", " ", name).strip()[:120]
    if clean.lower() not in used_lower:
        used_lower.add(clean.lower())
        return clean
    if fallback_suffix:
        cand = f"{clean} ({fallback_suffix})"[:120]
        if cand.lower() not in used_lower:
            used_lower.add(cand.lower())
            return cand
    n = 2
    while True:
        cand = f"{clean[:114]} #{n}"
        if cand.lower() not in used_lower:
            used_lower.add(cand.lower())
            return cand
        n += 1


# =============================================================================
# KiCad geometry: exact F.Fab / F.CrtYd bounding boxes including fp_arc
# =============================================================================

def arc_bbox(x1: float, y1: float, x2: float, y2: float, x3: float, y3: float):
    """Exact axis-aligned bbox of a 3-point circular arc (start, mid, end)."""
    xs = [x1, x2, x3]
    ys = [y1, y2, y3]
    d = 2.0 * (x1 * (y2 - y3) + x2 * (y3 - y1) + x3 * (y1 - y2))
    if abs(d) < 1e-9:
        return min(xs), min(ys), max(xs), max(ys)
    ux = ((x1 * x1 + y1 * y1) * (y2 - y3) + (x2 * x2 + y2 * y2) * (y3 - y1) + (x3 * x3 + y3 * y3) * (y1 - y2)) / d
    uy = ((x1 * x1 + y1 * y1) * (x3 - x2) + (x2 * x2 + y2 * y2) * (x1 - x3) + (x3 * x3 + y3 * y3) * (x2 - x1)) / d
    r = math.hypot(x1 - ux, y1 - uy)
    a1 = math.atan2(y1 - uy, x1 - ux)
    a2 = math.atan2(y2 - uy, x2 - ux)
    a3 = math.atan2(y3 - uy, x3 - ux)

    def ccw_dist(a, b):
        return (b - a) % (2.0 * math.pi)

    # Determine whether the arc goes CCW from a1 to a3 (passing through a2) or CW
    ccw_total = ccw_dist(a1, a3)
    ccw_mid = ccw_dist(a1, a2)
    go_ccw = ccw_mid <= ccw_total + 1e-9
    for ang in (0.0, math.pi / 2.0, math.pi, -math.pi / 2.0):
        if go_ccw:
            inside = ccw_dist(a1, ang) <= ccw_total + 1e-9
        else:
            inside = ccw_dist(a3, ang) <= ccw_dist(a3, a1) + 1e-9
        if inside:
            xs.append(ux + r * math.cos(ang))
            ys.append(uy + r * math.sin(ang))
    return min(xs), min(ys), max(xs), max(ys)


def extract_kicad_outline(fp_path: Path):
    """Extract (w, l, cx, cy) in mm in KiCad 2D frame (+y down) from F.Fab, falling back to F.CrtYd then F.SilkS."""
    tree = parse_sexp(fp_path.read_text(encoding="utf-8", errors="replace"))
    by_layer: dict[str, list[tuple[float, float, float, float]]] = defaultdict(list)

    for node in tree[1:]:
        if not isinstance(node, list) or not node:
            continue
        head = node[0]
        if head not in ("fp_line", "fp_rect", "fp_circle", "fp_arc", "fp_poly"):
            continue
        layer = ""
        start = mid = end = center = None
        poly_pts = []
        for sub in node[1:]:
            if not isinstance(sub, list) or not sub:
                continue
            sh = sub[0]
            if sh == "layer" and len(sub) > 1:
                layer = str(sub[1])
            elif sh == "start" and len(sub) >= 3:
                start = (float(sub[1]), float(sub[2]))
            elif sh == "mid" and len(sub) >= 3:
                mid = (float(sub[1]), float(sub[2]))
            elif sh == "end" and len(sub) >= 3:
                end = (float(sub[1]), float(sub[2]))
            elif sh == "center" and len(sub) >= 3:
                center = (float(sub[1]), float(sub[2]))
            elif sh == "pts":
                for p in sub[1:]:
                    if isinstance(p, list) and len(p) >= 3 and p[0] == "xy":
                        poly_pts.append((float(p[1]), float(p[2])))
        if layer not in ("F.Fab", "F.CrtYd", "F.SilkS"):
            continue
        if head == "fp_circle" and center and end:
            r = math.hypot(end[0] - center[0], end[1] - center[1])
            by_layer[layer].append((center[0] - r, center[1] - r, center[0] + r, center[1] + r))
        elif head == "fp_arc" and start and mid and end:
            by_layer[layer].append(arc_bbox(*start, *mid, *end))
        elif head in ("fp_line", "fp_rect") and start and end:
            by_layer[layer].append((min(start[0], end[0]), min(start[1], end[1]), max(start[0], end[0]), max(start[1], end[1])))
        elif head == "fp_poly" and poly_pts:
            xs = [p[0] for p in poly_pts]
            ys = [p[1] for p in poly_pts]
            by_layer[layer].append((min(xs), min(ys), max(xs), max(ys)))

    for layer in ("F.Fab", "F.CrtYd", "F.SilkS"):
        boxes = by_layer.get(layer)
        if not boxes:
            continue
        x0 = min(b[0] for b in boxes)
        y0 = min(b[1] for b in boxes)
        x1 = max(b[2] for b in boxes)
        y1 = max(b[3] for b in boxes)
        w, l = x1 - x0, y1 - y0
        if w >= 1.0 and l >= 1.0:
            return w, l, (x0 + x1) / 2.0, (y0 + y1) / 2.0, layer
    return None


# =============================================================================
# STEP height measurement (cached under sandbox, using occt-import-js in Node)
# =============================================================================

def kicad_step_url(step_rel_path: str) -> str:
    return f"{KICAD_3D_RAW_BASE}{urllib.parse.quote(step_rel_path, safe='')}/raw?ref=master"


def download_step_file(step_rel_path: str) -> Path | None:
    dest = STEP_CACHE / step_rel_path
    if dest.exists() and dest.stat().st_size > 100:
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    url = kicad_step_url(step_rel_path)
    for attempt in range(8):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "perfboard-studio-shelf-builder"})
            with urllib.request.urlopen(req, timeout=45) as resp:
                data = resp.read()
            tmp = dest.with_suffix(".part")
            tmp.write_bytes(data)
            tmp.rename(dest)
            return dest
        except urllib.error.HTTPError as e:
            if e.code == 429:
                wait = float(e.headers.get("Retry-After") or min(30, 2 ** attempt))
                time.sleep(wait)
            elif e.code == 404:
                return None
            else:
                time.sleep(1.5)
        except Exception:
            time.sleep(1.5)
    return None


def measure_steps_batch(jobs: list[tuple[str, str, list[float], list[float]]]) -> dict[str, dict]:
    """
    Measure STEP bounding boxes in one Node + occt-import-js process.
    jobs: [(norm_key, local_step_path, offset_xyz, rotate_xyz), ...]
    Returns {norm_key: {dx, dy, dz, minZ, maxZ, height}} where height is above board (z >= 0).
    """
    if not jobs:
        return {}
    node_script = r"""
import fs from "node:fs";
import occtimportjs from "occt-import-js";

const jobs = JSON.parse(fs.readFileSync(0, "utf8"));
const occt = await occtimportjs();
const out = {};
for (const [key, fpath, off, rot] of jobs) {
  try {
    const buf = fs.readFileSync(fpath);
    const res = occt.ReadStepFile(new Uint8Array(buf), null);
    if (!res.success || !res.meshes || res.meshes.length === 0) continue;
    // KiCad model rotation in .kicad_mod is (-rx, -ry, -rz) deg in XYZ order
    const [rx, ry, rz] = rot.map(a => (-a) * Math.PI / 180);
    const cx = Math.cos(rx), sx = Math.sin(rx);
    const cy = Math.cos(ry), sy = Math.sin(ry);
    const cz = Math.cos(rz), sz = Math.sin(rz);
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const m of res.meshes) {
      const a = m.attributes.position.array;
      for (let i = 0; i < a.length; i += 3) {
        let x = a[i], y = a[i + 1], z = a[i + 2];
        if (rx !== 0) { const ny = y * cx - z * sx, nz = y * sx + z * cx; y = ny; z = nz; }
        if (ry !== 0) { const nx = x * cy + z * sy, nz = -x * sy + z * cy; x = nx; z = nz; }
        if (rz !== 0) { const nx = x * cz - y * sz, ny = x * sz + y * cz; x = nx; y = ny; }
        x += off[0]; y += off[1]; z += off[2];
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      }
    }
    if (!Number.isFinite(maxZ)) continue;
    // Height off the board: maxZ if model sits on z=0 with leads below z=0, else span
    const height = maxZ > 0.5 ? maxZ : (maxZ - minZ);
    out[key] = {
      dx: +(maxX - minX).toFixed(2),
      dy: +(maxY - minY).toFixed(2),
      dz: +(maxZ - minZ).toFixed(2),
      minZ: +minZ.toFixed(2),
      maxZ: +maxZ.toFixed(2),
      height: +Math.max(1.0, height).toFixed(2),
    };
  } catch (e) {
    // skip unreadable STEP
  }
}
process.stdout.write(JSON.stringify(out));
"""
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", node_script],
        cwd=str(REPO_ROOT),
        input=json.dumps(jobs),
        text=True,
        capture_output=True,
        check=True,
    )
    return json.loads(proc.stdout)


def adafruit_step_url(rel_path: str) -> str:
    return ADAFRUIT_CAD_RAW_BASE + "/".join(urllib.parse.quote(seg, safe="") for seg in rel_path.split("/"))


def download_adafruit_step(rel_path: str) -> Path | None:
    dest = ADAFRUIT_STEP_CACHE / rel_path
    if dest.exists() and dest.stat().st_size > 100:
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    url = adafruit_step_url(rel_path)
    for attempt in range(6):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "perfboard-studio-shelf-builder"})
            with urllib.request.urlopen(req, timeout=45) as resp:
                data = resp.read()
            tmp = dest.with_suffix(".part")
            tmp.write_bytes(data)
            tmp.rename(dest)
            return dest
        except urllib.error.HTTPError as e:
            if e.code == 429:
                time.sleep(min(20, 2 ** attempt))
            elif e.code == 404:
                return None
            else:
                time.sleep(1.5)
        except Exception:
            time.sleep(1.5)
    return None


def measure_adafruit_steps_batch(jobs: list[tuple[str, str, float, float]]) -> dict[str, dict]:
    """
    Measure Adafruit CAD Parts STEP files in one Node + occt-import-js process.
    jobs: [(rel_path, local_step_path, bw, bl), ...]
    Finds the PCB slab and measures height above the PCB underside when clear.
    """
    if not jobs:
        return {}
    node_script = r"""
import fs from "node:fs";
import occtimportjs from "occt-import-js";

const jobs = JSON.parse(fs.readFileSync(0, "utf8"));
const occt = await occtimportjs();
const out = {};
for (const [key, fpath, bw, bl] of jobs) {
  try {
    const buf = fs.readFileSync(fpath);
    const res = occt.ReadStepFile(new Uint8Array(buf), null);
    if (!res.success || !res.meshes || res.meshes.length === 0) continue;
    const glo = [Infinity, Infinity, Infinity], ghi = [-Infinity, -Infinity, -Infinity];
    const boxes = [];
    for (const m of res.meshes) {
      const a = m.attributes.position.array;
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < a.length; i += 3) {
        const x = a[i], y = a[i + 1], z = a[i + 2];
        if (x < lo[0]) lo[0] = x; if (x > hi[0]) hi[0] = x;
        if (y < lo[1]) lo[1] = y; if (y > hi[1]) hi[1] = y;
        if (z < lo[2]) lo[2] = z; if (z > hi[2]) hi[2] = z;
        if (x < glo[0]) glo[0] = x; if (x > ghi[0]) ghi[0] = x;
        if (y < glo[1]) glo[1] = y; if (y > ghi[1]) ghi[1] = y;
        if (z < glo[2]) glo[2] = z; if (z > ghi[2]) ghi[2] = z;
      }
      if (!Number.isFinite(hi[0])) continue;
      const d = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
      boxes.push({ name: m.name || "", lo, hi, d });
    }
    if (!Number.isFinite(ghi[0])) continue;
    const gd = [ghi[0] - glo[0], ghi[1] - glo[1], ghi[2] - glo[2]];

    // Find PCB slab: thickness 0.6..2.8 mm along one axis, other two dims match (bw, bl)
    const pcbCands = [];
    for (const b of boxes) {
      for (let ax = 0; ax < 3; ax++) {
        const thick = b.d[ax];
        if (thick < 0.6 || thick > 2.8) continue;
        const o1 = b.d[(ax + 1) % 3], o2 = b.d[(ax + 2) % 3];
        if (Math.min(o1, o2) < 6) continue;
        const err = Math.min(Math.abs(o1 - bw) + Math.abs(o2 - bl), Math.abs(o2 - bw) + Math.abs(o1 - bl));
        const tol = Math.max(6.0, 0.25 * (bw + bl));
        if (err > tol) continue;
        const nameBonus = /\b(board|pcb)\b/i.test(b.name) ? 1 : 0;
        pcbCands.push({ b, ax, err, area: o1 * o2, nameBonus });
      }
    }
    pcbCands.sort((u, v) => v.nameBonus - u.nameBonus || u.err - v.err || v.area - u.area);

    if (pcbCands.length > 0) {
      const { b: pcb, ax } = pcbCands[0];
      const below = pcb.lo[ax] - glo[ax];
      const above = ghi[ax] - pcb.hi[ax];
      let clear = false;
      let height = null;
      let reason = "";
      if (below <= 0.35 && above >= -0.05) {
        height = ghi[ax] - pcb.lo[ax];
        clear = true;
        reason = "flush-below";
      } else if (above <= 0.35 && below >= -0.05) {
        height = pcb.hi[ax] - glo[ax];
        clear = true;
        reason = "flush-above";
      } else {
        // Protrusions on both sides: count component meshes strictly above vs below PCB
        let nAbove = 0, nBelow = 0;
        for (const q of boxes) {
          if (q === pcb) continue;
          const mid = (q.lo[ax] + q.hi[ax]) / 2;
          if (mid > pcb.hi[ax] + 0.05) nAbove++;
          else if (mid < pcb.lo[ax] - 0.05) nBelow++;
        }
        if (nAbove > 0 && nBelow === 0) {
          height = ghi[ax] - pcb.lo[ax];
          clear = true;
          reason = "parts-above";
        } else if (nBelow > 0 && nAbove === 0) {
          height = pcb.hi[ax] - glo[ax];
          clear = true;
          reason = "parts-below";
        } else {
          // Double-sided board (components on both faces): keep total height and mark guess
          height = gd[ax];
          clear = false;
          reason = `two-sided(${nAbove}:${nBelow},above=${above.toFixed(1)},below=${below.toFixed(1)})`;
        }
      }
      out[key] = {
        clear,
        reason,
        pcbName: pcb.name,
        axis: ax,
        pcbLo: +pcb.lo[ax].toFixed(2),
        pcbHi: +pcb.hi[ax].toFixed(2),
        glo: +glo[ax].toFixed(2),
        ghi: +ghi[ax].toFixed(2),
        total: +gd[ax].toFixed(2),
        height: +Math.max(1.0, height).toFixed(2),
      };
    } else {
      // No clear PCB mesh found
      const opts = [
        [Math.min(Math.abs(gd[1] - bw) + Math.abs(gd[2] - bl), Math.abs(gd[2] - bw) + Math.abs(gd[1] - bl)), gd[0]],
        [Math.min(Math.abs(gd[0] - bw) + Math.abs(gd[2] - bl), Math.abs(gd[2] - bw) + Math.abs(gd[0] - bl)), gd[1]],
        [Math.min(Math.abs(gd[0] - bw) + Math.abs(gd[1] - bl), Math.abs(gd[1] - bw) + Math.abs(gd[0] - bl)), gd[2]],
      ].sort((u, v) => u[0] - v[0]);
      out[key] = {
        clear: false,
        reason: "no-pcb",
        total: +opts[0][1].toFixed(2),
        height: +Math.max(1.0, opts[0][1]).toFixed(2),
      };
    }
  } catch (e) {
    // skip unreadable STEP
  }
}
process.stdout.write(JSON.stringify(out));
"""
    def run_chunk(chunk):
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", node_script],
            cwd=str(REPO_ROOT),
            input=json.dumps(chunk),
            text=True,
            capture_output=True,
            check=True,
            timeout=180,
        )
        return json.loads(proc.stdout)

    chunks = [jobs[i : i + 8] for i in range(0, len(jobs), 8)]
    merged: dict[str, dict] = {}
    with ThreadPoolExecutor(8) as pool:
        for part in pool.map(run_chunk, chunks):
            merged.update(part)
    return merged


def pick_height_from_sorted_triple(dims: list[float], fp_w: float, fp_l: float) -> float:
    """Given shellsmith's sorted [d0, d1, d2] and footprint (fp_w, fp_l), return the unmatched dimension as height."""
    d0, d1, d2 = dims
    # Try each index as height; minimize L1 error of remaining two against (fp_w, fp_l)
    cands = [
        (min(abs(d1 - fp_w) + abs(d2 - fp_l), abs(d2 - fp_w) + abs(d1 - fp_l)), d0),
        (min(abs(d0 - fp_w) + abs(d2 - fp_l), abs(d2 - fp_w) + abs(d0 - fp_l)), d1),
        (min(abs(d0 - fp_w) + abs(d1 - fp_l), abs(d1 - fp_w) + abs(d0 - fp_l)), d2),
    ]
    cands.sort(key=lambda t: t[0])
    return round(max(1.0, cands[0][1]), 2)


# =============================================================================
# KiCad selection, naming, pin conventions, and STEP transform
# =============================================================================

FLEX_2PIN_FAMILIES = {
    "Resistor_THT",
    "Capacitor_THT",
    "Diode_THT",
    "LED_THT",
    "Crystal",
    "Buzzer_Beeper",
}

def is_curated_hobbyist_kicad(fam: str, stem: str) -> bool:
    """Select the hobbyist sizes people actually buy across all requested KiCad categories."""
    if fam == "Resistor_THT":
        if re.match(r"^R_Axial_DIN0(204|207|309|411|414)_.*_P(2\.54|5\.08|7\.62|10\.16|12\.70|15\.24)mm_(Horizontal|Vertical)$", stem):
            # One canonical horizontal spacing per wattage (spread handles other spacings) + vertical
            if "DIN0204" in stem and not re.search(r"P7\.62mm_Horizontal|P2\.54mm_Vertical", stem):
                return False
            if "DIN0207" in stem and not re.search(r"P10\.16mm_Horizontal|P2\.54mm_Vertical", stem):
                return False
            if "DIN0309" in stem and not re.search(r"P12\.70mm_Horizontal", stem):
                return False
            if "DIN0411" in stem and not re.search(r"P15\.24mm_Horizontal", stem):
                return False
            if "DIN0414" in stem and not re.search(r"P15\.24mm_Horizontal", stem):
                return False
            return True
        if re.match(r"^R_Array_SIP(4|6|8|10)$", stem):
            return True
        return False
    if fam == "Capacitor_THT":
        # One canonical spacing per body size (spread handles alternate lead spacings)
        if stem in {
            "C_Disc_D3.0mm_W2.5mm_P2.50mm",
            "C_Disc_D5.0mm_W2.5mm_P2.50mm",
            "C_Disc_D6.0mm_W2.5mm_P5.00mm",
            "C_Disc_D7.5mm_W2.5mm_P5.00mm",
            "C_Disc_D10.0mm_W2.5mm_P5.00mm",
        }:
            return True
        if re.match(r"^C_Axial_L3\.8mm_D2\.6mm_P7\.50mm_Horizontal$", stem):
            return True
        if re.match(r"^C_Rect_L(7\.2|10\.0|13\.0|18\.0)mm_W(2\.5|3\.5|4\.0|5\.0)mm_P(5\.00|7\.50|10\.00|15\.00)mm$", stem):
            return True
        if stem in {
            "CP_Radial_D4.0mm_P1.50mm",
            "CP_Radial_D5.0mm_P2.50mm",
            "CP_Radial_D6.3mm_P2.50mm",
            "CP_Radial_D8.0mm_P3.50mm",
            "CP_Radial_D10.0mm_P5.00mm",
            "CP_Radial_D12.5mm_P5.00mm",
            "CP_Radial_D16.0mm_P7.50mm",
        }:
            return True
        return False
    if fam == "Diode_THT":
        # One canonical horizontal spacing per package + vertical (spread handles other spacings)
        if re.match(r"^D_DO-35_.*_(P7\.62mm_Horizontal|P2\.54mm_Vertical_AnodeUp)$", stem):
            return True
        if re.match(r"^D_DO-41_.*_(P10\.16mm_Horizontal|P2\.54mm_Vertical_AnodeUp)$", stem):
            return True
        if re.match(r"^D_DO-201AD_.*_P12\.70mm_Horizontal$", stem):
            return True
        return False
    if fam == "LED_THT":
        return stem in {
            "LED_D3.0mm", "LED_D5.0mm", "LED_D8.0mm", "LED_D10.0mm",
            "LED_D3.0mm_FlatTop", "LED_D5.0mm_FlatTop",
            "LED_D3.0mm_IRBlack", "LED_D5.0mm_IRBlack",
            "LED_D3.0mm-3", "LED_D5.0mm-3",
            "LED_D5.0mm_Horizontal_O1.27mm_Z3.0mm",
            "LED_Rectangular_W3.0mm_H2.0mm",
            "LED_Rectangular_W5.0mm_H2.0mm",
            "LED_Rectangular_W5.0mm_H5.0mm",
            "LED_BL-FL7680RGB",
        }
    if fam == "Package_TO_SOT_THT":
        return stem in {
            "TO-92_Inline_Wide", "TO-92_Wide", "TO-92L_Inline_Wide",
            "TO-220-3_Vertical", "TO-220-3_Horizontal_TabDown", "TO-220-3_Horizontal_TabUp",
            "TO-220F-3_Vertical", "TO-220-2_Vertical", "TO-126-3_Vertical",
        }
    if fam == "Package_DIP":
        m = re.match(r"^DIP-(4|6|8|10|12|14|16|18|20|22|24|28|32|40)_W(7\.62|15\.24)mm(_Socket)?$", stem)
        if not m:
            return False
        pins, width = int(m.group(1)), m.group(2)
        if pins <= 20 and width != "7.62":
            return False
        if pins >= 32 and width != "15.24":
            return False
        return True
    if fam == "Connector_PinHeader_2.54mm":
        m = re.match(r"^PinHeader_(1x(\d\d)|2x(\d\d))_P2\.54mm_Vertical$", stem)
        if not m:
            return False
        if m.group(2):
            return 2 <= int(m.group(2)) <= 20
        return 2 <= int(m.group(3)) <= 10
    if fam == "Connector_PinSocket_2.54mm":
        m = re.match(r"^PinSocket_(1x(\d\d)|2x(\d\d))_P2\.54mm_Vertical$", stem)
        if not m:
            return False
        if m.group(2):
            return 2 <= int(m.group(2)) <= 20
        return 2 <= int(m.group(3)) <= 10
    if fam == "Connector_JST":
        return bool(re.match(r"^JST_XH_B([2-8])B-XH-A_1x0\1_P2\.50mm_Vertical$", stem))
    if fam == "Crystal":
        return stem in {
            "Crystal_HC49-U_Vertical",
            "Crystal_HC49-4H_Vertical",
            "Crystal_HC49-U_Horizontal",
            "Crystal_AT310_D3.0mm_L10.0mm_Vertical",
            "Crystal_C38-LF_D3.0mm_L8.0mm_Vertical",
            "Crystal_C26-LF_D2.1mm_L6.5mm_Vertical",
        }
    if fam == "Button_Switch_THT":
        return stem == "SW_PUSH_6mm"
    if fam == "Connector_BarrelJack":
        return stem == "BarrelJack_SwitchcraftConxall_RAPC10U_Horizontal"
    if fam == "Potentiometer_THT":
        return stem in {
            "Potentiometer_Alps_RK097_Single_Horizontal",
            "Potentiometer_Bourns_3386P_Vertical",
            "Potentiometer_Bourns_3386F_Vertical",
        }
    return False


def kicad_kind(fam: str, stem: str) -> str:
    if fam == "Resistor_THT":
        return "resistor"
    if fam == "Capacitor_THT":
        return "capacitor"
    if fam == "Diode_THT":
        return "diode"
    if fam == "LED_THT":
        return "led"
    if fam == "Package_TO_SOT_THT":
        return "transistor"
    if fam == "Package_DIP":
        return "socket" if "Socket" in stem else "ic"
    if fam in ("Connector_PinHeader_2.54mm", "Connector_PinSocket_2.54mm", "Connector_JST", "Connector_Audio", "Connector_Coaxial"):
        return "connector"
    if fam.startswith("TerminalBlock"):
        return "terminal"
    if fam == "Button_Switch_THT":
        return "switch"
    if fam == "Potentiometer_THT":
        return "potentiometer"
    if fam == "Crystal":
        return "crystal"
    if fam == "Buzzer_Beeper":
        return "buzzer"
    if fam == "Relay_THT":
        return "relay"
    if fam == "Fuse":
        return "fuse"
    if fam in ("Display_7Segment", "Display"):
        return "display"
    if fam in ("Converter_DCDC", "Converter_ACDC"):
        return "power"
    if fam == "Battery":
        return "battery"
    if fam in ("Module", "RF_Module", "Sensor_Audio"):
        return "module"
    return "part"


def kicad_spread(fam: str, stem: str, num_pins: int) -> list[int] | None:
    """
    Physical lead-spread range [min, max] in 2.54 mm holes for two-lead parts with bendable leads.
    - Resistors: body length sets lying minimum (1/8W 3.6mm -> 2..5; 1/4W 6.3mm -> 3..6;
      1/2W 9.0mm -> 4..7; 1W 9.9mm -> 5..8; 2W 11.9mm -> 6..9); vertical standing up -> 1..2.
    - Diodes: DO-35 (3.8mm body) -> 2..6; DO-41 (5.2mm body) -> 3..6; DO-201AD -> 4..8; vertical -> 1..2.
    - Ceramic disc caps: flexible radial leads (5..7.5mm -> 1..3; 10mm -> 2..4); axial -> 2..5.
    - Film box caps: stiff leads exiting epoxy box at 5.0mm (2 holes) -> 2..3.
    - Small radial electrolytics: 4/5/6.3mm -> 1..2; 8/10mm -> 1..3; 12.5mm -> 2..3 (16mm stiff -> none).
    - 2-lead LEDs: long bendable leads at 2.54mm -> 1..3 (right-angle pre-bent -> 1..2).
    - Crystals: HC49 glass-to-metal seal at 4.88mm -> 2..3 (do not pinch inward to 1); cylinder watch -> 1..2.
    """
    if num_pins != 2:
        return None
    if fam == "Resistor_THT":
        if "Vertical" in stem:
            return [1, 2]
        if "DIN0204" in stem:
            return [2, 5]
        if "DIN0207" in stem:
            return [3, 6]
        if "DIN0309" in stem:
            return [4, 7]
        if "DIN0411" in stem:
            return [5, 8]
        if "DIN0414" in stem:
            return [6, 9]
        return None
    if fam == "Diode_THT":
        if "Vertical" in stem:
            return [1, 2]
        if "DO-35" in stem:
            return [2, 6]
        if "DO-41" in stem:
            return [3, 6]
        if "DO-201AD" in stem:
            return [4, 8]
        return None
    if fam == "Capacitor_THT":
        if stem.startswith("C_Disc_"):
            m = re.match(r"C_Disc_D([0-9.]+)mm", stem)
            d = float(m.group(1)) if m else 5.0
            return [2, 4] if d >= 9.0 else [1, 3]
        if stem.startswith("C_Axial_"):
            return [2, 5]
        if stem.startswith("C_Rect_"):
            return [2, 3]
        if stem.startswith("CP_Radial_"):
            m = re.match(r"CP_Radial_D([0-9.]+)mm", stem)
            d = float(m.group(1)) if m else 5.0
            if d <= 6.5:
                return [1, 2]
            if d <= 10.5:
                return [1, 3]
            if d <= 13.0:
                return [2, 3]
            return None
    if fam == "LED_THT":
        if "Horizontal" in stem:
            return [1, 2]
        return [1, 3]
    if fam == "Crystal":
        if "HC49" in stem:
            return [2, 3]
        return [1, 2]
    return None


def kicad_plain_name(fam: str, stem: str, hole_span: int, num_pins: int) -> str:
    """Turn a KiCad footprint stem into a plain, hobbyist-first name keeping its size."""
    if fam == "Resistor_THT":
        if stem.startswith("R_Array_SIP"):
            n = stem.replace("R_Array_SIP", "")
            return f"Resistor array SIP-{n}"
        watt = {"0204": "1/8 W", "0207": "1/4 W", "0309": "1/2 W", "0411": "1 W", "0414": "2 W"}
        m = re.search(r"DIN(\d{4})", stem)
        w = watt.get(m.group(1), "axial") if m else "axial"
        vert = ", vertical" if "Vertical" in stem else ""
        return f"Resistor {w}{vert}"

    if fam == "Capacitor_THT":
        if stem.startswith("CP_Radial_"):
            m = re.match(r"CP_Radial_D([0-9.]+)mm_P([0-9.]+)mm", stem)
            if m:
                d = m.group(1).rstrip("0").rstrip(".")
                return f"Electrolytic capacitor {d} mm"
        if stem.startswith("C_Disc_"):
            m = re.match(r"C_Disc_D([0-9.]+)mm_W([0-9.]+)mm_P([0-9.]+)mm", stem)
            if m:
                d = m.group(1).rstrip("0").rstrip(".")
                return f"Ceramic capacitor {d} mm"
        if stem.startswith("C_Axial_"):
            return "Ceramic capacitor axial"
        if stem.startswith("C_Rect_"):
            m = re.match(r"C_Rect_L([0-9.]+)mm_W([0-9.]+)mm_P([0-9.]+)mm", stem)
            if m:
                l = m.group(1).rstrip("0").rstrip(".")
                w = m.group(2).rstrip("0").rstrip(".")
                return f"Film capacitor {l} x {w} mm"

    if fam == "Diode_THT":
        m = re.match(r"D_(DO-35|DO-41|DO-201AD|A-405)", stem)
        pkg = m.group(1) if m else "axial"
        vert = ", vertical" if "Vertical" in stem else ""
        return f"Diode {pkg}{vert}"

    if fam == "LED_THT":
        if stem == "LED_D3.0mm": return "LED 3 mm"
        if stem == "LED_D5.0mm": return "LED 5 mm"
        if stem == "LED_D8.0mm": return "LED 8 mm"
        if stem == "LED_D10.0mm": return "LED 10 mm"
        if stem == "LED_D3.0mm_Clear": return "LED 3 mm, clear"
        if stem == "LED_D5.0mm_Clear": return "LED 5 mm, clear"
        if stem == "LED_D3.0mm_FlatTop": return "LED 3 mm, flat top"
        if stem == "LED_D5.0mm_FlatTop": return "LED 5 mm, flat top"
        if stem == "LED_D3.0mm_IRBlack": return "IR LED 3 mm"
        if stem == "LED_D5.0mm_IRBlack": return "IR LED 5 mm"
        if stem == "LED_D3.0mm-3": return "LED 3 mm, 3-pin"
        if stem == "LED_D5.0mm-3": return "LED 5 mm, 3-pin"
        if "D3.0mm_Horizontal" in stem: return "LED 3 mm, right-angle"
        if "D5.0mm_Horizontal" in stem: return "LED 5 mm, right-angle"
        m = re.match(r"LED_Rectangular_W([0-9.]+)mm_H([0-9.]+)mm", stem)
        if m:
            w = m.group(1).rstrip("0").rstrip(".")
            h = m.group(2).rstrip("0").rstrip(".")
            return f"LED rectangular {w} x {h} mm"

    if fam == "Package_TO_SOT_THT":
        names = {
            "TO-92_Inline_Wide": "TO-92 transistor, inline",
            "TO-92_Wide": "TO-92 transistor, triangle",
            "TO-92L_Inline_Wide": "TO-92L transistor, inline",
            "TO-92L_Wide": "TO-92L transistor, triangle",
            "TO-92-2": "TO-92 2-pin package",
            "TO-220-3_Vertical": "TO-220 transistor or regulator, vertical",
            "TO-220-3_Horizontal_TabDown": "TO-220 horizontal, tab down",
            "TO-220-3_Horizontal_TabUp": "TO-220 horizontal, tab up",
            "TO-220F-3_Vertical": "TO-220F isolated, vertical",
            "TO-220-2_Vertical": "TO-220 2-pin diode, vertical",
            "TO-220-4_Vertical": "TO-220 4-pin, vertical",
            "TO-126-3_Vertical": "TO-126 transistor, vertical",
        }
        if stem in names:
            return names[stem]

    if fam == "Package_DIP":
        m = re.match(r"DIP-(\d+)_W([0-9.]+)mm(_Socket)?$", stem)
        if m:
            n, w, sock = int(m.group(1)), m.group(2), bool(m.group(3))
            width_note = ""
            if n in (24, 28):
                width_note = ", narrow" if w == "7.62" else ", wide"
            if sock:
                return f"Chip socket {n} pins{width_note}"
            return f"DIP-{n} chip{width_note}"

    if fam == "Connector_PinHeader_2.54mm":
        m = re.match(r"PinHeader_(\d)x(\d\d)_P2\.54mm_(Vertical|Horizontal)", stem)
        if m:
            r, c, o = int(m.group(1)), int(m.group(2)), m.group(3)
            ra = ", right-angle" if o == "Horizontal" else ""
            return f"Pin header {r} x {c}{ra}"

    if fam == "Connector_PinSocket_2.54mm":
        m = re.match(r"PinSocket_(\d)x(\d\d)_P2\.54mm_(Vertical|Horizontal)", stem)
        if m:
            r, c, o = int(m.group(1)), int(m.group(2)), m.group(3)
            ra = ", right-angle" if o == "Horizontal" else ""
            return f"Pin socket {r} x {c}{ra}"

    if fam == "Connector_JST":
        m = re.match(r"JST_XH_([BS])(\d+)B-XH-A_1x\d+_P2\.50mm_(Vertical|Horizontal)", stem)
        if m:
            n = int(m.group(2))
            ra = ", right-angle" if m.group(3) == "Horizontal" else ""
            return f"JST-XH connector {n} pins{ra}"

    if fam == "Crystal":
        cnames = {
            "Crystal_HC49-U_Vertical": "Crystal HC49-U, vertical",
            "Crystal_HC49-4H_Vertical": "Crystal HC49-4H low-profile, vertical",
            "Crystal_HC49-U_Horizontal": "Crystal HC49-U, horizontal",
            "Crystal_AT310_D3.0mm_L10.0mm_Vertical": "Crystal cylinder 3 x 10 mm",
            "Crystal_C38-LF_D3.0mm_L8.0mm_Vertical": "Crystal cylinder 3 x 8 mm",
            "Crystal_C26-LF_D2.1mm_L6.5mm_Vertical": "Crystal cylinder 2.1 x 6.5 mm",
        }
        if stem in cnames:
            return cnames[stem]

    if fam == "Button_Switch_THT":
        if stem == "SW_PUSH_6mm":
            return "Push button 6 x 6 mm"
        m = re.match(r"SW_DIP_SPSTx(\d+)_Slide_([0-9.]+)x([0-9.]+)mm_W7\.62mm_P2\.54mm", stem)
        if m:
            w = float(m.group(2))
            tag = ", narrow" if w < 7.5 else ""
            return f"DIP switch {int(m.group(1))}-way{tag}"
        m2 = re.match(r"SW_DIP_SPSTx(\d+)_Piano_", stem)
        if m2:
            return f"DIP switch {int(m2.group(1))}-way, piano"
        if stem.startswith("SW_DIP_SPSTx"):
            m3 = re.match(r"SW_DIP_SPSTx(\d+)_(.*)", stem)
            if m3:
                return f"DIP switch {int(m3.group(1))}-way, {m3.group(2).split('_')[0]}"
        if stem.startswith("SW_"):
            return "Switch " + stem[3:].replace("_", " ")

    if fam == "TerminalBlock_Phoenix":
        m = re.search(r"Phoenix_([^_]+)_1x(\d\d)_P([0-9.]+)mm_(Horizontal|Vertical)", stem)
        if m:
            raw_ser, n, p, o = m.group(1), int(m.group(2)), m.group(3).rstrip("0").rstrip("."), m.group(4).lower()
            ser = re.sub(r"-\d+-[0-9.]+$", "", raw_ser)
            ser = re.sub(r"_[0-9,]+-\d+-[0-9.]+$", "", ser)
            return f"Screw terminal {n} pins, {p} mm ({ser})"

    if fam == "Potentiometer_THT":
        if "Bourns_3296W" in stem: return "Trimmer pot Bourns 3296W, multi-turn"
        if "Bourns_3296Y" in stem: return "Trimmer pot Bourns 3296Y, multi-turn"
        if "Bourns_3296X" in stem: return "Trimmer pot Bourns 3296X, side-adjust"
        if "Bourns_3386P" in stem: return "Trimmer pot Bourns 3386P, single-turn"
        if "Bourns_3386F" in stem: return "Trimmer pot Bourns 3386F, single-turn"
        if "Bourns_3386C" in stem: return "Trimmer pot Bourns 3386C, single-turn"
        if "Bourns_3386W" in stem: return "Trimmer pot Bourns 3386W, side-adjust"
        if "Bourns_3386X" in stem: return "Trimmer pot Bourns 3386X, side-adjust"
        if "Alps_RK09K_Single_Vertical" in stem: return "Potentiometer Alps RK09K, vertical"
        if "Alps_RK09K_Single_Horizontal" in stem: return "Potentiometer Alps RK09K, horizontal"
        if "Alps_RK09L" in stem: return "Potentiometer Alps RK09L, dual"
        return "Potentiometer " + re.sub(r"^Potentiometer_", "", stem).replace("_", " ")

    if fam == "Buzzer_Beeper":
        if stem == "Buzzer_12x9.5RM7.6": return "Buzzer 12 mm, 3 holes"
        if stem == "Buzzer_15x7.5RM7.6": return "Buzzer 15 mm, 3 holes"
        return "Buzzer " + re.sub(r"^(Magnetic)?Buzzer_", "", stem).replace("_", " ")

    if fam == "Relay_THT":
        return "Relay " + re.sub(r"^Relay_", "", stem).replace("_", " ")

    if fam == "Fuse":
        if stem.startswith("Fuseholder_"):
            return "Fuse holder " + stem[11:].replace("_", " ")
        return "Fuse " + re.sub(r"^Fuse_", "", stem).replace("_", " ")

    if fam == "Display_7Segment":
        return "7-segment display " + stem.replace("_", " ")

    if fam == "Display":
        return "Display " + stem.replace("_", " ")

    if fam == "Converter_DCDC":
        return "DC-DC converter " + re.sub(r"^Converter_DCDC_", "", stem).replace("_", " ")

    if fam == "Converter_ACDC":
        return "AC-DC converter " + re.sub(r"^Converter_ACDC_", "", stem).replace("_", " ")

    if fam == "Battery":
        if stem.startswith("BatteryHolder_"):
            return "Battery holder " + stem[14:].replace("_", " ")
        if stem.startswith("BatteryClip_"):
            return "Battery clip " + stem[12:].replace("_", " ")
        return "Battery " + stem.replace("_", " ")

    return stem.replace("_", " ")


def kicad_pin_names(fam: str, stem: str, raw_nums: list[str]) -> tuple[list[str], list[list[str]]]:
    """
    Apply canonical KiCad pin naming conventions (see top-of-file citations) and
    disambiguate shared pad numbers (e.g. tactile switch 1,1,2,2 -> 1, 1b, 2, 2b + joined).
    """
    # Check 2-pin polarised conventions
    if len(raw_nums) == 2 and set(raw_nums) == {"1", "2"}:
        if fam == "Diode_THT":
            return [("K" if n == "1" else "A") for n in raw_nums], []
        if fam == "LED_THT":
            return [("K" if n == "1" else "A") for n in raw_nums], []
        if fam == "Capacitor_THT" and stem.startswith("CP_"):
            return [("+" if n == "1" else "-") for n in raw_nums], []
        if fam == "Buzzer_Beeper":
            return [("+" if n == "1" else "-") for n in raw_nums], []
        if fam == "Battery":
            return [("+" if n == "1" else "-") for n in raw_nums], []

    # Disambiguate duplicate pad numbers: 1, 1 -> 1, 1b and record joined pairs
    counts: dict[str, int] = defaultdict(int)
    first_for: dict[str, str] = {}
    out_names: list[str] = []
    joined: list[list[str]] = []
    suffixes = "bcdefghijklmnopqrstuvwxyz"
    for idx, raw in enumerate(raw_nums):
        base = raw.strip() if raw.strip() else str(idx + 1)
        c = counts[base]
        counts[base] += 1
        if c == 0:
            nm = base
            first_for[base] = nm
        else:
            suf = suffixes[c - 1] if c - 1 < len(suffixes) else f"_{c+1}"
            nm = f"{base}{suf}"
            # guard collision with another existing raw pad name
            while nm in out_names:
                nm += "_"
            joined.append([first_for[base], nm])
        out_names.append(nm)
    return out_names, joined


def pad_sort_key(pad: dict):
    """Put pad '1' first (top-leftmost if duplicated), then numeric order, then (x, y)."""
    num = pad["num"].strip()
    if num == "1":
        return (0, 0, "", round(pad["x"], 3), round(pad["y"], 3))
    if num.isdigit():
        return (1, int(num), "", round(pad["x"], 3), round(pad["y"], 3))
    m = re.match(r"^([A-Za-z]+)(\d+)$", num)
    if m:
        return (2, int(m.group(2)), m.group(1), round(pad["x"], 3), round(pad["y"], 3))
    return (3, 0, num, round(pad["x"], 3), round(pad["y"], 3))


def build_kicad_entries(used_ids: set[str], used_names: set[str], report: dict) -> list[dict]:
    trees = json.loads(GITLAB_TREES_CACHE.read_text())
    step_path_by_norm = {norm_model_key(p): p for paths in trees.values() for p in paths}
    ss_kicad = json.loads(SS_KICAD_JSON.read_text())
    ss_sizes = {norm_model_key(r[0]): r[1:] for r in ss_kicad}

    # Parse all footprints in target families + shellsmith families
    target_fams = set(trees.keys())
    all_fps = []
    by_model = defaultdict(list)
    by_fam_name = {}
    for fam in sorted(target_fams):
        fdir = FP_DIR / f"{fam}.pretty"
        if not fdir.exists():
            continue
        for p in sorted(fdir.glob("*.kicad_mod")):
            fp = parse_footprint(p)
            if not fp:
                continue
            fp["path"] = p
            all_fps.append(fp)
            by_fam_name[(fam, fp["name"])] = fp
            for m in fp["models"]:
                by_model[m["norm"]].append(fp)

    # Collect candidate footprints: (1) curated hobbyist, (2) shellsmith kicad.json grid-fitting pure THT
    selected: dict[tuple[str, str], dict] = {}
    for fp in all_fps:
        if is_curated_hobbyist_kicad(fp["family"], fp["name"]):
            selected[(fp["family"], fp["name"])] = fp

    # Add every grid-fitting pure-THT footprint from shellsmith's kicad.json
    for row in ss_kicad:
        norm = norm_model_key(row[0])
        sfam = row[0].split(".3dshapes/")[0]
        sname = Path(row[0]).stem
        cands = by_model.get(norm, [])
        if not cands and (sfam, sname) in by_fam_name:
            cands = [by_fam_name[(sfam, sname)]]
        if not cands:
            continue
        def score(f):
            tht = sum(1 for x in f["pads"] if x["type"] == "thru_hole")
            smd = sum(1 for x in f["pads"] if x["type"] == "smd")
            return (tht > 0 and smd == 0, tht > 0, f["family"] == sfam, f["name"] == sname)
        best = sorted(cands, key=score, reverse=True)[0]
        selected[(best["family"], best["name"])] = best

    skipped = Counter()
    pre_entries = []  # ready once heights are known
    need_step_measure: dict[str, tuple[str, list[float], list[float]]] = {}  # norm -> (step_rel, off, rot)

    for (fam, stem), fp in sorted(selected.items()):
        tht = [p for p in fp["pads"] if p["type"] == "thru_hole"]
        smd = [p for p in fp["pads"] if p["type"] == "smd"]
        if smd or len(tht) < 2:
            skipped["smd_or_few_tht"] += 1
            continue

        # Deduplicate coincident pad xy (rare multi-pad stack on same hole)
        # Keep first pad at each unique rounded xy
        seen_raw_xy = set()
        dedup_tht = []
        for p in sorted(tht, key=pad_sort_key):
            kxy = (round(p["x"], 3), round(p["y"], 3))
            if kxy in seen_raw_xy:
                continue
            seen_raw_xy.add(kxy)
            dedup_tht.append(p)
        tht = dedup_tht
        if len(tht) < 2:
            skipped["<2_unique_pads"] += 1
            continue

        # Check grid fit / bend rules
        bend_mm = None
        if fam == "Button_Switch_THT" and stem == "SW_PUSH_6mm":
            # Cited rigid exception: real pads at (0,0), (6.5,0), (0,4.5), (6.5,4.5) -> 4.5 x 6.5 mm
            xs_u = sorted({round(p["x"], 2) for p in tht})
            ys_u = sorted({round(p["y"], 2) for p in tht})
            if len(tht) != 4 or abs((xs_u[-1] - xs_u[0]) - 6.5) > 0.05 or abs((ys_u[-1] - ys_u[0]) - 4.5) > 0.05:
                skipped["sw_push_6mm_mismatch"] += 1
                continue
            bend_mm = 0.56
            snapped = []
            x0, y0 = tht[0]["x"], tht[0]["y"]
            for p in tht:
                dx = round((p["x"] - x0) / PITCH)
                dy = round((p["y"] - y0) / PITCH)
                snapped.append((dx, dy, p))
        else:
            _, fits_l2, _, err_l2, _, _ = check_grid(tht, TOL)
            if fits_l2:
                x0, y0 = tht[0]["x"], tht[0]["y"]
                snapped = [(round((p["x"] - x0) / PITCH), round((p["y"] - y0) / PITCH), p) for p in tht]
            elif len(tht) == 2 and fam in FLEX_2PIN_FAMILIES:
                p0, p1 = tht[0], tht[1]
                vx, vy = p1["x"] - p0["x"], p1["y"] - p0["y"]
                dist = math.hypot(vx, vy)
                # Snap along dominant axis if axis-aligned, else nearest integer hole
                if abs(vy) < 0.15:
                    k = max(1, round(abs(vx) / PITCH))
                    delta = abs(abs(vx) - k * PITCH)
                    if delta > MAX_BEND + 1e-6:
                        skipped["bend_gt_1.3mm"] += 1
                        continue
                    snapped = [(0, 0, p0), (k if vx >= 0 else -k, 0, p1)]
                    bend_mm = r2(delta)
                elif abs(vx) < 0.15:
                    k = max(1, round(abs(vy) / PITCH))
                    delta = abs(abs(vy) - k * PITCH)
                    if delta > MAX_BEND + 1e-6:
                        skipped["bend_gt_1.3mm"] += 1
                        continue
                    snapped = [(0, 0, p0), (0, k if vy >= 0 else -k, p1)]
                    bend_mm = r2(delta)
                else:
                    dx, dy = round(vx / PITCH), round(vy / PITCH)
                    if dx == 0 and dy == 0:
                        skipped["bend_collapse"] += 1
                        continue
                    delta = math.hypot(vx - dx * PITCH, vy - dy * PITCH)
                    if delta > MAX_BEND + 1e-6:
                        skipped["bend_gt_1.3mm"] += 1
                        continue
                    snapped = [(0, 0, p0), (dx, dy, p1)]
                    bend_mm = r2(delta)
            else:
                skipped["off_grid"] += 1
                continue

        # Check no two snapped pins collide on same hole
        if len({(dx, dy) for dx, dy, _ in snapped}) != len(snapped):
            skipped["snapped_hole_collision"] += 1
            continue

        # Find STEP model in kicad-packages3D
        chosen_model = None
        step_rel = None
        for m in fp["models"]:
            if m["norm"] in step_path_by_norm:
                chosen_model = m
                step_rel = step_path_by_norm[m["norm"]]
                break
        if not chosen_model or not step_rel:
            skipped["no_step_model"] += 1
            continue

        # Body outline from F.Fab / F.CrtYd
        outline = extract_kicad_outline(fp["path"])
        if not outline:
            skipped["no_outline"] += 1
            continue
        bw, bl, bcx, bcy, outline_layer = outline

        # Shift body centre relative to pin 1 (and compensate for bend centering!)
        p0 = snapped[0][2]
        nat_cx = sum(p["x"] for _, _, p in snapped) / len(snapped)
        nat_cy = sum(p["y"] for _, _, p in snapped) / len(snapped)
        snap_cx = sum(dx * PITCH for dx, _, _ in snapped) / len(snapped)
        snap_cy = sum(dy * PITCH for _, dy, _ in snapped) / len(snapped)
        # Body centre relative to pin 1 in +y down
        if bend_mm is not None:
            ax = (bcx - nat_cx) + snap_cx
            ay = (bcy - nat_cy) + snap_cy
        else:
            ax = bcx - p0["x"]
            ay = bcy - p0["y"]

        # Check if 90° rotation is needed to fit a 7x9 cm board (26 cols x 31 rows)
        xs_h = [dx for dx, _, _ in snapped]
        ys_h = [dy for _, dy, _ in snapped]
        span_x = max(xs_h) - min(xs_h) + 1
        span_y = max(ys_h) - min(ys_h) + 1
        rot2d = 0
        if span_x > MAX_BOARD_COLS_7X9 or span_y > MAX_BOARD_ROWS_7X9:
            if span_y <= MAX_BOARD_COLS_7X9 and span_x <= MAX_BOARD_ROWS_7X9:
                # Rotate 90° CW in +y down: (dx, dy) -> (-dy, dx)
                rot2d = 90
                snapped = [(-dy, dx, p) for dx, dy, p in snapped]
                ax, ay = -ay, ax
                bw, bl = bl, bw
                span_x, span_y = span_y, span_x
            else:
                skipped["too_big_for_7x9"] += 1
                continue

        # Enforce body bounds and pin-to-body <= 6 mm
        if not (MIN_BODY_MM <= bw <= MAX_BODY_MM and MIN_BODY_MM <= bl <= MAX_BODY_MM):
            skipped["body_size_out_of_range"] += 1
            continue
        x0_b, x1_b = ax - bw / 2.0, ax + bw / 2.0
        y0_b, y1_b = ay - bl / 2.0, ay + bl / 2.0
        max_pin_d = max(dist_to_rect(dx * PITCH, dy * PITCH, x0_b, y0_b, x1_b, y1_b) for dx, dy, _ in snapped)
        if max_pin_d > MAX_PIN_BODY_DIST - 0.01:
            skipped["pin_far_from_body"] += 1
            continue

        # STEP alignment: KiCad 3D has +x right, +y UP, +z UP (matches perfboard board 3D frame!)
        # Footprint pad 1 is at (p0.x, -p0.y, 0) in KiCad 3D.
        # Shift model by (-p0.x, +p0.y, 0), plus bend centering shift if bent.
        mo = chosen_model["offset"]
        mr = chosen_model["rotate"]
        if bend_mm is not None:
            ox = mo[0] - nat_cx + snap_cx
            oy = mo[1] + nat_cy - snap_cy
        else:
            ox = mo[0] - p0["x"]
            oy = mo[1] + p0["y"]
        oz = mo[2]
        rx, ry, rz = -mr[0], -mr[1], -mr[2]
        if rot2d == 90:
            # 90° CW in +y down == -90° CCW about +z in +y up: (x, y) -> (y, -x)
            ox, oy = oy, -ox
            rz = (rz - 90.0) % 360.0

        norm_key = chosen_model["norm"]
        # Always measure every KiCad STEP file directly for height above z=0 (never use shellsmith total bbox)
        need_step_measure[norm_key] = (step_rel, mo, mr)

        pre_entries.append({
            "fam": fam,
            "stem": stem,
            "relpath": fp["relpath"],
            "snapped": snapped,
            "bw": bw,
            "bl": bl,
            "ax": ax,
            "ay": ay,
            "bend_mm": bend_mm,
            "norm_key": norm_key,
            "step_rel": step_rel,
            "step_off": [r3(ox), r3(oy), r3(oz)],
            "step_rot": [r2(rx), r2(ry), r2(rz)],
        })

    # Load cached STEP heights and download/measure any uncached ones
    height_cache: dict[str, dict] = json.loads(STEP_HEIGHTS_CACHE.read_text()) if STEP_HEIGHTS_CACHE.exists() else {}
    to_fetch = [(nk, info) for nk, info in sorted(need_step_measure.items()) if nk not in height_cache]
    if to_fetch:
        print(f"Fetching {len(to_fetch)} KiCad STEP files for height measurement (cached in {STEP_CACHE})...", flush=True)
        with ThreadPoolExecutor(6) as pool:
            local_paths = list(pool.map(lambda it: download_step_file(it[1][0]), to_fetch))
        measure_jobs = []
        for (nk, (srel, mo, mr)), lpath in zip(to_fetch, local_paths):
            if lpath is not None:
                measure_jobs.append((nk, str(lpath), mo, mr))
        print(f"Measuring {len(measure_jobs)} STEP bounding boxes with occt-import-js...", flush=True)
        measured = measure_steps_batch(measure_jobs)
        height_cache.update(measured)
        STEP_HEIGHTS_CACHE.write_text(json.dumps(height_cache, indent=2))

    # Build final KiCad ShelfEntry objects (deduplicating identical-color 7-segment & redundant shellsmith body-width variants)
    entries = []
    no_height_count = 0
    seen_kicad_dedup: set[tuple] = set()
    for rec in pre_entries:
        nk = rec["norm_key"]
        h = None
        if nk in height_cache and height_cache[nk].get("height"):
            h = float(height_cache[nk]["height"])
        if h is None or not (MIN_BODY_MM <= h <= MAX_BODY_MM):
            no_height_count += 1
            skipped["no_step_height"] += 1
            continue

        # Collapse identical-footprint KiCad color variants (e.g. CA56-12CGKWA / EWA / SEKWA / SRWA)
        # and redundant 3rd-copy Phoenix MKDS-3 / duplicate DIP switch widths
        if rec["fam"] == "Display_7Segment":
            base_7 = re.sub(r"(CGKWA|EWA|SEKWA|SRWA|SURKWA|GWA|YWA|RWA|SYKWA|PBWA|QBWA|CG|SR|SY|SE|E|G|Y|R)$", "", rec["stem"])
            sig = ("7seg", base_7, len(rec["snapped"]), round(rec["bw"], 1), round(rec["bl"], 1))
            if sig in seen_kicad_dedup:
                skipped["duplicate_color_variant"] += 1
                continue
            seen_kicad_dedup.add(sig)
        elif rec["fam"] == "Button_Switch_THT" and rec["stem"].startswith("SW_DIP_SPSTx"):
            # Keep standard Slide_9.78mm (skip duplicate 6.7mm & Piano copies of same pin count)
            if "Slide_9.78" not in rec["stem"]:
                skipped["duplicate_variant"] += 1
                continue
        elif rec["fam"] == "TerminalBlock_Phoenix":
            # Keep MKDS-1,5 (5.08 mm) and MPT (2.54 mm) up to 10 pins; skip duplicate MKDS-3 & 11..16-pin duplicates
            if "MKDS-3" in rec["stem"] or len(rec["snapped"]) > 10:
                skipped["duplicate_variant"] += 1
                continue

        raw_nums = [p["num"] for _, _, p in rec["snapped"]]
        pin_names, joined = kicad_pin_names(rec["fam"], rec["stem"], raw_nums)
        pins = [[dx, dy, nm] for (dx, dy, _), nm in zip(rec["snapped"], pin_names)]

        xs_h = [dx for dx, _, _ in pins]
        ys_h = [dy for _, dy, _ in pins]
        hole_span = max(max(xs_h) - min(xs_h), max(ys_h) - min(ys_h))

        kind = kicad_kind(rec["fam"], rec["stem"])
        plain = kicad_plain_name(rec["fam"], rec["stem"], hole_span, len(pins))
        name = make_unique_name(plain, used_names, rec["stem"].replace("_", " "))
        eid = make_id("kc", rec["stem"], used_ids)

        entry: dict = {
            "id": eid,
            "name": name,
            "kind": kind,
            "pins": pins,
            "body": {"w": r2(rec["bw"]), "l": r2(rec["bl"]), "h": r2(h)},
            "at": [r2(rec["ax"]), r2(rec["ay"])],
            "step": {
                "url": kicad_step_url(rec["step_rel"]),
                "offset": rec["step_off"],
                "rotate": rec["step_rot"],
            },
            "from": 0,
        }
        if rec["bend_mm"] is not None:
            entry["bend"] = rec["bend_mm"]
        if joined:
            entry["joined"] = joined
        # KiCad radial electrolytic models are placeholder cylinders as tall as they are wide
        if rec["fam"] == "Capacitor_THT" and rec["stem"].startswith("CP_Radial_"):
            entry["guess"] = True
        spread = kicad_spread(rec["fam"], rec["stem"], len(pins))
        if spread is not None:
            entry["spread"] = spread
        entries.append(entry)

    report["kicad"] = {
        "candidates": len(selected),
        "kept": len(entries),
        "no_height_excluded": no_height_count + skipped.get("no_step_model", 0),
        "skipped": dict(skipped),
        "by_kind": dict(Counter(e["kind"] for e in entries)),
    }
    return entries


# =============================================================================
# Fritzing SVG parsing, handedness verification, and module extraction
# =============================================================================

GENERIC_PIN_RE = re.compile(
    r"^(pin\s*\d+|connector\s*\d+|pad\s*\d+|leg\s*\d+|terminal\s*\d+|contact\s*\d+|p\d+|\d+|unnamed|nc\d*)$",
    re.I,
)

OFFBOARD_RE = re.compile(
    r"\b(motor|stepper|servo|speaker|piezo|solenoid|pump|fan|battery\s*(pack|holder|clip)|bare\s*wire|cable|lead|microphone\s*element|earphone|headphone)\b",
    re.I,
)

# Skip plain passives, breadboards, and bottom-view duplicates from Fritzing core
CORE_PASSIVE_RE = re.compile(
    r"(breadboard|perfboard|protoboard|stripboard|veroboard|schematic|symbol|pcb\s*logo|"
    r"resistor|capacitor|inductor|diode|zener|schottky|\bled\b|superflux|potentiometer|trimmer|"
    r"crystal|oscillator|resonator|fuse|battery\s*(holder|mount|clip)|"
    r"pin\s*header|screw\s*terminal|terminal\s*block|jumper|switch|pushbutton|push\s*button|tactile|relay\b|buzzer|"
    r"transistor|mosfet|jfet|triac|thyristor|optocoupler|optoisolator|voltage\s*regulator|"
    r"7\s*segment\s*display|alphanumeric\s*display\s*$|nixie|bargraph|bar\s*graph|"
    r"multi-?part|single\s*part|bottom\s*view|-bottom\.fzp)",
    re.I,
)

# Bare DIP / logic / op-amp ICs (only skipped when NOT a dev board / breakout / module)
CORE_BARE_IC_RE = re.compile(
    r"(\b78\d\d\b|\b79\d\d\b|\blm317\b|\blm78\d\d\b|\bams1117\b|"
    r"40\d\d\b|74(hc|hct|ls|ac|act|ahc|f|s)?\d+|"
    r"\bop\d+\b|op\s*amp|operational\s*amp|comparator|timer\s*555|\bne555\b|\blm358\b|\blm324\b|\btl0\d\d\b|"
    r"\batmega\d+|\battiny\d+|\bpic\s*1[268]|\b23lc|\b24lc|\b25lc|\bmcp230|\bmcp300|\bmcp49|\bmax7219\b|"
    r"analog\s*devices|^adi[_-]|^ad\d{3,4}\b|^ssm\d{4}\b|^tmp01\b|^adp\d{4}\b|^adtl\d+)",
    re.I,
)

CORE_NON_PERFBOARD_RE = re.compile(
    r"(arduino.*shield|wemos.*shield|\bshield\b|raspberry\s*pi\s+[ab23]|96boards|pocketbeagle|\bedison\b|"
    r"weio|ichigojam|linino\s*one|wiring\s*mini|lcd-16x2-(noholes|nosilk)|\bhifive1\b)",
    re.I,
)

CORE_BOARD_RE = re.compile(
    r"(arduino|breakout|module|board|shield|eval|wemos|d1\s*mini|sparkfun|grove|feather|trinket|teensy|raspberry|beagle|pyboard|nano|pro\s*mini|fio)",
    re.I,
)

CORE_KEEP_RE = re.compile(
    r"(arduino|breakout|module|board|shield|sensor|display|oled|lcd|tft|e-?paper|epaper|matrix|"
    r"driver|motor|servo|stepper|h-?bridge|l298|a4988|drv88|pololu|sparkfun|wemos|d1\s*mini|grove|"
    r"bluetooth|wifi|zigbee|xbee|gps|rfid|nfc|lora|nrf24|esp8266|esp32|wireless|radio|transceiver|"
    r"ultrasonic|hc-?sr04|accel|gyro|imu|magnetometer|compass|barometer|humidity|temperature|dht|pir|"
    r"joystick|keypad|encoder|rtc|clock|ds1307|ds3231|sd\s*card|microsd|mp3|audio|amp|amplifier|"
    r"ftdi|uart|usb|serial|converter|charger|boost|buck|level\s*shifter|mux|shift\s*register\s*breakout|"
    r"raspberry|teensy|beagle|micro:bit|feather|trinket|pro\s*mini|nano|uno|mega|lilypad|flora|gemma|fio|mini\b|"
    r"camera|fingerprint|color|light|proximity|gesture|gas|soil|hall|load\s*cell|hx711|neopixel|ws2812)",
    re.I,
)

ADAFRUIT_SKIP_RE = re.compile(
    r"(breadboard|perma[\s-]?proto|perma\s*pi|proto-?board|mint\s*tin|bonnet|raspberry\s*pi\s*(hat|plate|cobbler)|"
    r"pi\s*t-?cobbler|pitft|pi\s*plate|piuart|pi\s+oled|pirtc|trinkey|proto\s*for\s*pico|feather\s*wing|featherwing|dotstar\s*wing|"
    r"picowbell|feather\s*teensy.*adapter|\bhat\b|metro\s*(328|m0|m4|esp|rp2040|grand|with\s*headers)|"
    r"grand\s*central|pyportal|circuit\s*playground|flora\b|pyruler|"
    r"macropad|clue\b|hall?o?wing|monster\s*m4sk|matrix\s*portal|magtag|funhouse|pygamer|pybadge|"
    r"shield\b|wing\s*shield|screwshield|motor\s*shield|data\s*logging\s*shield|wave\s*shield|"
    r"stemma\s*cable|jst\s*cable|alligator|copper\s*tape|heat\s*shrink|standoff|screw|knob|case\b|enclosure|"
    r"resistor|capacitor|diode|led\s*(3mm|5mm|10mm)|pushbutton|tactile\s*switch|slide\s*switch|"
    r"potentiometer|trimpot|pin\s*header|female\s*header|stacking\s*header|terminal\s*block|"
    r"dc\s*barrel|jack\s*adapter|usb\s*breakout\s*only)",
    re.I,
)

COLOR_VARIANT_RE = re.compile(
    r"(\s*[-,(]?\s*\b(pure\s*green|warm\s*white|cool\s*white|red|green|blue|white|yellow|orange|amber|pink|purple|uv|bi-?color|rgb|jst\s*terminal|jst\s*usb|pad\s*pad|terminal\s*usb|usb\s*pad)\b\s*\)?)+$",
    re.I,
)


def parse_svg_len_mm(val: str | None) -> float | None:
    if not val:
        return None
    m = re.match(r"^\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*([a-z%]*)\s*$", val)
    if not m:
        return None
    num, unit = float(m.group(1)), m.group(2).lower()
    factor = {"mm": 1.0, "in": 25.4, "cm": 10.0, "pt": 25.4 / 72.0, "pc": 25.4 / 6.0, "px": 25.4 / 72.0, "": 25.4 / 72.0}.get(unit)
    return num * factor if factor else None


def mat_mul(a: list[float], b: list[float]) -> list[float]:
    return [
        a[0] * b[0] + a[2] * b[1],
        a[1] * b[0] + a[3] * b[1],
        a[0] * b[2] + a[2] * b[3],
        a[1] * b[2] + a[3] * b[3],
        a[0] * b[4] + a[2] * b[5] + a[4],
        a[1] * b[4] + a[3] * b[5] + a[5],
    ]


def parse_svg_transform(s: str) -> list[float]:
    M = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
    if not s:
        return M
    for kind, args in re.findall(r"(matrix|translate|scale|rotate)\s*\(([^)]+)\)", s):
        nums = [float(x) for x in re.findall(r"[+-]?\d*\.?\d+(?:[eE][+-]?\d+)?", args)]
        if kind == "matrix" and len(nums) == 6:
            T = nums
        elif kind == "translate" and nums:
            T = [1.0, 0.0, 0.0, 1.0, nums[0], nums[1] if len(nums) > 1 else 0.0]
        elif kind == "scale" and nums:
            T = [nums[0], 0.0, 0.0, nums[1] if len(nums) > 1 else nums[0], 0.0, 0.0]
        elif kind == "rotate" and nums:
            ang = math.radians(nums[0])
            c, si = math.cos(ang), math.sin(ang)
            if len(nums) == 3:
                cx, cy = nums[1], nums[2]
                T = mat_mul([1, 0, 0, 1, cx, cy], mat_mul([c, si, -si, c, 0, 0], [1, 0, 0, 1, -cx, -cy]))
            else:
                T = [c, si, -si, c, 0.0, 0.0]
        else:
            continue
        M = mat_mul(M, T)
    return M


def apply_mat(M: list[float], x: float, y: float) -> tuple[float, float]:
    return (M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5])


def parse_fritzing_svg(svg_bytes: bytes):
    """Return (ids_map, texts, (w_mm, h_mm)) from a Fritzing PCB or breadboard SVG."""
    root = ET.fromstring(svg_bytes)
    w = parse_svg_len_mm(root.attrib.get("width"))
    h = parse_svg_len_mm(root.attrib.get("height"))
    if not w or not h or w <= 0 or h <= 0:
        return {}, [], (0.0, 0.0)
    vb = root.attrib.get("viewBox")
    if vb:
        nums = [float(x) for x in re.findall(r"[+-]?\d*\.?\d+(?:[eE][+-]?\d+)?", vb)]
        if len(nums) != 4 or nums[2] == 0 or nums[3] == 0:
            return {}, [], (w, h)
        vx, vy, vw, vh = nums
        sx, sy = w / vw, h / vh
    else:
        m1 = re.match(r"^\s*([+-]?\d+(?:\.\d+)?)", root.attrib.get("width", "0"))
        m2 = re.match(r"^\s*([+-]?\d+(?:\.\d+)?)", root.attrib.get("height", "0"))
        if not m1 or not m2 or float(m1.group(1)) == 0 or float(m2.group(1)) == 0:
            return {}, [], (w, h)
        vx, vy = 0.0, 0.0
        sx, sy = w / float(m1.group(1)), h / float(m2.group(1))

    ids = {}
    texts = []

    def walk(el, M, in_c0: bool, in_c1: bool):
        M2 = mat_mul(M, parse_svg_transform(el.attrib.get("transform", "")))
        eid = el.attrib.get("id", "")
        tag = el.tag.split("}")[-1]
        c0 = in_c0 or (eid == "copper0")
        c1 = in_c1 or (eid == "copper1")
        if eid:
            pt = None
            is_smd = False
            if tag in ("circle", "ellipse"):
                pt = (float(el.attrib.get("cx", 0)), float(el.attrib.get("cy", 0)))
                sw_s = re.sub(r"[^0-9.]", "", el.attrib.get("stroke-width", "1"))
                sw = float(sw_s) if sw_s else 0.0
                if sw == 0 and el.attrib.get("fill", "none") != "none":
                    is_smd = True
            elif tag == "rect":
                x, y = float(el.attrib.get("x", 0)), float(el.attrib.get("y", 0))
                rw, rh = float(el.attrib.get("width", 0)), float(el.attrib.get("height", 0))
                pt = (x + rw / 2.0, y + rh / 2.0)
                sw_s = re.sub(r"[^0-9.]", "", el.attrib.get("stroke-width", "0"))
                sw = float(sw_s) if sw_s else 0.0
                if sw == 0:
                    is_smd = True
            elif tag == "g":
                for ch in el:
                    ct = ch.tag.split("}")[-1]
                    if ct in ("circle", "ellipse"):
                        pt = (float(ch.attrib.get("cx", 0)), float(ch.attrib.get("cy", 0)))
                        break
                    if ct == "rect":
                        x, y = float(ch.attrib.get("x", 0)), float(ch.attrib.get("y", 0))
                        rw, rh = float(ch.attrib.get("width", 0)), float(ch.attrib.get("height", 0))
                        pt = (x + rw / 2.0, y + rh / 2.0)
                        break
            if pt is not None:
                ux, uy = apply_mat(M2, pt[0], pt[1])
                ids[eid] = ((ux - vx) * sx, (uy - vy) * sy, is_smd, c0, c1)
        if tag == "text":
            txt = "".join(el.itertext()).strip()
            if txt and len(txt) <= 16:
                try:
                    tx = float(el.attrib.get("x", 0))
                    ty = float(el.attrib.get("y", 0))
                    ux, uy = apply_mat(M2, tx, ty)
                    texts.append((txt, (ux - vx) * sx, (uy - vy) * sy))
                except ValueError:
                    pass
        for ch in el:
            walk(ch, M2, c0, c1)

    walk(root, [1.0, 0.0, 0.0, 1.0, 0.0, 0.0], False, False)
    return ids, texts, (w, h)


def min_1d_grid_err(vals: list[float]) -> tuple[float, float]:
    mods = sorted(((v % PITCH) + PITCH) % PITCH for v in vals)
    if len(mods) <= 1:
        return 0.0, (mods[0] if mods else 0.0)
    mg, gi = -1.0, 0
    for i in range(len(mods)):
        nxt = mods[(i + 1) % len(mods)]
        gap = (nxt - mods[i]) if i + 1 < len(mods) else (nxt + PITCH - mods[i])
        if gap > mg:
            mg, gi = gap, i
    span = PITCH - mg
    start = mods[(gi + 1) % len(mods)]
    return span / 2.0, (start + span / 2.0) % PITCH


def check_fritzing_grid(pts: list[tuple[float, float]]) -> tuple[bool, float]:
    if len(pts) < 2:
        return False, 999.0
    _, ox = min_1d_grid_err([p[0] for p in pts])
    _, oy = min_1d_grid_err([p[1] for p in pts])
    ml2 = 0.0
    for x, y in pts:
        dx = ((x - ox + PITCH / 2.0) % PITCH) - PITCH / 2.0
        dy = ((y - oy + PITCH / 2.0) % PITCH) - PITCH / 2.0
        ml2 = max(ml2, math.hypot(dx, dy))
    return ml2 <= TOL + 1e-9, ml2


def check_pcb_vs_bb_handedness(
    pcb_pts: list[tuple[float, float]],
    bb_pts: list[tuple[float, float]],
    pcb_sz: tuple[float, float],
    bb_sz: tuple[float, float],
) -> str:
    """
    Compare PCB pad positions to Breadboard pad positions to prove top-view handedness.
    Returns: 'direct_2d', 'direct_1d', 'mirror_2d', 'mirror_1d', 'ambig', or 'few'.
    """
    n = len(pcb_pts)
    if n < 2:
        return "few"
    px = [p[0] for p in pcb_pts]
    py = [p[1] for p in pcb_pts]
    bx = [p[0] for p in bb_pts]
    by = [p[1] for p in bb_pts]
    pmx, pmy = sum(px) / n, sum(py) / n
    bmx, bmy = sum(bx) / n, sum(by) / n
    max_area = max(abs((px[i] - pmx) * (py[j] - pmy) - (py[i] - pmy) * (px[j] - pmx)) for i in range(n) for j in range(n))

    if max_area > 2.0:
        def avg_err(mir: bool, deg: int) -> float:
            rad = math.radians(deg)
            c, s = math.cos(rad), math.sin(rad)
            tot = 0.0
            for i in range(n):
                dx, dy = px[i] - pmx, py[i] - pmy
                if mir:
                    dx = -dx
                rx, ry = c * dx - s * dy, s * dx + c * dy
                tot += math.hypot(rx - (bx[i] - bmx), ry - (by[i] - bmy))
            return tot / n

        bd = min(avg_err(False, d) for d in (0, 90, 180, 270))
        bm = min(avg_err(True, d) for d in (0, 90, 180, 270))
        if bd < 1.5 and bm > bd + 1.0:
            return "direct_2d"
        if bm < 1.5 and bd > bm + 1.0:
            return "mirror_2d"
        return "ambig"
    else:
        _, i0, i1 = max((math.hypot(px[i] - px[j], py[i] - py[j]), i, j) for i in range(n) for j in range(i + 1, n))
        pvx, pvy = px[i1] - px[i0], py[i1] - py[i0]
        bvx, bvy = bx[i1] - bx[i0], by[i1] - by[i0]
        pcx, pcy = pcb_sz[0] / 2.0 - pmx, pcb_sz[1] / 2.0 - pmy
        bcx, bcy = bb_sz[0] / 2.0 - bmx, bb_sz[1] / 2.0 - bmy
        cross_p = pvx * pcy - pvy * pcx
        cross_b = bvx * bcy - bvy * bcx
        if abs(cross_p) > 2.0 and abs(cross_b) > 2.0:
            return "direct_1d" if (cross_p * cross_b > 0) else "mirror_1d"
        return "ambig"


def norm_pin_tok(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", s.lower())


def check_silkscreen_labels(pins: list[tuple[float, float, str]], texts: list[tuple[str, float, float]]) -> tuple[int, int]:
    """Compare silkscreen <text> labels near pads to connector names. Returns (matched, checked)."""
    if not texts or not pins:
        return 0, 0
    pin_norms = [norm_pin_tok(nm) for _, _, nm in pins]
    matched = 0
    checked = 0
    for txt, tx, ty in texts:
        nt = norm_pin_tok(txt)
        if len(nt) < 2:
            continue
        # Only check texts that look like a pin name from this part
        if not any(nt == pn or (len(nt) >= 2 and len(pn) >= 2 and (nt in pn or pn in nt)) for pn in pin_norms):
            continue
        best_d, best_nm = min((math.hypot(tx - x, ty - y), nm) for x, y, nm in pins)
        if best_d <= 4.5:
            checked += 1
            bn = norm_pin_tok(best_nm)
            if nt == bn or nt in bn or bn in nt:
                matched += 1
    return matched, checked


def fritzing_kind(title: str, tags: list[str], off: bool) -> str:
    blob = (title + " " + " ".join(tags)).lower()
    if off:
        if re.search(r"\b(motor|servo|stepper)\b", blob):
            return "motor"
        if re.search(r"\b(speaker|piezo)\b", blob):
            return "audio"
        return "module"
    if re.search(r"\b(oled|tft|lcd|e-?paper|display|matrix|7-segment|alphanumeric|neopixel|dotstar|charlieplex)\b", blob):
        return "display"
    if re.search(r"\b(arduino|feather|trinket|itsybitsy|qt py|kb2040|teensy|pro mini|wemos|esp32|esp8266|rp2040|samd\d*|nrf52\d*|microcontroller|beagle|raspberry|pico|flora|gemma|lilypad|fio|pyboard|boarduino)\b", blob):
        return "board"
    if re.search(r"\b(sensor|bme\d+|bmp\d+|sht\d+|mcp9808|tmp\d+|dht\d+|am23\d+|mpu-?\d+|bno\d+|lsm\d+|adxl\d+|mma\d+|lis3\w*|vl53\w*|vl6180\w*|tsl\d+|veml\d+|apds\d+|bh1750|ina2\d+|acs712|hx711|ultrasonic|hc-?sr04|pir|hall|gas|sgp\d+|ccs811|scd\d+|soil|thermocouple|max318\d+|rfid|nfc|pn532|compass|hmc\d+|qmc\d+|baro\w*|accel\w*|gyro\w*|imu|lidar|tof|uv|color|light|proximity|microphone|mic)\b", blob):
        return "sensor"
    if re.search(r"\b(amp|amplifier|max98357\w*|pam8\d+|tpa20\d+|audio|mp3|vs1053|dac|i2s|midi)\b", blob):
        return "audio"
    if re.search(r"\b(motor|servo|stepper|drv88\d+|tb6612\w*|l298\w*|l293\w*|a4988|pca9685|pwm|driver|h-bridge|solenoid)\b", blob):
        return "driver"
    if re.search(r"\b(charger|lipo|boost|buck|powerboost|regulator|power|battery|solar)\b", blob):
        return "power"
    if re.search(r"\b(wifi|wi-fi|bluetooth|ble|lora|rfm\d+|nrf24\w*|xbee|zigbee|radio|fm|gps|cellular|fona|transceiver)\b", blob):
        return "wireless"
    return "module"


def clean_fritzing_name(title: str, source: str, stem: str) -> str:
    nm = re.sub(r"\s+", " ", title).strip()
    nm = re.sub(r"\s*\(fix\)\s*", " ", nm, flags=re.I).strip()
    if source == "adafruit":
        if not nm.lower().startswith("adafruit"):
            nm = "Adafruit " + nm
        # Normalize well-known names
        if "MAX98357A" in nm and "amplifier" in nm.lower():
            nm = "Adafruit MAX98357A amplifier"
        elif "OLED Monochrome 128x64 0.96 inch" in stem:
            nm = "Adafruit SSD1306 0.96 in OLED"
    else:
        if stem == "Arduino Nano3(fix)":
            nm = "Arduino Nano"
        elif stem == "hc-sr04_bf8299a_002":
            nm = "HC-SR04 ultrasonic sensor"
    nm = re.sub(r"\s+", " ", nm).strip()
    return nm[:115]


def disambiguate_fritzing_pins(
    pins_raw: list[tuple[int, int, str, str]],
    buses: list[set[str]],
) -> tuple[list[list], list[list[str]]]:
    """
    pins_raw: [(dx, dy, name, connector_id), ...]
    Returns (pins [[dx, dy, unique_name], ...], joined [[a, b], ...]).
    """
    counts: dict[str, int] = defaultdict(int)
    cid_to_name: dict[str, str] = {}
    out: list[list] = []
    for i, (dx, dy, raw_nm, cid) in enumerate(pins_raw):
        base = re.sub(r"\s+", " ", raw_nm).strip()[:58] or str(i + 1)
        c = counts[base]
        counts[base] += 1
        nm = base if c == 0 else f"{base} {c + 1}"
        while nm in cid_to_name.values():
            c += 1
            nm = f"{base} {c + 1}"
        cid_to_name[cid] = nm
        out.append([dx, dy, nm])

    joined: list[list[str]] = []
    seen_pairs = set()
    for bus in buses:
        members = [cid_to_name[c] for c in sorted(bus) if c in cid_to_name]
        if len(members) >= 2:
            head = members[0]
            for other in members[1:]:
                pair = tuple(sorted((head, other)))
                if pair not in seen_pairs:
                    seen_pairs.add(pair)
                    joined.append([head, other])
    return out, joined


def load_adafruit_step_index():
    rows = json.loads(SS_ADAFRUIT_JSON.read_text())
    by_pid: dict[str, list[list]] = defaultdict(list)
    by_name: dict[str, list] = {}

    def norm(s: str) -> str:
        return re.sub(r"[^a-z0-9]+", " ", s.lower()).strip()

    for row in rows:
        path = row[0]
        folder = path.split("/")[0]
        m = re.match(r"^(\d{2,5})\b", folder)
        if m:
            by_pid[m.group(1)].append(row)
        clean_folder = re.sub(r"^\d+\s+", "", folder)
        by_name[norm(clean_folder)] = row
        stem = re.sub(r"\.(step|stp)$", "", path.split("/")[-1], flags=re.I)
        by_name[norm(re.sub(r"^\d+\s+", "", stem))] = row
    return by_pid, by_name


def match_adafruit_step(title: str, stem: str, url: str, desc: str, bw: float, bl: float, by_pid, by_name) -> tuple[str, float] | None:
    def norm(s: str) -> str:
        return re.sub(r"[^a-z0-9]+", " ", s.lower()).strip()

    pids = re.findall(r"adafruit\.com/products?/(\d{2,5})\b", f"{url} {desc}")
    cands = []
    for pid in pids:
        if pid in by_pid:
            cands.extend(by_pid[pid])
    if not cands:
        for raw in (title, stem):
            k = norm(re.sub(r"^adafruit\s+", "", raw, flags=re.I))
            if k in by_name:
                cands.append(by_name[k])
                break
    for row in cands:
        rel_path = row[0]
        dims = row[1:4]
        # Verify two STEP dimensions roughly agree with PCB (bw, bl) within 35% + 8 mm
        d0, d1, d2 = dims
        options = [
            (min(abs(d1 - bw) + abs(d2 - bl), abs(d2 - bw) + abs(d1 - bl)), d0),
            (min(abs(d0 - bw) + abs(d2 - bl), abs(d2 - bw) + abs(d0 - bl)), d1),
            (min(abs(d0 - bw) + abs(d1 - bl), abs(d1 - bw) + abs(d0 - bl)), d2),
        ]
        options.sort(key=lambda t: t[0])
        err, h = options[0]
        if err <= max(8.0, 0.35 * (bw + bl)) and MIN_BODY_MM <= h <= MAX_BODY_MM:
            return rel_path, r2(h)
    return None


def extract_fritzing_source(
    source_tag: str,
    files: list[Path],
    used_ids: set[str],
    used_names: set[str],
    by_pid,
    by_name,
    report: dict,
) -> list[dict]:
    entries = []
    skipped = Counter()
    handedness_counts = Counter()
    silkscreen_disagreed = 0
    step_matched = 0
    guessed_heights = 0
    seen_color_sigs: set[tuple] = set()

    for fpath in sorted(files):
        try:
            if source_tag == "adafruit":
                with zipfile.ZipFile(fpath) as zf:
                    names = zf.namelist()
                    fzps = [n for n in names if n.endswith(".fzp")]
                    if not fzps:
                        skipped["no_fzp"] += 1
                        continue
                    fzp = ET.fromstring(zf.read(fzps[0]))
                    pl = fzp.find(".//views/pcbView/layers")
                    bl = fzp.find(".//views/breadboardView/layers")
                    if pl is None or not pl.attrib.get("image"):
                        skipped["no_pcb"] += 1
                        continue
                    pbase = Path(pl.attrib["image"]).name
                    pns = [n for n in names if n.endswith(pbase)]
                    if not pns:
                        skipped["no_pcb_svg"] += 1
                        continue
                    pcb_bytes = zf.read(pns[0])
                    bb_bytes = None
                    if bl is not None and bl.attrib.get("image"):
                        bbase = Path(bl.attrib["image"]).name
                        bns = [n for n in names if n.endswith(bbase)]
                        if bns:
                            bb_bytes = zf.read(bns[0])
                page_url = ADAFRUIT_FRITZING_PAGE_BASE + urllib.parse.quote(str(fpath.relative_to(ADAFRUIT_FRITZING)))
            else:
                fzp = ET.fromstring(fpath.read_bytes())
                pl = fzp.find(".//views/pcbView/layers")
                bl = fzp.find(".//views/breadboardView/layers")
                if pl is None or not pl.attrib.get("image"):
                    skipped["no_pcb"] += 1
                    continue
                psvg = FRITZING_PARTS / "svg" / "core" / pl.attrib["image"]
                if not psvg.exists():
                    skipped["no_pcb_svg"] += 1
                    continue
                pcb_bytes = psvg.read_bytes()
                bb_bytes = None
                if bl is not None and bl.attrib.get("image"):
                    bsvg = FRITZING_PARTS / "svg" / "core" / bl.attrib["image"]
                    if bsvg.exists():
                        bb_bytes = bsvg.read_bytes()
                page_url = FRITZING_CORE_PAGE_BASE + urllib.parse.quote(fpath.name)
        except Exception:
            skipped["parse_error"] += 1
            continue

        title = (fzp.findtext("title") or fpath.stem).strip()
        url_meta = (fzp.findtext("url") or "").strip()
        desc_meta = (fzp.findtext("description") or "").strip()
        fam_meta = ""
        for prop in fzp.findall(".//properties/property"):
            if prop.attrib.get("name") == "family":
                fam_meta = (prop.text or "").strip()
        tags = [t.text.strip().lower() for t in fzp.findall(".//tags/tag") if t.text]
        blob = f"{title} {fam_meta} {fpath.stem} {' '.join(tags)}"

        # Skip non-modules / passives / bare ICs / breadboards
        if source_tag == "core":
            title_fam = f"{title} {fam_meta} {fpath.stem}"
            is_board = bool(CORE_BOARD_RE.search(title_fam))
            if CORE_NON_PERFBOARD_RE.search(title_fam):
                skipped["non_perfboard_sbc_or_shield"] += 1
                continue
            if CORE_PASSIVE_RE.search(title_fam) or (CORE_BARE_IC_RE.search(title_fam) and not is_board) or not CORE_KEEP_RE.search(blob):
                skipped["not_module_or_passive"] += 1
                continue
            # Avoid duplicate variants in core
            if fpath.name in ("Arduino Nano3(icsp).fzp", "Arduino-Fio-v22(fix).fzp"):
                skipped["duplicate_variant"] += 1
                continue
        else:
            if ADAFRUIT_SKIP_RE.search(blob):
                skipped["non_perfboard_or_passive"] += 1
                continue

        # Parse SVGs
        try:
            pcb_ids, pcb_texts, (bw, bl_mm) = parse_fritzing_svg(pcb_bytes)
        except Exception:
            skipped["svg_parse_error"] += 1
            continue
        if bw <= 0 or bl_mm <= 0:
            skipped["empty_svg"] += 1
            continue

        bb_ids, bb_texts, bb_sz = ({}, [], (0.0, 0.0))
        if bb_bytes:
            try:
                bb_ids, bb_texts, bb_sz = parse_fritzing_svg(bb_bytes)
            except Exception:
                pass

        # Collect through-hole pads on copper0 (excluding SMD <rect sw=0> STEMMA QT pads)
        tht_all = []
        tht_male = []
        for conn in fzp.findall(".//connectors/connector"):
            cid = conn.attrib.get("id", "")
            nm = (conn.attrib.get("name") or "").strip()
            ct = conn.attrib.get("type", "")
            pp = conn.find(".//views/pcbView/p")
            if pp is None:
                continue
            psid = pp.attrib.get("svgId", "")
            if psid not in pcb_ids:
                continue
            x, y, is_smd, c0, _c1 = pcb_ids[psid]
            if is_smd or not c0:
                continue
            bp = conn.find(".//views/breadboardView/p")
            bsid = bp.attrib.get("svgId", "") if bp is not None else ""
            bxy = bb_ids[bsid][:2] if bsid in bb_ids else None
            rec = (x, y, nm, cid, ct, bxy)
            tht_all.append(rec)
            if ct != "female":
                tht_male.append(rec)

        # Prefer male header pins if female board-mounted sockets/terminals (e.g. MAX98357A speaker block) knock it off grid
        ok_all, _ = check_fritzing_grid([(r[0], r[1]) for r in tht_all])
        if ok_all:
            use_pins = tht_all
        else:
            ok_male, _ = check_fritzing_grid([(r[0], r[1]) for r in tht_male])
            if ok_male and len(tht_male) >= 2:
                use_pins = tht_male
            else:
                skipped["off_grid"] += 1
                continue

        # Deduplicate coincident pad coordinates
        seen_xy = set()
        dedup_pins = []
        for r in use_pins:
            kxy = (round(r[0], 2), round(r[1], 2))
            if kxy in seen_xy:
                continue
            seen_xy.add(kxy)
            dedup_pins.append(r)
        use_pins = dedup_pins
        if len(use_pins) < 2 or len(use_pins) > 48:
            skipped["pin_count_out_of_range"] += 1
            continue

        # Generic pin names check (> 25% generic -> skip)
        gen = sum(1 for r in use_pins if not r[2] or GENERIC_PIN_RE.match(r[2]))
        if gen > len(use_pins) / 4.0:
            skipped["generic_pin_names"] += 1
            continue

        # Handedness proof: PCB vs Breadboard + silkscreen text check
        paired_pcb = [(r[0], r[1]) for r in use_pins if r[5] is not None]
        paired_bb = [r[5] for r in use_pins if r[5] is not None]
        h_status = check_pcb_vs_bb_handedness(paired_pcb, paired_bb, (bw, bl_mm), bb_sz)
        handedness_counts[h_status] += 1
        if h_status in ("mirror_2d", "mirror_1d"):
            skipped["mirrored_pcb_vs_bb"] += 1
            continue

        # Silkscreen text consistency check (always check PCB texts; if handedness was ambig/few, require agreement or skip)
        pin_triples = [(r[0], r[1], r[2]) for r in use_pins]
        pm, pc = check_silkscreen_labels(pin_triples, pcb_texts)
        if pc >= 2 and pm < pc * 0.5:
            silkscreen_disagreed += 1
            skipped["silkscreen_disagreed"] += 1
            continue
        if h_status in ("ambig", "few"):
            # Could not prove handedness via breadboard geometry alone: check silkscreen labels
            bm_t, bc_t = check_silkscreen_labels([(r[5][0], r[5][1], r[2]) for r in use_pins if r[5]], bb_texts)
            if pc >= 2 and pm >= pc * 0.5:
                handedness_counts["proved_by_pcb_silk"] += 1
            elif bc_t >= 2 and bm_t >= bc_t * 0.5:
                handedness_counts["proved_by_bb_silk"] += 1
            else:
                skipped["unproven_handedness"] += 1
                continue

        # Snap to integer 2.54 mm grid with top-leftmost pin at [0, 0]
        min_x = min(r[0] for r in use_pins)
        min_y = min(r[1] for r in use_pins)
        use_pins.sort(key=lambda r: (round((r[0] - min_x) / PITCH), round((r[1] - min_y) / PITCH)))
        p0x, p0y = use_pins[0][0], use_pins[0][1]
        snapped = []
        for x, y, nm, cid, ct, _ in use_pins:
            dx = round((x - p0x) / PITCH)
            dy = round((y - p0y) / PITCH)
            snapped.append((dx, dy, nm, cid))
        snapped.sort(key=lambda r: (r[0], r[1]))

        if len({(dx, dy) for dx, dy, _, _ in snapped}) != len(snapped):
            skipped["snapped_hole_collision"] += 1
            continue

        # Body centre relative to pin 1 in +y down
        ax = bw / 2.0 - p0x
        ay = bl_mm / 2.0 - p0y

        # Check 7x9 cm board fit (rotate 90° CW if needed)
        xs_h = [dx for dx, _, _, _ in snapped]
        ys_h = [dy for _, dy, _, _ in snapped]
        span_x = max(xs_h) - min(xs_h) + 1
        span_y = max(ys_h) - min(ys_h) + 1
        off = bool(OFFBOARD_RE.search(title) or OFFBOARD_RE.search(fpath.stem))

        if not off and (span_x > MAX_BOARD_COLS_7X9 or span_y > MAX_BOARD_ROWS_7X9):
            if span_y <= MAX_BOARD_COLS_7X9 and span_x <= MAX_BOARD_ROWS_7X9:
                snapped = [(-dy, dx, nm, cid) for dx, dy, nm, cid in snapped]
                ax, ay = -ay, ax
                bw, bl_mm = bl_mm, bw
                span_x, span_y = span_y, span_x
            else:
                skipped["too_big_for_7x9"] += 1
                continue

        if not (MIN_BODY_MM <= bw <= MAX_BODY_MM and MIN_BODY_MM <= bl_mm <= MAX_BODY_MM):
            skipped["body_size_out_of_range"] += 1
            continue

        x0_b, x1_b = ax - bw / 2.0, ax + bw / 2.0
        y0_b, y1_b = ay - bl_mm / 2.0, ay + bl_mm / 2.0
        max_pin_d = max(dist_to_rect(dx * PITCH, dy * PITCH, x0_b, y0_b, x1_b, y1_b) for dx, dy, _, _ in snapped)
        if max_pin_d > MAX_PIN_BODY_DIST - 0.01:
            skipped["pin_far_from_body"] += 1
            continue

        # Parse <buses> for internally-joined pins (e.g. Arduino Nano GND + RESET pairs)
        buses: list[set[str]] = []
        for bus in fzp.findall(".//buses/bus"):
            cids = {nm.attrib.get("connectorId", "") for nm in bus.findall("./nodeMember") if nm.attrib.get("connectorId")}
            if len(cids) >= 2:
                buses.append(cids)
        pins, joined = disambiguate_fritzing_pins(snapped, buses)

        plain = clean_fritzing_name(title, source_tag, fpath.stem)
        # Collapse identical-pinout color/connector variants (e.g. Red/Green/Blue/White LED backpacks)
        base_title = COLOR_VARIANT_RE.sub("", plain).strip().lower()
        base_title = re.sub(r"\b(blue|red|green|white|yellow|orange|warm\s*white|cool\s*white|pure\s*green)\b", "", base_title, flags=re.I)
        base_title = re.sub(r"\s+", " ", base_title).strip()
        color_sig = (base_title, tuple((dx, dy, nm) for dx, dy, nm in pins), round(bw, 1), round(bl_mm, 1))
        if source_tag == "adafruit" and color_sig in seen_color_sigs:
            skipped["duplicate_color_variant"] += 1
            continue
        seen_color_sigs.add(color_sig)

        # Height: match Adafruit CAD Parts STEP (measured in batch below), else 3 mm + guess: true
        step_match = None
        if source_tag == "adafruit":
            step_match = match_adafruit_step(title, fpath.stem, url_meta, desc_meta, bw, bl_mm, by_pid, by_name)

        name = make_unique_name(plain, used_names, fpath.stem.replace("_", " "))
        eid = make_id("af" if source_tag == "adafruit" else "fz", fpath.stem, used_ids)
        kind = fritzing_kind(title, tags, off)

        entry: dict = {
            "id": eid,
            "name": name,
            "kind": kind,
            "pins": pins,
            "body": {"w": r2(bw), "l": r2(bl_mm), "h": 3.0},
            "at": [r2(ax), r2(ay)],
            "from": 1 if source_tag == "adafruit" else 2,
        }
        if joined:
            entry["joined"] = joined
        if off:
            entry["off"] = True
        if step_match is not None:
            entry["_af_step"] = step_match
        else:
            entry["guess"] = True
            guessed_heights += 1
        entries.append(entry)

    # Batch-measure matched Adafruit STEP files for height above PCB underside + attach `look`
    if source_tag == "adafruit":
        af_cache: dict[str, dict] = (
            json.loads(ADAFRUIT_STEP_HEIGHTS_CACHE.read_text()) if ADAFRUIT_STEP_HEIGHTS_CACHE.exists() else {}
        )
        need_af: dict[str, tuple[float, float]] = {}
        for e in entries:
            sm = e.get("_af_step")
            if sm:
                prev = af_cache.get(sm[0])
                if not prev or prev.get("reason", "").startswith(("majority", "ambig")):
                    need_af[sm[0]] = (float(e["body"]["w"]), float(e["body"]["l"]))
        if need_af:
            print(f"Fetching {len(need_af)} Adafruit STEP files (cached in {ADAFRUIT_STEP_CACHE})...", flush=True)
            items = sorted(need_af.items())
            with ThreadPoolExecutor(6) as pool:
                local_paths = list(pool.map(lambda it: download_adafruit_step(it[0]), items))
            af_jobs = []
            for (rel_path, (bw_i, bl_i)), lpath in zip(items, local_paths):
                if lpath is not None:
                    af_jobs.append((rel_path, str(lpath), bw_i, bl_i))
            print(f"Measuring {len(af_jobs)} Adafruit STEP files with occt-import-js...", flush=True)
            measured_af = measure_adafruit_steps_batch(af_jobs)
            af_cache.update(measured_af)
            ADAFRUIT_STEP_HEIGHTS_CACHE.write_text(json.dumps(af_cache, indent=2))

        af_clear = 0
        af_unclear = 0
        for e in entries:
            sm = e.pop("_af_step", None)
            if not sm:
                continue
            rel_path, fallback_h = sm
            look_url = adafruit_step_url(rel_path)
            if len(look_url) <= 300:
                e["look"] = look_url
            info = af_cache.get(rel_path)
            if info and info.get("clear") and MIN_BODY_MM <= float(info["height"]) <= MAX_BODY_MM:
                e["body"]["h"] = r2(float(info["height"]))
                e["from"] = 3
                step_matched += 1
                af_clear += 1
            else:
                h_use = float(info["height"]) if (info and MIN_BODY_MM <= float(info["height"]) <= MAX_BODY_MM) else fallback_h
                e["body"]["h"] = r2(h_use)
                e["guess"] = True
                e["from"] = 3
                guessed_heights += 1
                af_unclear += 1
        report["adafruit_step_clear"] = af_clear
        report["adafruit_step_unclear"] = af_unclear

    report[source_tag] = {
        "scanned": len(files),
        "kept": len(entries),
        "step_matched": step_matched,
        "guessed_heights": guessed_heights,
        "silkscreen_disagreed": silkscreen_disagreed,
        "handedness": dict(handedness_counts),
        "skipped": dict(skipped),
        "by_kind": dict(Counter(e["kind"] for e in entries)),
    }
    return entries


# =============================================================================
# Common 40 beginner parts & Missing parts list
# =============================================================================

COMMON_TARGETS = [
    # Exactly 40 beginner essentials in sensible order (common: 1..40)
    "Resistor 1/4 W",
    "Resistor 1/4 W, vertical",
    "Resistor 1/8 W",
    "LED 5 mm",
    "LED 3 mm",
    "LED 5 mm, 3-pin",
    "Push button 6 x 6 mm",
    "DIP switch 4-way",
    "Ceramic capacitor 5 mm",
    "Ceramic capacitor 10 mm",
    "Electrolytic capacitor 5 mm",
    "Electrolytic capacitor 6.3 mm",
    "Electrolytic capacitor 10 mm",
    "Film capacitor 7.2 x 2.5 mm",
    "Diode DO-41",
    "Diode DO-35",
    "Pin header 1 x 2",
    "Pin header 1 x 4",
    "Pin header 1 x 6",
    "Pin header 1 x 8",
    "Pin header 1 x 10",
    "Pin header 2 x 5",
    "Pin socket 1 x 4",
    "Pin socket 1 x 8",
    "DIP-8 chip",
    "Chip socket 8 pins",
    "DIP-14 chip",
    "Chip socket 14 pins",
    "DIP-16 chip",
    "Chip socket 16 pins",
    "TO-92 transistor, inline",
    "TO-220 transistor or regulator, vertical",
    "Arduino Nano",
    "Trimmer pot Bourns 3296W, multi-turn",
    "Screw terminal 2 pins, 5.08 mm (MKDS-1,5)",
    "Screw terminal 3 pins, 5.08 mm (MKDS-1,5)",
    "Buzzer 12 mm, 3 holes",
    "Crystal HC49-U, vertical",
    "JST-XH connector 2 pins",
    "HC-SR04 ultrasonic sensor",
    "Adafruit SSD1306 0.96 in OLED",
    "Adafruit MAX98357A amplifier",
]

MISSING_PARTS = [
    {"name": "ESP32-C3 / ESP32-S3 SuperMini", "why": "no open library has its pins"},
    {"name": "ESP32 DevKit V1 (30-pin / 38-pin)", "why": "no open library has its pins"},
    {"name": "Raspberry Pi Pico / Pico W", "why": "no open library has its pins"},
    {"name": "KY-040 rotary encoder module", "why": "no open library has its pins"},
    {"name": "TP4056 USB-C LiPo charger module", "why": "no open library has its pins"},
    {"name": "Generic 4-pin I2C OLED (0.96 in SSD1306)", "why": "no open library has its pins"},
    {"name": "Seeed XIAO ESP32-C3 / ESP32-S3 / RP2040", "why": "no open library with stated licence has on-grid pins"},
    {"name": "DC barrel jack (5.5 x 2.1 mm)", "why": "staggered flat-lug pins do not fit the 2.54 mm grid"},
    {"name": "5 mm 4-pin RGB LED", "why": "1.27 mm lead pitch does not fit the 2.54 mm grid without bending 4 leads"},
    {"name": "DHT22 / AM2302 sensor", "why": "no open library has verified 2.54 mm perfboard pins"},
    {"name": "LM2596 / MP1584 / MT3608 buck-boost module", "why": "no open library has its pins"},
    {"name": "L298N motor driver module", "why": "no open library has its pins"},
    {"name": "NodeMCU ESP8266", "why": "no open library has its pins"},
    {"name": "5 V relay breakout module", "why": "no open library has its pins"},
]


def assign_common(parts: list[dict]) -> list[str]:
    by_name = {p["name"]: p for p in parts}
    # Also find a 2-pin 5.08 mm screw terminal if present
    screw2 = next((p for p in parts if p["kind"] == "terminal" and len(p["pins"]) == 2), None)
    screw3 = next((p for p in parts if p["kind"] == "terminal" and len(p["pins"]) == 3), None)
    dip4_sw = next((p for p in parts if p["name"].startswith("DIP switch 4-way")), None)

    ordered: list[dict] = []
    seen = set()
    for target in COMMON_TARGETS:
        p = by_name.get(target)
        if p and p["id"] not in seen:
            ordered.append(p)
            seen.add(p["id"])
    for extra in (screw2, screw3, dip4_sw):
        if extra and extra["id"] not in seen:
            ordered.append(extra)
            seen.add(extra["id"])

    # Keep top 40
    ordered = ordered[:40]
    for rank, p in enumerate(ordered, start=1):
        p["common"] = rank
    return [p["name"] for p in ordered]


def main():
    used_ids: set[str] = set()
    used_names: set[str] = set()
    report: dict = {}

    print("Building KiCad entries...", flush=True)
    kicad_entries = build_kicad_entries(used_ids, used_names, report)
    print(f"  KiCad kept: {len(kicad_entries)}", flush=True)

    print("Loading Adafruit CAD Parts STEP index...", flush=True)
    by_pid, by_name = load_adafruit_step_index()

    print("Building Adafruit Fritzing entries...", flush=True)
    af_files = sorted((ADAFRUIT_FRITZING / "parts").glob("*.fzpz"))
    af_entries = extract_fritzing_source("adafruit", af_files, used_ids, used_names, by_pid, by_name, report)
    print(f"  Adafruit kept: {len(af_entries)} (STEP matched: {report['adafruit']['step_matched']})", flush=True)

    print("Building Fritzing Core entries...", flush=True)
    core_files = sorted((FRITZING_PARTS / "core").glob("*.fzp"))
    core_entries = extract_fritzing_source("core", core_files, used_ids, used_names, by_pid, by_name, report)
    print(f"  Fritzing core kept: {len(core_entries)}", flush=True)

    all_parts = kicad_entries + af_entries + core_entries
    common_names = assign_common(all_parts)

    # Sort: common first (by rank), then by kind, then by name
    all_parts.sort(key=lambda e: (0 if "common" in e else 1, e.get("common", 9999), e["kind"], e["name"].lower()))

    shelf = {
        "made": datetime.date.today().isoformat(),
        "credits": CREDITS,
        "parts": all_parts,
        "missing": MISSING_PARTS,
    }

    raw = json.dumps(shelf, separators=(",", ":"), ensure_ascii=False)
    out_path = Path(sys.argv[2]) if len(sys.argv) >= 3 and sys.argv[1] == "--out" else OUT_SHELF
    out_path.write_text(raw + "\n", encoding="utf-8")
    size_kb = len(raw.encode("utf-8")) / 1024.0

    report["total_parts"] = len(all_parts)
    report["file_size_bytes"] = len(raw.encode("utf-8"))
    report["file_size_kb"] = round(size_kb, 1)
    report["by_kind_total"] = dict(Counter(e["kind"] for e in all_parts))
    report["by_credit"] = dict(Counter(e["from"] for e in all_parts))
    report["guess_count"] = sum(1 for e in all_parts if e.get("guess"))
    report["off_count"] = sum(1 for e in all_parts if e.get("off"))
    report["common_names"] = common_names
    if out_path == OUT_SHELF:
        BUILD_REPORT.write_text(json.dumps(report, indent=2), encoding="utf-8")

    print(f"\nWrote {out_path} ({len(all_parts)} parts, {size_kb:.1f} KB)")
    print(f"Common ({len(common_names)}): {common_names[:8]} ...")
    print(f"By kind: {report['by_kind_total']}")
    print(f"Guesses: {report['guess_count']}, Off-board: {report['off_count']}")
    print(f"Report saved to {BUILD_REPORT}")


if __name__ == "__main__":
    main()
