// Pure build + proof + STL grounding + readme + zip packaging for Case stage.
// Takes shellsmith functions by injection so the exact same code runs in the Vite web worker and in Node unit tests.
import type { Manifold, ManifoldToplevel } from "manifold-3d";
import {
  type Box3Mm,
  type CaseLid,
  type CasePlan,
  type CaseSettings,
  type PartGlass,
  type ShellsmithBoxParams,
  type ShellsmithPart,
  casePlan,
  plainCapBlocker,
  plainCaseWarning,
} from "./casePlan.ts";
import type { Board, Layout } from "./types.ts";

export interface CaseMesh {
  pos: Float32Array;
  idx: Uint32Array;
}

export interface ScrewSpec {
  name: string;
  r: number;
  tall: number;
  tap: number;
  insert: number;
  through: number;
  head: number;
}

export interface ShellsmithBoxOut {
  body: CaseMesh;
  bottom: CaseMesh;
  caps?: CaseMesh;
  capped?: { part: number | string; bit: number; cx: number; cy: number; d: number; df?: number }[];
  uncapped?: { part: number | string; bit: number; by: string; piece?: number }[];
  warn: string[];
  screws: number[][];
  standoffs: { size: "m2" | "m25" | "m3"; reach: number }[];
  reach?: number;
  size: number[];
  solid: Manifold;
  base: Manifold;
  height: number;
  lifts: number[][];
  parts: ShellsmithPart[];
}

export interface CaseEngine {
  DEFAULTS: Record<string, unknown>;
  box: (m: ManifoldToplevel, p: any, parts: any[]) => ShellsmithBoxOut;
  capClear?: (w: number, tol?: number) => number;
  mark: () => number;
  release: (from: number) => void;
  SCREWS: Record<"m2" | "m25" | "m3", ScrewSpec>;
  buy: (s: ScrewSpec, reach: number, insert: boolean) => string;
  stl: (m: CaseMesh, left: boolean) => ArrayBuffer;
  zip: (files: { name: string; data: Uint8Array }[]) => Uint8Array;
}

export interface CaseCollision {
  id: string;
  label: string;
  mm3: number;
}

export interface CaseBlockedOpening {
  partId: string;
  label: string;
  mm3: number;
}

export const DEEP_DISPLAY_MM = 5;
export interface CaseUnreachableOpening { partId: string; label: string; depthMm: number; holeMm: number; reason?: string }
export interface CaseDisplayDepth { partId: string; label: string; depthMm: number }

export interface CaseProof {
  ok: boolean;
  bodyValid: boolean;
  bottomValid: boolean;
  bodyLumps: number;
  bottomLumps: number;
  maxOverlapMm3: number;
  collisions: CaseCollision[];
  blockedOpenings: CaseBlockedOpening[];
  unreachable: CaseUnreachableOpening[];
  capped: string[];
  displayDepths: CaseDisplayDepth[];
  thinWall: boolean;
  bottomOverhang: boolean;
  errors: string[];
  downloadBlocked: boolean;
}

export interface CaseBuildResult {
  plan: CasePlan;
  body: CaseMesh;
  bottom: CaseMesh;
  caps?: CaseMesh;
  capsCount: number;
  size: [number, number, number];
  height: number;
  lifts: [number, number][];
  screwsCount: number;
  screwReach?: number;
  standoffs: { size: "m2" | "m25" | "m3"; reach: number }[];
  warnings: string[];
  proof: CaseProof;
  ms: number;
}

const OVERLAP_TOL_MM3 = 0.05;
const PROBE_TOL_MM3 = 0.05;
const MIN_WALL_MM = 1.2;
const BOTTOM_OVERHANG_TOL_MM = 0.3;

function cubeFromBox(m: ManifoldToplevel, b: Box3Mm, dz = 0): Manifold {
  const dx = Math.max(0.01, b.x1 - b.x0);
  const dy = Math.max(0.01, b.y1 - b.y0);
  const dzh = Math.max(0.01, b.z1 - b.z0);
  return m.Manifold.cube([dx, dy, dzh]).translate([b.x0, b.y0, b.z0 + dz]);
}

