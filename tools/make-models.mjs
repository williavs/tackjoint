#!/usr/bin/env node
/**
 * Bake shelf and board STEP 3D models into compact binary files under public/models/
 * plus public/models/index.json. Downloads are cached in ~/.cache/perfboard-models.
 *
 * Usage:
 *   node tools/make-models.mjs
 *   node tools/make-models.mjs --check
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_PBM_BYTES, MAX_PBM_TRIANGLES, packPbmDetailed } from "../src/core/pbm.ts";

const REPO_ROOT = path.resolve(new URL("..", import.meta.url).pathname);
const SHELF_PATH = path.join(REPO_ROOT, "public/shelf.json");
const BOARDS_DIR = path.join(REPO_ROOT, "public/boards");
const OUT_DIR = path.join(REPO_ROOT, "public/models");
const INDEX_PATH = path.join(OUT_DIR, "index.json");
const CACHE_DIR = process.env.PERFBOARD_MODEL_CACHE ?? path.join(os.homedir(), ".cache/perfboard-models");
const MAX_TRIANGLES = MAX_PBM_TRIANGLES, MAX_FILE_BYTES = MAX_PBM_BYTES, MAX_TOTAL_BYTES = 12_000_000;
const KICAD_LICENCE = "CC BY-SA 4.0 (KiCad Libraries License)";

function collectStepUrls() {
  const urls = new Set();
  for (const p of JSON.parse(fs.readFileSync(SHELF_PATH, "utf8")).parts ?? []) if (p.step?.url) urls.add(p.step.url);
  if (fs.existsSync(BOARDS_DIR)) {
    for (const fn of fs.readdirSync(BOARDS_DIR)) {
      if (!fn.endsWith(".3d.json")) continue;
      const b = JSON.parse(fs.readFileSync(path.join(BOARDS_DIR, fn), "utf8"));
      for (const p of (Array.isArray(b.parts) ? b.parts : Object.values(b.parts ?? {}))) if (p?.step?.url) urls.add(p.step.url);
    }
  }
  return [...urls].sort();
}

function stepMetaFromUrl(url) {
  const m = /\/repository\/files\/([^/]+)\/raw/.exec(url);
  if (m) {
    const rel = decodeURIComponent(m[1]);
    const slug = rel.replace(/\.3dshapes\//, "-").replace(/\.step$/i, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    return { cacheRel: rel, file: `${slug}.pbm`, source: `https://gitlab.com/kicad/libraries/kicad-packages3D/-/blob/master/${rel}`, licence: KICAD_LICENCE };
  }
  const h = crypto.createHash("sha256").update(url).digest("hex").slice(0, 16);
  return { cacheRel: `${h}.step`, file: `${h}.pbm`, source: url, licence: KICAD_LICENCE };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchStepCached(url, cacheRel) {
  const dest = path.join(CACHE_DIR, cacheRel);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return { path: dest, downloaded: false };
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const resp = await fetch(url, { headers: { "User-Agent": "perfboard-studio/make-models" } });
      if (resp.ok) {
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length === 0) throw new Error("empty body");
        const tmp = `${dest}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, dest);
        return { path: dest, downloaded: true };
      }
      if (resp.status !== 429 && resp.status < 500) throw new Error(`HTTP ${resp.status}`);
      const ra = Number(resp.headers.get("retry-after"));
      await sleep(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 1500 * 2 ** attempt);
    } catch (err) {
      if (attempt === 4) throw err;
      await sleep(1500 * 2 ** attempt);
    }
  }
  throw new Error(`failed to fetch ${url}`);
}

async function runBuild() {
  const { default: occtimportjs } = await import("occt-import-js");
  const occt = await occtimportjs();
  const urls = collectStepUrls();
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const models = {};
  const skipped = [];
  const usedFiles = new Set();
  let totalBytes = 0;
  let downloaded = 0;

  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    const meta = stepMetaFromUrl(url);
    if (usedFiles.has(meta.file)) {
      const h = crypto.createHash("sha256").update(url).digest("hex").slice(0, 6);
      meta.file = meta.file.replace(/\.pbm$/, `-${h}.pbm`);
    }
    let stepPath;
    try {
      const got = await fetchStepCached(url, meta.cacheRel);
      stepPath = got.path;
      if (got.downloaded) { downloaded++; await sleep(150); }
    } catch (err) { skipped.push({ url, reason: `download failed: ${err.message}`, triangles: 0 }); continue; }
    const res = occt.ReadStepFile(new Uint8Array(fs.readFileSync(stepPath)), null);
    if (!res?.success || !res.meshes?.length) { skipped.push({ url, reason: "occt read failed", triangles: 0 }); continue; }
    const rawTris = res.meshes.reduce((s, g) => s + Math.floor(g.index.array.length / 3), 0);
    if (rawTris <= 0 || rawTris > MAX_TRIANGLES) { skipped.push({ url, reason: `triangles=${rawTris} > ${MAX_TRIANGLES}`, triangles: rawTris }); continue; }
    let packed = packPbmDetailed(res, false);
    if (packed.bytes.byteLength > MAX_FILE_BYTES) packed = packPbmDetailed(res, true);
    if (packed.bytes.byteLength > MAX_FILE_BYTES) { skipped.push({ url, reason: `over ${MAX_FILE_BYTES} B after dedup (${packed.bytes.byteLength} B)`, triangles: packed.triangles }); continue; }

    usedFiles.add(meta.file);
    fs.writeFileSync(path.join(OUT_DIR, meta.file), packed.bytes);
    const sha256 = crypto.createHash("sha256").update(packed.bytes).digest("hex");
    totalBytes += packed.bytes.byteLength;
    models[url] = { file: meta.file, bytes: packed.bytes.byteLength, triangles: packed.triangles, bbox: packed.bbox, sha256, source: meta.source, licence: meta.licence };
    if ((i + 1) % 50 === 0 || i + 1 === urls.length) {
      console.log(`baked ${i + 1}/${urls.length} (kept=${Object.keys(models).length}, skipped=${skipped.length}, downloaded=${downloaded})`);
    }
  }

  for (const fn of fs.readdirSync(OUT_DIR)) {
    if (fn !== "index.json" && !usedFiles.has(fn)) fs.unlinkSync(path.join(OUT_DIR, fn));
  }
  const index = { version: 1, total_bytes: totalBytes, models, skipped };
  fs.writeFileSync(INDEX_PATH, JSON.stringify(index, null, 2) + "\n");

  const entries = Object.values(models).sort((a, b) => b.bytes - a.bytes);
  const sizes = entries.map(e => e.bytes).sort((a, b) => a - b);
  const median = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 0;
  console.log(`\nModel size summary: count=${entries.length} skipped=${skipped.length} total=${totalBytes} B (${(totalBytes / 1e6).toFixed(2)} MB) median=${median} B`);
  console.log("Top 10 largest:");
  for (const e of entries.slice(0, 10)) console.log(`  ${String(e.bytes).padStart(7)} B  ${String(e.triangles).padStart(6)} tris  ${e.file}`);
  if (skipped.length) {
    console.log("Skipped:");
    for (const s of skipped) console.log(`  ${s.reason}  ${s.url}`);
  }
}

function runCheck() {
  const problems = [];
  if (!fs.existsSync(INDEX_PATH)) { console.error("make-models check FAILED: missing public/models/index.json"); process.exit(1); }
  const idx = JSON.parse(fs.readFileSync(INDEX_PATH, "utf8"));
  const urls = collectStepUrls();
  const skippedUrls = new Set((idx.skipped ?? []).map(s => s.url));
  const referenced = new Set();
  let actualBytes = 0;

  for (const u of urls) {
    if (!idx.models?.[u] && !skippedUrls.has(u)) problems.push(`unlisted step.url: ${u}`);
  }
  for (const [u, m] of Object.entries(idx.models ?? {})) {
    referenced.add(m.file);
    const full = path.join(OUT_DIR, m.file);
    if (!fs.existsSync(full)) { problems.push(`missing file: ${m.file}`); continue; }
    const buf = fs.readFileSync(full);
    actualBytes += buf.length;
    if (buf.length !== m.bytes) problems.push(`byte mismatch for ${m.file}: index=${m.bytes} actual=${buf.length}`);
    if (buf.length > MAX_FILE_BYTES) problems.push(`file too large: ${m.file} (${buf.length} B > ${MAX_FILE_BYTES})`);
    if (buf.length < 40 || buf.subarray(0, 4).toString("ascii") !== MAGIC) problems.push(`bad magic: ${m.file}`);
    else {
      const tris = buf.readUInt32LE(8);
      if (tris !== m.triangles || tris > MAX_TRIANGLES) problems.push(`triangle mismatch for ${m.file}: index=${m.triangles} header=${tris}`);
    }
    const sha = crypto.createHash("sha256").update(buf).digest("hex");
    if (sha !== m.sha256) problems.push(`sha256 mismatch for ${m.file}`);
    if (!m.source || !m.licence || !Array.isArray(m.bbox) || m.bbox.length !== 6) problems.push(`incomplete metadata for ${u}`);
  }
  for (const fn of fs.readdirSync(OUT_DIR)) if (fn !== "index.json" && !referenced.has(fn)) problems.push(`unreferenced: ${fn}`);
  if (actualBytes !== idx.total_bytes) problems.push(`total_bytes mismatch: index=${idx.total_bytes} actual=${actualBytes}`);
  if (actualBytes >= MAX_TOTAL_BYTES) problems.push(`total bytes ${actualBytes} exceeds ${MAX_TOTAL_BYTES}`);
  if (problems.length) { console.error(`make-models check FAILED (${problems.length}):\n  - ${problems.slice(0, 20).join('\n  - ')}`); process.exit(1); }
  console.log(`make-models check ok: models=${referenced.size} skipped=${skippedUrls.size} bytes=${actualBytes} (${(actualBytes / 1e6).toFixed(2)} MB < 12.00 MB) max<=${MAX_FILE_BYTES / 1000} kB`);
}

if (process.argv.includes("--check")) runCheck();
else await runBuild();