function isSingleValid(s: Manifold): { valid: boolean; lumps: number } {
  if (s.isEmpty()) return { valid: false, lumps: 0 };
  if (String(s.status()) !== "NoError") return { valid: false, lumps: 0 };
  if (s.volume() <= 1) return { valid: false, lumps: 0 };
  const lumps = s.decompose().length;
  return { valid: lumps === 1, lumps };
}

function checkThinWalls(r: ShellsmithBoxOut, p: ShellsmithBoxParams): boolean {
  if (p.wall < MIN_WALL_MM - 1e-6 || p.floor < MIN_WALL_MM - 1e-6) return true;
  const baseBb = r.base.boundingBox();
  if (baseBb.max[2] - baseBb.min[2] < MIN_WALL_MM - 0.05) return true;
  const bodyBb = r.solid.boundingBox();
  if (p.lid !== "slide" && bodyBb.max[2] - r.height < MIN_WALL_MM - 0.05) return true;

  // Check horizontal wall slices at 3 heights inside the cavity (away from floor lip & roof).
  const loZ = Math.min(r.height * 0.3, Math.max(3.5, r.height * 0.25));
  const midZ = r.height * 0.5;
  const hiZ = Math.max(r.height * 0.72, r.height - 2.2);
  const zs = [loZ, midZ, hiZ].filter(z => z > 0.5 && z < r.height - 0.5);
  // Half of 1.2 mm less a small facet tolerance (0.04 mm) for curved arcs on 1.2 mm walls
  const halfMin = MIN_WALL_MM / 2 - 0.04;
  for (const z of zs) {
    const slice = r.solid.slice(z);
    if (slice.isEmpty()) continue;
    for (const lump of slice.decompose()) {
      if (lump.area() < 3) continue; // skip tiny internal corner ribs
      if (lump.offset(-halfMin, "Round").isEmpty()) return true;
    }
  }
  return false;
}

function checkBottomOverhang(m: ManifoldToplevel, r: ShellsmithBoxOut, slide: boolean): boolean {
  // For a sliding lid, base is the top lid (whose pull edge stands out past +x by design), not a bottom plate.
  if (slide) return false;
  // Fill top openings so bodyOutline is the outer XY silhouette of the body (preserving concave 'hug' bays).
  const outerRings = (r.solid.project().toPolygons() as [number, number][][]).filter(ring =>
    ring.reduce((s, a, i) => s + a[0] * ring[(i + 1) % ring.length][1] - ring[(i + 1) % ring.length][0] * a[1], 0) > 0,
  );
  if (outerRings.length === 0) return false;
  const bodyOutline = new m.CrossSection(outerRings, "Positive");
  const extra = r.base.project().subtract(bodyOutline.offset(BOTTOM_OVERHANG_TOL_MM, "Round"));
  return !extra.isEmpty() && extra.area() > 0.05;
}

/** Shift a mesh so min.z === 0; optionally flip 180 deg around X (preserving outward winding) so the flat top sits on z = 0. */
export function groundMesh(mesh: CaseMesh, flipTopDown = false): CaseMesh {
  const n = mesh.pos.length / 3;
  let minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    const z = mesh.pos[i * 3 + 2];
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minZ)) return { pos: new Float32Array(mesh.pos), idx: new Uint32Array(mesh.idx) };
  const pos = new Float32Array(mesh.pos.length);
  if (flipTopDown) {
    // Rotate 180 deg around X: (x, y, z) -> (x, -y, maxZ - z). Det = +1, so triangle winding stays outward.
    for (let i = 0; i < n; i++) {
      pos[i * 3] = mesh.pos[i * 3];
      pos[i * 3 + 1] = -mesh.pos[i * 3 + 1];
      pos[i * 3 + 2] = maxZ - mesh.pos[i * 3 + 2];
    }
  } else {
    for (let i = 0; i < n; i++) {
      pos[i * 3] = mesh.pos[i * 3];
      pos[i * 3 + 1] = mesh.pos[i * 3 + 1];
      pos[i * 3 + 2] = mesh.pos[i * 3 + 2] - minZ;
    }
  }
  return { pos, idx: new Uint32Array(mesh.idx) };
}

/** Build the case with shellsmith and run all proof checks before releasing Manifold handles. */
export function buildAndProveCase(
  m: ManifoldToplevel,
  engine: CaseEngine,
  board: Board,
  layout: Layout,
  rawSettings?: Partial<CaseSettings>,
  partGlass?: Record<string, PartGlass>,
): CaseBuildResult {
  const t0 = performance.now();
  const plan = casePlan(board, layout, rawSettings, partGlass, engine.capClear);
  if (plan.empty) {
    throw new Error("Place a part first.");
  }

  const from = engine.mark();
  try {
    const fullParams = { ...engine.DEFAULTS, ...plan.params };
    // Clone parts so shellsmith's hull caching doesn't mutate plan.parts across runs
    const runParts = plan.parts.map(p => ({ ...p, matrix: [...p.matrix] }));
    const r = engine.box(m, fullParams, runParts);

    // 1. Single valid solids
    const bodyChk = isSingleValid(r.solid);
    const botChk = isSingleValid(r.base);

    // Compute per-part Z lift applied by mount.ts hang()
    const partDz = plan.parts.map((orig, i) => (r.parts[i]?.matrix[14] ?? orig.matrix[14]) - orig.matrix[14]);

    // 2. Exact real-part overlap checks against both body and bottom
    let maxOverlapMm3 = 0;
    const collisions: CaseCollision[] = [];
    for (const spec of plan.realSolids) {
      const dz = partDz[spec.partIndex] ?? 0;
      const pieces: Manifold[] = spec.boxes.map(b => cubeFromBox(m, b, dz));
      if (spec.cylinder) {
        const c = spec.cylinder;
        const cyl = m.Manifold.cylinder(c.len, c.r, c.r, 24, true);
        const oriented = c.axis === "x" ? cyl.rotate([0, 90, 0]) : c.axis === "y" ? cyl.rotate([90, 0, 0]) : cyl;
        pieces.push(oriented.translate([c.cx, c.cy, c.cz + dz]));
      }
      const partSolid = pieces.length === 1 ? pieces[0] : m.Manifold.union(pieces);
      const vBody = partSolid.intersect(r.solid).volume();
      const vBot = partSolid.intersect(r.base).volume();
      const v = Math.max(vBody, vBot);
      if (v > maxOverlapMm3) maxOverlapMm3 = v;
      if (v > OVERLAP_TOL_MM3) {
        collisions.push({ id: spec.id, label: spec.label, mm3: Math.round(v * 100) / 100 });
      }
    }

    // 3. Opening clearance probes
    const blockedOpenings: CaseBlockedOpening[] = [];
    const slide = plan.effectiveLid === "slide";
    const shellForTop = slide ? r.solid.add(r.base) : r.solid;
    for (const pr of plan.probes) {
      const dz = partDz[pr.partIndex] ?? 0;
      let probe: Manifold;
      if (pr.kind === "top-rect") {
        const pw = Math.max(0.5, pr.w * 0.65);
        const ph = Math.max(0.5, pr.h * 0.65);
        const spanZ = plan.params.wall + 14;
        probe = m.Manifold.cube([pw, ph, spanZ]).translate([pr.cx - pw / 2, pr.cy - ph / 2, r.height - 0.3]);
      } else if (pr.kind === "top-round") {
        const rx = Math.max(0.25, pr.w * 0.32), ry = Math.max(0.25, pr.h * 0.32);
        const spanZ = plan.params.wall + 14;
        const cyl = m.Manifold.cylinder(spanZ, rx, rx, 24);
        probe = (Math.abs(rx - ry) > 1e-4 ? cyl.scale([1, ry / rx, 1]) : cyl).translate([pr.cx, pr.cy, r.height - 0.3]);
      } else if (pr.kind === "wall-round" && pr.wall) {
        const rad = Math.max(0.25, pr.w * 0.3);
        const reach = plan.params.wall + 30;
        const cyl = m.Manifold.cylinder(reach, rad, rad, 24);
        if (pr.wall === "right") probe = cyl.rotate([0, 90, 0]).translate([pr.fromEdge + 0.4, pr.cy, pr.cz + dz]);
        else if (pr.wall === "left") probe = cyl.rotate([0, -90, 0]).translate([pr.fromEdge - 0.4, pr.cy, pr.cz + dz]);
        else if (pr.wall === "far") probe = cyl.rotate([-90, 0, 0]).translate([pr.cx, pr.fromEdge + 0.4, pr.cz + dz]);
        else probe = cyl.rotate([90, 0, 0]).translate([pr.cx, pr.fromEdge - 0.4, pr.cz + dz]);
      } else {
        const pw = Math.max(0.5, pr.w * 0.55);
        const ph = Math.max(0.5, pr.h * 0.55);
        const reach = plan.params.wall + 35;
        if (pr.wall === "right") {
          probe = m.Manifold.cube([reach, pw, ph]).translate([pr.fromEdge + 0.4, pr.cy - pw / 2, pr.cz + dz - ph / 2]);
        } else if (pr.wall === "left") {
          probe = m.Manifold.cube([reach, pw, ph]).translate([pr.fromEdge - 0.4 - reach, pr.cy - pw / 2, pr.cz + dz - ph / 2]);
        } else if (pr.wall === "far") {
          probe = m.Manifold.cube([pw, reach, ph]).translate([pr.cx - pw / 2, pr.fromEdge + 0.4, pr.cz + dz - ph / 2]);
        } else {
          probe = m.Manifold.cube([pw, reach, ph]).translate([pr.cx - pw / 2, pr.fromEdge - 0.4 - reach, pr.cz + dz - ph / 2]);
        }
      }
      const target = pr.kind.startsWith("top-") ? shellForTop : r.solid;
      const hitVol = probe.intersect(target).volume();
      if (hitVol > PROBE_TOL_MM3) {
        blockedOpenings.push({ partId: pr.partId, label: pr.label, mm3: Math.round(hitVol * 100) / 100 });
      }
    }

    // 4. Wall thickness >= 1.2 mm check
    const thinWall = checkThinWalls(r, plan.params);

    // 5. Bottom plate must not stand out beyond the body's outline by more than 0.3 mm
    const bottomOverhang = checkBottomOverhang(m, r, slide);

    const errors: string[] = [];
    if (!bodyChk.valid || !botChk.valid) {
      errors.push("The case did not build as single solid pieces. Try a thicker wall or more room around parts.");
    }
    if (collisions.length > 0) {
      const names = collisions.map(c => c.label).slice(0, 3).join(", ");
      errors.push(`The case overlaps ${names}. Increase Room around parts or adjust openings.`);
    }
    if (blockedOpenings.length > 0) {
      const names = blockedOpenings.map(b => b.label).slice(0, 3).join(", ");
      errors.push(`The opening for ${names} is blocked. Make the opening larger or move nearby parts.`);
    }
    if (thinWall) {
      errors.push("Part of the wall is thinner than 1.2 mm. Increase the Wall slider.");
    }
    if (bottomOverhang) {
      errors.push("The bottom plate sticks out past the case wall. Check the wall openings or try another wall.");
    }

    // Outer size combining body + bottom (total assembled envelope in mm)
    const assembled = r.solid.add(r.base).boundingBox();
    // 6. Reach check for top openings over buttons and knobs (shellsmith fingertip dip rule: w*w/64), plus glass depth for display windows
    const cappedBits = new Set((r.capped ?? []).map(c => `${c.part}:${c.bit}`));
    const uncappedBits = new Map((r.uncapped ?? []).map(u => [`${u.part}:${u.bit}`, plainCapBlocker(u.by, plan.pieceLabels, u.piece)]));
    const unreachable: CaseUnreachableOpening[] = [];
    const capped: string[] = [];
    const displayDepths: CaseDisplayDepth[] = [];
    for (const row of plan.rows) {
      if (row.category === "display" && row.opening === "window") {
        const pr = plan.probes.find(p => p.partId === row.id && (p.kind === "top-rect" || p.kind === "top-round"));
        if (pr) {
          const depth = assembled.max[2] - (pr.cz + (partDz[pr.partIndex] ?? 0));
          displayDepths.push({ partId: row.id, label: row.label, depthMm: Math.round(depth * 10) / 10 });
        }
        continue;
      }
      if (row.category !== "button" && row.category !== "knob") continue;
      const pr = plan.probes.find(p => p.partId === row.id && (p.kind === "top-rect" || p.kind === "top-round"));
      const spec = pr ? plan.realSolids.find(s => s.id === row.id) : undefined;
      if (!pr || !spec || !spec.boxes.length) continue;
      const sp = plan.parts[pr.partIndex];
      const bitKey = sp && pr.bitIndex !== undefined ? `${sp.id}:${pr.bitIndex}` : undefined;
      if (row.category === "button" && bitKey && cappedBits.has(bitKey)) {
        capped.push(row.id);
        continue;
      }
      const dz = partDz[spec.partIndex] ?? 0;
      const tipZ = pr.cz > 0 ? pr.cz : Math.max(spec.boxes[0].z1, spec.cylinder?.axis === "z" ? spec.cylinder.cz + spec.cylinder.len / 2 : -Infinity);
      const holeMm = Math.min(pr.w, pr.h), depth = assembled.max[2] - (tipZ + dz);
      if (depth > (holeMm * holeMm) / 64) {
        const reason = row.category === "button" && bitKey ? uncappedBits.get(bitKey) : undefined;
        unreachable.push({ partId: row.id, label: row.label, depthMm: Math.round(depth * 10) / 10, holeMm: Math.round(holeMm * 10) / 10, ...(reason ? { reason } : {}) });
      }
    }

    const downloadBlocked = !bodyChk.valid || !botChk.valid || collisions.length > 0;
    const proof: CaseProof = {
      ok: errors.length === 0,
      bodyValid: bodyChk.valid,
      bottomValid: botChk.valid,
      bodyLumps: bodyChk.lumps,
      bottomLumps: botChk.lumps,
      maxOverlapMm3: Math.round(maxOverlapMm3 * 1000) / 1000,
      collisions,
      blockedOpenings,
      unreachable,
      capped,
      displayDepths,
      thinWall,
      bottomOverhang,
      errors,
      downloadBlocked,
    };

    const size: [number, number, number] = [
      Math.round((assembled.max[0] - assembled.min[0]) * 10) / 10,
      Math.round((assembled.max[1] - assembled.min[1]) * 10) / 10,
      Math.round((assembled.max[2] - assembled.min[2]) * 10) / 10,
    ];

    const warnings = [...new Set(r.warn.map(w => plainCaseWarning(w, plan.pieceLabels)))];
    const lifts: [number, number][] = r.lifts.map(([id, z]) => [id, z]);

    return {
      plan,
      body: r.body,
      bottom: r.bottom,
      ...(r.caps ? { caps: r.caps } : {}),
      capsCount: r.capped?.length ?? 0,
      size,
      height: r.height,
      lifts,
      screwsCount: r.screws.length,
      screwReach: r.reach,
      standoffs: r.standoffs,
      warnings,
      proof,
      ms: Math.round(performance.now() - t0),
    };
  } finally {
    engine.release(from);
  }
}

const LID_LABELS: Record<CaseLid, string> = {
  screws: "Screws (bottom plate)",
  snap: "Snaps (bottom plate)",
  press: "Pressed (bottom plate)",
  slide: "Slides (top lid)",
};

export function formatScrewsLines(result: CaseBuildResult, engine: Pick<CaseEngine, "SCREWS" | "buy">): string[] {
  const lines: string[] = [];
  if (result.screwsCount > 0 && result.screwReach !== undefined) {
    const desc = engine.buy(engine.SCREWS[result.plan.params.screw], result.screwReach, false).replace(/×/g, "x");
    lines.push(`${result.screwsCount} x ${desc} (for the bottom plate)`);
  }
  for (const size of ["m2", "m25", "m3"] as const) {
    const ss = result.standoffs.filter(s => s.size === size);
    if (ss.length === 0) continue;
    const minReach = Math.min(...ss.map(s => s.reach));
    const len = [3, 4, 5, 6, 8, 10, 12].filter(l => l <= minReach).pop() ?? 4;
    lines.push(`${ss.length} x ${engine.SCREWS[size].name} x ${len} mm pan head screws (for the board corner holes)`);
  }
  return lines;
}

export function formatReadMe(
  boardName: string,
  result: CaseBuildResult,
  engine: Pick<CaseEngine, "SCREWS" | "buy">,
): string {
  const [sx, sy, sz] = result.size.map(v => Math.round(v));
  const slide = result.plan.effectiveLid === "slide";
  const screwLines = formatScrewsLines(result, engine);
  const out: string[] = [
    `${boardName} case`,
    "",
    `Outside size: ${sx} x ${sy} x ${sz} mm`,
    `How it closes: ${LID_LABELS[result.plan.effectiveLid]}`,
    `Shape: ${result.plan.effectiveShape === "hug" ? "Hugs the parts" : "Rounded box"}`,
    `Wall: ${result.plan.settings.wall.toFixed(1)} mm, room around parts: ${result.plan.settings.room.toFixed(1)} mm`,
    "",
    "Screws needed",
    ...(screwLines.length > 0 ? screwLines.map(l => `- ${l}`) : ["- None"]),
    "",
    "How to print each piece (all STLs are in mm with bottom on z = 0)",
    slide
      ? "- body.stl: flat floor down on the print bed, no supports needed."
      : "- body.stl: flat top down on the print bed (already flipped for printing), no supports needed.",
    slide
      ? "- bottom.stl: sliding lid lying flat on the print bed."
      : "- bottom.stl: flat outside face down on the print bed, lip and posts pointing up.",
    ...(result.caps ? [result.capsCount > 0 ? `- caps.stl: Print ${result.capsCount} button ${result.capsCount === 1 ? "cap" : "caps"} (flat flange down on the print bed).` : "- caps.stl: flat flange down on the print bed."] : []),
    "",
    "Before you print the full case",
    "These fits are not proven on a printer yet. Print the small test piece first and check the fit.",
  ];

  if (result.plan.guesses.length > 0 || result.plan.settings.cornerHoles) {
    out.push("", "Sizes marked as guesses (measure these on your real hardware before trusting clearances)");
    for (const g of result.plan.guesses) out.push(`- ${g}`);
    if (result.plan.settings.cornerHoles) {
      out.push(`- Corner holes (${result.plan.settings.holeSize} mm, ${result.plan.settings.holeInset} mm from the edge)`);
    }
  }

  out.push("", "Case geometry: shellsmith, GPL-3.0.");
  return out.join("\n") + "\n";
}

export function safeZipBaseName(boardName: string): string {
  const clean = boardName.replace(/[<>:"/\\|?*\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim();
  return clean || "board";
}

export function packCaseZip(
  engine: Pick<CaseEngine, "SCREWS" | "buy" | "stl" | "zip">,
  boardName: string,
  result: CaseBuildResult,
): { fileName: string; bytes: Uint8Array } {
  const slide = result.plan.effectiveLid === "slide";
  const bodyGrounded = groundMesh(result.body, !slide);
  const bottomGrounded = groundMesh(result.bottom, false);
  const files: { name: string; data: Uint8Array }[] = [
    { name: "body.stl", data: new Uint8Array(engine.stl(bodyGrounded, false)) },
    { name: "bottom.stl", data: new Uint8Array(engine.stl(bottomGrounded, false)) },
  ];
  if (result.caps) {
    files.push({ name: "caps.stl", data: new Uint8Array(engine.stl(groundMesh(result.caps, false), false)) });
  }
  const readme = formatReadMe(boardName, result, engine);
  files.push({ name: "read me.txt", data: new TextEncoder().encode(readme) });
  return {
    fileName: `${safeZipBaseName(boardName)} case.zip`,
    bytes: engine.zip(files),
  };
}
