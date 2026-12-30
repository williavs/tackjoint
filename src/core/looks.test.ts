import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  LOOK_BODY_ALLOW,
  LOOK_BODY_TOL_MM,
  LOOK_MAX_PIN_ERR_MM,
  LOOK_MAX_SCALE_DRIFT,
  LOOK_PITCH_MM,
  type ArtPin,
  type LookIndex,
  alignArtToShelf,
  canonicalPinTokens,
  fitSimilarity2D,
  isAllowedLookLicence,
  lookBodyDiffMm,
  nearestPointOnPolygon2D,
  pointInPolygon2D,
  rotateArtPoint,
  triangulatePolygon2D,
  validateLookIndex,
} from "./looks.ts";
import { type ShelfFile, shelfToPart } from "./shelf.ts";
import type { OnboardPart, Pin } from "./types.ts";
import { buildPerfwrightOverrideDef, getPartScreenGlassMm, getSharedLookGeometries } from "../lookCache.ts";
import { makeCatalog } from "../third_party/perfwright/core/doc.mjs";
import { partNode } from "../third_party/perfwright/core/scene.mjs";

const REPO_ROOT = path.resolve(new URL("../..", import.meta.url).pathname);

// 1. fitSimilarity2D exact + noisy recovery
{
  const pairs = [
    { u: 2, v: 3, sx: 0, sy: 0 },
    { u: 12, v: 3, sx: 10.1, sy: 0 },
    { u: 2, v: 13, sx: 0, sy: 10.1 },
    { u: 12, v: 13, sx: 10.1, sy: 10.1 },
  ];
  const fit = fitSimilarity2D(pairs);
  assert.ok(fit);
  assert.ok(Math.abs(fit.scale - 1.01) < 1e-9);
  assert.ok(Math.abs(fit.tx - -2.02) < 1e-9);
  assert.ok(Math.abs(fit.ty - -3.03) < 1e-9);
  assert.ok(fit.maxErrMm < 1e-9);
  assert.equal(fitSimilarity2D([pairs[0]]), null, "single pin cannot determine scale");
}

// 2. rotateArtPoint all 4 rotations preserve corners
{
  assert.deepEqual(rotateArtPoint(2, 5, 20, 40, 0), [2, 5]);
  assert.deepEqual(rotateArtPoint(2, 5, 20, 40, 90), [35, 2]);
  assert.deepEqual(rotateArtPoint(2, 5, 20, 40, 180), [18, 35]);
  assert.deepEqual(rotateArtPoint(2, 5, 20, 40, 270), [5, 18]);
}

// 3. alignArtToShelf across all 4 rotations (0, 90, 180, 270) + duplicate pins (GND, GND 2)
{
  const shelfPins: Pin[] = [
    [0, 0, "VCC"],
    [0, 1, "GND"],
    [0, 2, "SCL"],
    [0, 3, "SDA"],
    [4, 0, "3V3"],
    [4, 1, "GND 2"],
    [4, 2, "TX"],
    [4, 3, "RX"],
  ];
  const artW = 16;
  const artH = 20;
  const baseOx = 2.0;
  const baseOy = 3.0;
  // Build art pins in each of the 4 source rotations and confirm alignArtToShelf recovers exact rotDeg, origin, size
  for (const wantRot of [0, 90, 180, 270] as const) {
    const invRot = ((360 - wantRot) % 360) as 0 | 90 | 180 | 270;
    const srcW = wantRot === 90 || wantRot === 270 ? artH : artW;
    const srcH = wantRot === 90 || wantRot === 270 ? artW : artH;
    const artPins: ArtPin[] = shelfPins.map(([dx, dy, name]) => {
      const u = baseOx + dx * LOOK_PITCH_MM;
      const v = baseOy + dy * LOOK_PITCH_MM;
      const [ax, ay] = rotateArtPoint(u, v, artW, artH, invRot);
      return { x: ax, y: ay, name: name.replace(/ \d+$/, "") };
    });
    const res = alignArtToShelf(shelfPins, artPins, srcW, srcH);
    assert.equal(res.ok, true, `rot=${wantRot} failed: ${res.ok ? "" : res.reason}`);
    if (res.ok) {
      assert.equal(res.rotDeg, wantRot);
      assert.ok(Math.abs(res.scale - 1.0) < 1e-4);
      assert.ok(res.maxErrMm < 0.001);
      assert.ok(Math.abs(res.originMm[0] - -baseOx) < 0.02);
      assert.ok(Math.abs(res.originMm[1] - -baseOy) < 0.02);
      assert.deepEqual(res.sizeMm, [artW, artH]);
    }
  }
}

// 4. Scale drift gate (+-2%) and pin error gate (<= 0.35 mm)
{
  const shelfPins: Pin[] = [
    [0, 0, "VCC"],
    [1, 0, "GND"],
    [2, 0, "SCL"],
    [3, 0, "SDA"],
  ];
  // Scale 1.015 (within 2%) -> accepted
  const okScale: ArtPin[] = shelfPins.map(([dx, dy, name]) => ({
    x: 2 + (dx * LOOK_PITCH_MM) / 1.015,
    y: 2 + (dy * LOOK_PITCH_MM) / 1.015,
    name,
  }));
  const rOk = alignArtToShelf(shelfPins, okScale, 20, 20);
  assert.equal(rOk.ok, true, "1.5% scale drift must be accepted");

  // Scale 1.03 (outside 2%) -> rejected
  const badScale: ArtPin[] = shelfPins.map(([dx, dy, name]) => ({
    x: 2 + (dx * LOOK_PITCH_MM) / 1.03,
    y: 2 + (dy * LOOK_PITCH_MM) / 1.03,
    name,
  }));
  const rBadScale = alignArtToShelf(shelfPins, badScale, 20, 20);
  assert.equal(rBadScale.ok, false, "3% scale drift must be rejected");
  assert.ok(!rBadScale.ok && rBadScale.reason.includes("scale"), `expected scale reason: ${!rBadScale.ok ? rBadScale.reason : ""}`);

  // One pin shifted by 0.6 mm (> 0.35 mm) -> rejected
  const badPin: ArtPin[] = shelfPins.map(([dx, dy, name], i) => ({
    x: 2 + dx * LOOK_PITCH_MM,
    y: 2 + dy * LOOK_PITCH_MM + (i === 2 ? 0.6 : 0),
    name,
  }));
  const rBadPin = alignArtToShelf(shelfPins, badPin, 20, 20);
  assert.equal(rBadPin.ok, false, "0.6 mm pin error must be rejected");
  assert.ok(!rBadPin.ok && rBadPin.reason.includes("max pin error"), `expected error reason: ${!rBadPin.ok ? rBadPin.reason : ""}`);
}

// 5. Swapped pin order (e.g. GND/VCC swap on SSD1306 or SPK1/SPK2 swap on DFPlayer) MUST be rejected with disagreements
{
  const shelfPins: Pin[] = [
    [0, 0, "GND"],
    [1, 0, "VCC"],
    [2, 0, "SCL"],
    [3, 0, "SDA"],
  ];
  const swappedArt: ArtPin[] = [
    { x: 5, y: 2, name: "VCC" },
    { x: 5 + LOOK_PITCH_MM, y: 2, name: "GND" },
    { x: 5 + 2 * LOOK_PITCH_MM, y: 2, name: "SCL" },
    { x: 5 + 3 * LOOK_PITCH_MM, y: 2, name: "SDA" },
  ];
  const rSwap = alignArtToShelf(shelfPins, swappedArt, 27, 27);
  assert.equal(rSwap.ok, false, "swapped GND/VCC must be rejected");
  assert.ok(!rSwap.ok && rSwap.disagreements.length === 2, "must list both swapped pins as disagreements");
}

// 6. canonicalPinTokens keeps A1 distinct from D1/IO1 while matching D1/TX <-> TX
{
  const a1 = canonicalPinTokens("A1");
  const d1 = canonicalPinTokens("D1/TX");
  assert.equal(a1.aliases.has("D1"), false);
  assert.equal(d1.aliases.has("A1"), false);
  assert.equal(d1.aliases.has("TX"), true);
  assert.equal(canonicalPinTokens("3.3V").aliases.has("3V3"), true);
  assert.equal(canonicalPinTokens("G").aliases.has("GND"), true);
}

// 7. Validate public/looks/index.json against public/shelf.json and public/looks/*.webp files
{
  const shelf = JSON.parse(readFileSync(path.join(REPO_ROOT, "public", "shelf.json"), "utf8")) as ShelfFile;
  const validShelfIds = new Set(shelf.parts.map(p => p.id));
  const looksDir = path.join(REPO_ROOT, "public", "looks");
  const idxPath = path.join(looksDir, "index.json");
  assert.equal(existsSync(idxPath), true, "public/looks/index.json must exist");

  const idx = JSON.parse(readFileSync(idxPath, "utf8")) as LookIndex;
  const err = validateLookIndex(idx, validShelfIds);
  assert.equal(err, null, `public/looks/index.json failed validation: ${err}`);

  let actualBytes = 0;
  for (const lk of idx.looks) {
    assert.ok(lk.max_err_mm <= LOOK_MAX_PIN_ERR_MM + 1e-6, `${lk.id} err ${lk.max_err_mm}`);
    assert.ok(Math.abs(lk.scale - 1.0) <= LOOK_MAX_SCALE_DRIFT + 1e-6, `${lk.id} scale ${lk.scale}`);
    assert.ok(lk.licence.length > 0 && lk.source.length > 0, `${lk.id} needs licence & source`);
    for (const sid of lk.shelf_ids) assert.ok(validShelfIds.has(sid), `unknown shelf_id ${sid}`);
    if (lk.file) {
      const fpath = path.join(looksDir, lk.file);
      assert.equal(existsSync(fpath), true, `missing look image ${lk.file}`);
      const buf = readFileSync(fpath);
      assert.equal(buf.toString("ascii", 0, 4), "RIFF", `${lk.file} not RIFF`);
      assert.equal(buf.toString("ascii", 8, 12), "WEBP", `${lk.file} not WEBP`);
      actualBytes += statSync(fpath).size;
    }
  }
  assert.equal(actualBytes, idx.total_bytes, "total_bytes must match actual WebP files");
  assert.ok(actualBytes < 4 * 1024 * 1024, `total WebP bytes (${actualBytes}) must stay under 4 MB`);

  // Check flagship coverage boards exist in index
  const covered = new Set(idx.looks.flatMap(l => l.shelf_ids));
  for (const mustHave of [
    "fz-arduino-nano3-fix",
    "fz-arduino-pro-mini-v13",
    "pw-pro-mini",
    "pw-esp32-devkit-v1",
    "pw-esp32-devkitc",
    "pw-esp32-c3-devkitm-1",
    "pw-esp32-s3-devkitc-1",
    "pw-seeed-xiao-esp32c3",
    "pw-seeed-xiao-esp32s3",
    "pw-rpi-pico",
    "pw-rpi-pico-w",
    "pw-ssd1306-i2c-vcc-gnd",
    "af-adafruit-oled-mon-5",
    "fz-hc-sr04-bf8299a-002",
    "pw-mpu6050",
    "af-adafruit-bme280",
    "fz-dfrobot-dfplayer-mini",
  ]) {
    assert.ok(covered.has(mustHave), `coverage board missing from looks index: ${mustHave}`);
  }

  // 7b. Licence allow-list & polygon triangulation
  assert.equal(isAllowedLookLicence("MIT"), true);
  assert.equal(isAllowedLookLicence("CC BY-SA 3.0"), true);
  assert.equal(isAllowedLookLicence("CC BY-SA 4.0 (KiCad Libraries License)"), true);
  assert.equal(isAllowedLookLicence("BSD"), true);
  assert.equal(isAllowedLookLicence("GPL-3.0"), true);
  assert.equal(isAllowedLookLicence("Apache-2.0"), true);
  assert.equal(isAllowedLookLicence("CC0"), true);
  assert.equal(isAllowedLookLicence("Open-source (e-radionica.com attribution)"), false);
  assert.equal(isAllowedLookLicence("Proprietary"), false);

  assert.equal(triangulatePolygon2D([[0, 0], [10, 0], [10, 10], [0, 10]]).length, 6);
  // Concave L-shape (6 vertices -> 4 triangles = 12 indices)
  assert.equal(triangulatePolygon2D([[0, 0], [10, 0], [10, 4], [4, 4], [4, 10], [0, 10]]).length, 12);

  // Every look has a true PCB outline and an allowed licence; no unflagged strip-only module on shelf
  for (const lk of idx.looks) {
    assert.ok(isAllowedLookLicence(lk.licence), `disallowed licence on ${lk.id}: ${lk.licence}`);
    if (lk.file) {
      assert.ok(lk.outline && lk.outline.length >= 3, `${lk.id} missing PCB outline polygon`);
      assert.ok(lk.pcb_size_mm && lk.pcb_size_mm[0] >= 1 && lk.pcb_size_mm[1] >= 1, `${lk.id} missing pcb_size_mm`);
    }
  }

  const STRIP_MOD_KINDS = new Set(["module", "board", "display", "sensor", "relay", "driver", "power", "wireless", "audio", "motor"]);
  const TRUE_NARROW_DISCRETE = new Set(["pw-ind-axial", "pw-ferrite-bead", "pw-ntc-mf52", "pw-reed-switch-glass"]);
  const unflaggedStrips: string[] = [];
  for (const p of shelf.parts) {
    if (p.off || TRUE_NARROW_DISCRETE.has(p.id)) continue;
    const isStrip = Math.min(p.body.w, p.body.l) <= 2.6 || p.id === "pw-arduino-uno";
    const isMod = STRIP_MOD_KINDS.has(p.kind) || p.id === "pw-arduino-uno" || /\b(module|board|breakout|charger|sensor|display|oled|tft|relay|encoder|boost|buck|driver|gps|sd|joystick)\b/i.test(p.name);
    if (isStrip && isMod && !p.stripOnly) unflaggedStrips.push(p.id);
  }
  assert.deepEqual(unflaggedStrips, [], `strip-body shelf modules missing stripOnly flag: ${unflaggedStrips.join(", ")}`);

  // 7c. Pico W slab edge is green (not black) and has raised USB + wireless metal can
  const picoW = idx.looks.find(l => l.shelf_ids.includes("pw-rpi-pico-w"));
  assert.ok(picoW, "Pico W look missing");
  const pwR = parseInt(picoW.pcb.slice(1, 3), 16), pwG = parseInt(picoW.pcb.slice(3, 5), 16), pwB = parseInt(picoW.pcb.slice(5, 7), 16);
  assert.ok(pwG > pwR + 40 && pwG > pwB + 20, `Pico W slab edge must be green, got ${picoW.pcb}`);
  assert.ok(picoW.solids?.some(s => s.kind === "usb"), "Pico W must have raised USB solid");
  assert.ok(picoW.solids?.some(s => s.kind === "can"), "Pico W must have raised wireless metal can solid");

  // 7d. HC-SR04 and every look with pins outside outline (> 0.2 mm) carry legs; round solids have >= 32 sides
  const shelfById = new Map(shelf.parts.map(p => [p.id, p]));
  let looksWithLegs = 0;
  for (const lk of idx.looks) {
    if (!lk.outline) continue;
    const se = shelfById.get(lk.shelf_ids[0]);
    if (!se) continue;
    const expectedOut = se.pins.filter(([dx, dy]) => {
      const px = dx * LOOK_PITCH_MM, py = dy * LOOK_PITCH_MM;
      return !pointInPolygon2D(px, py, lk.outline!) && nearestPointOnPolygon2D(px, py, lk.outline!).dist > 0.2;
    });
    if (expectedOut.length > 0) {
      looksWithLegs++;
      assert.equal(lk.legs?.length ?? 0, expectedOut.length, `${lk.id} missing header legs for outside pins`);
    } else {
      assert.equal(lk.legs?.length ?? 0, 0, `${lk.id} has unexpected legs`);
    }
  }
  assert.ok(looksWithLegs >= 3, `expected >= 3 looks with outside-outline header legs, got ${looksWithLegs}`);
  const hcLook = idx.looks.find(l => l.shelf_ids.includes("fz-hc-sr04-bf8299a-002"));
  assert.ok(hcLook && hcLook.legs?.length === 4 && hcLook.upright, "HC-SR04 must have 4 header legs and upright: true");
  const hcGeos = getSharedLookGeometries(hcLook, 20);
  // Two 32-sided round eyes (32 verts each) + outline polygon -> topGeo must have >= 64 round-eye vertices
  assert.ok(hcGeos.topGeo.getAttribute("position").count >= 64 + hcLook.outline!.length, "round solids must have >= 32 sides");
  assert.ok(hcGeos.sidesGeo.boundingBox!.max.z >= 19.5 && hcGeos.sidesGeo.boundingBox!.max.z <= 20.05, "upright HC-SR04 stands ~20 mm tall");
  const dhtLook = idx.looks.find(l => l.shelf_ids.includes("pw-dht22"));
  assert.ok(dhtLook?.upright, "pw-dht22 must have upright: true");
  const dhtGeos = getSharedLookGeometries(dhtLook, 25);
  assert.ok(dhtGeos.sidesGeo.boundingBox!.max.z >= 24.5 && dhtGeos.sidesGeo.boundingBox!.max.z <= 25.05, "upright DHT22 stands 25 mm tall");

  // 7d2. Every look's drawn box agrees with its shelf body box within LOOK_BODY_TOL_MM (except explicit LOOK_BODY_ALLOW)
  const seenBodyAllow = new Set<string>();
  const unexpectedLookBodyDiffs: string[] = [];
  for (const lk of idx.looks) {
    if (!lk.outline || lk.outline.length < 3) continue;
    for (const sid of lk.shelf_ids) {
      const se = shelfById.get(sid);
      if (!se) continue;
      const diff = lookBodyDiffMm(lk, se.body, se.at);
      if (diff > LOOK_BODY_TOL_MM) {
        if (Object.hasOwn(LOOK_BODY_ALLOW, sid)) seenBodyAllow.add(sid);
        else unexpectedLookBodyDiffs.push(`${sid} (${diff.toFixed(2)} mm)`);
      }
    }
  }
  assert.deepEqual(unexpectedLookBodyDiffs, [], `look drawing-vs-body mismatches > ${LOOK_BODY_TOL_MM} mm: ${unexpectedLookBodyDiffs.join(", ")}`);
  assert.deepEqual([...seenBodyAllow].sort(), Object.keys(LOOK_BODY_ALLOW).sort(), "LOOK_BODY_ALLOW must not contain stale entries");
  // Negative check: a shifted or resized look must fail lookBodyDiffMm > LOOK_BODY_TOL_MM
  const sampleLook = idx.looks.find(l => l.id === "pw-ds3231-rtc")!;
  const sampleShelf = shelfById.get("pw-ds3231-rtc")!;
  assert.ok(lookBodyDiffMm(sampleLook, sampleShelf.body, sampleShelf.at) <= LOOK_BODY_TOL_MM, "pw-ds3231-rtc must agree after fix");
  const shiftedLook = { ...sampleLook, outline: sampleLook.outline!.map(([x, y]): [number, number] => [x, y + 3]) };
  assert.ok(lookBodyDiffMm(shiftedLook, sampleShelf.body, sampleShelf.at) > LOOK_BODY_TOL_MM, "3 mm shifted look must fail body check");

  // 7e. MAX7219 8x8 matrix look has green PCB, raised 1088AS matrix solid (~13 mm), and screen rect for 3D lit dots
  const matLook = idx.looks.find(l => l.shelf_ids.includes("pw-max7219-matrix"));
  assert.ok(matLook && matLook.screen && matLook.solids?.some(s => s.kind === "screen"), "pw-max7219-matrix must have screen solid and screen rect");
  const matGeos = getSharedLookGeometries(matLook, 15);
  assert.ok((matGeos.topGeo.boundingBox?.max.z ?? 0) >= 12.5, "pw-max7219-matrix raised matrix face must sit near 13 mm");

  // 7f. Every overlay in tools/looks-extra.json is present in public/looks/index.json; 8-LED stick geometry matches
  const looksExtra = JSON.parse(readFileSync(path.join(REPO_ROOT, "tools", "looks-extra.json"), "utf8")) as Record<string, Record<string, unknown>>;
  assert.ok(Object.keys(looksExtra).length >= 2, "tools/looks-extra.json must carry hand-maintained looks");
  for (const [id, fields] of Object.entries(looksExtra)) {
    const lk = idx.looks.find(l => l.id === id) as unknown as Record<string, unknown> | undefined;
    assert.ok(lk, `looks-extra entry "${id}" missing from public/looks/index.json`);
    for (const [k, v] of Object.entries(fields)) {
      if (k === "shift_mm" || k === "outline_layers") continue;
      assert.deepEqual(lk[k], v, `looks-extra "${id}.${k}" drifted from public/looks/index.json`);
    }
  }
  const stripLook = idx.looks.find(l => l.shelf_ids.includes("pw-ws2812b-strip"));
  assert.ok(stripLook && stripLook.screen && (stripLook.solids?.length ?? 0) >= 9, "pw-ws2812b-strip look must have header + 8 LED solids and screen");
  const stripGeos = getSharedLookGeometries(stripLook, 5.7);
  const sbb = stripGeos.sidesGeo.boundingBox!;
  assert.ok(Math.abs((sbb.max.x - sbb.min.x) - 51.2) < 0.2 && Math.abs((sbb.max.y - sbb.min.y) - 10.2) < 0.2, `strip size mismatch: ${(sbb.max.x - sbb.min.x).toFixed(1)}x${(sbb.max.y - sbb.min.y).toFixed(1)}`);
  assert.ok(sbb.max.z >= 5.4 && sbb.min.z <= 0.05, `strip z range ${sbb.min.z}..${sbb.max.z}`);

  // 8. Whole-shelf partNode test: every onboard part using partNode matches shelf body in X/Y within 0.6 mm (except documented Perfwright shapes), and stripOnly draws header only
  const pwCatRaw = JSON.parse(readFileSync(path.join(REPO_ROOT, "src", "third_party", "perfwright", "catalog", "catalog.json"), "utf8"));
  const pwCat = makeCatalog(pwCatRaw);
  const DOCUMENTED_BODY_SHAPE_EXCEPTIONS = new Set([
    // Perfwright tab() draws TO-220/TO-126 epoxy block (front <= 4.6 mm) inset inside the deeper clearance box
    "to220", "to126",
    // Perfwright draws round cylinders of diameter min(w, d) inside non-square pin boxes
    "pw-pot-9mm", "pw-pot-panel", "pw-rv09-pot", "pw-ldr-gl5528", "pw-supercap-5v5", "pw-speaker-8r", "pw-piezo-disc-7bb",
  ]);
  let pwTested = 0;
  let stripOnlyTested = 0;
  const unexpectedBodyDiffs: string[] = [];
  for (const e of shelf.parts) {
    if (e.off || e.step || covered.has(e.id)) continue;
    const part = shelfToPart(e, { asOffboard: false }) as OnboardPart;
    const pwId = !part.stripOnly && part.source?.startsWith("pw-") ? part.source.slice(3) : null;
    const catDef = pwId ? ((pwCat.get(pwId) as Record<string, unknown> | undefined) ?? null) : null;
    const built = buildPerfwrightOverrideDef(part, e.body.h, catDef);
    const node = partNode({ id: built.id, ref: "P", x: 0, y: 0, rot: 0 }, new Map([[built.id, built.def]]));
    assert.ok(node && node.meshes.length > 0, `partNode returned empty for ${e.id}`);
    pwTested++;

    if (e.stripOnly) {
      stripOnlyTested++;
      assert.equal(built.id, "strip-header", `${e.id} stripOnly must use strip-header`);
      assert.equal(getPartScreenGlassMm(part), null, `${e.id} stripOnly must have no screen glass`);
      for (const m of node.meshes) {
        assert.notEqual(m.colour, "#06121f", `${e.id} stripOnly must not draw a fake screen`);
      }
    }

    let bx0 = Infinity, bx1 = -Infinity, by0 = Infinity, by1 = -Infinity;
    for (const m of node.meshes) {
      if (m.role === "lead") continue;
      const p = m.positions, ind = m.indices;
      for (let t = 0; t + 2 < ind.length; t += 3) {
        for (const k of [ind[t] * 3, ind[t + 1] * 3, ind[t + 2] * 3]) {
          const x = p[k], y = p[k + 2];
          if (x < bx0) bx0 = x; if (x > bx1) bx1 = x;
          if (y < by0) by0 = y; if (y > by1) by1 = y;
        }
      }
    }
    const ex0 = e.at[0] - e.body.w / 2, ex1 = e.at[0] + e.body.w / 2;
    const ey0 = e.at[1] - e.body.l / 2, ey1 = e.at[1] + e.body.l / 2;
    const bErr = Math.max(Math.abs(bx0 - ex0), Math.abs(bx1 - ex1), Math.abs(by0 - ey0), Math.abs(by1 - ey1));
    const fp = String(catDef?.fp ?? "");
    if (bErr > 0.6 && !DOCUMENTED_BODY_SHAPE_EXCEPTIONS.has(e.id) && !DOCUMENTED_BODY_SHAPE_EXCEPTIONS.has(fp)) {
      unexpectedBodyDiffs.push(`${e.id} (err=${bErr.toFixed(2)}mm, shelf=${e.body.w}x${e.body.l}, drawn=${(bx1 - bx0).toFixed(1)}x${(by1 - by0).toFixed(1)})`);
    }
  }
  assert.ok(pwTested >= 600, `expected >= 600 partNode shelf parts tested, got ${pwTested}`);
  assert.ok(stripOnlyTested >= 20, `expected >= 20 stripOnly parts tested, got ${stripOnlyTested}`);
  assert.deepEqual(unexpectedBodyDiffs, [], `unexpected partNode drawn body size mismatches: ${unexpectedBodyDiffs.join("; ")}`);

  // Negative validation checks
  const bad = structuredClone(idx);
  bad.looks[0].max_err_mm = 0.5;
  assert.notEqual(validateLookIndex(bad, validShelfIds), null, "validator must reject max_err_mm > 0.35");
  const badId = structuredClone(idx);
  badId.looks[0].shelf_ids.push("no-such-shelf-part");
  assert.notEqual(validateLookIndex(badId, validShelfIds), null, "validator must reject unknown shelf_id");
  const badLic = structuredClone(idx);
  badLic.looks[0].licence = "Open-source (with attribution)";
  assert.notEqual(validateLookIndex(badLic, validShelfIds), null, "validator must reject licence outside allow-list");

  // Round on-lead parts from datasheets draw round (Perfwright's speaker column), not as a box
  for (const id of ["ds-speaker-8r-20mm", "ds-speaker-8r-28mm", "ds-speaker-8r-oval-30x20", "ds-vibration-motor-10mm", "pw-speaker-8r"]) {
    const e = shelf.parts.find(p => p.id === id)!, part = shelfToPart(e, { asOffboard: false }) as OnboardPart;
    const built = buildPerfwrightOverrideDef(part, e.body.h, id.startsWith("pw-") ? (pwCat.get("speaker-8r") as unknown as Record<string, unknown>) : null);
    const node = partNode({ id: built.id, ref: "P", x: 0, y: 0, rot: 0 }, new Map([[built.id, built.def]]))!;
    let rMax = 0;
    for (const m of node.meshes) for (let k = 0; k < m.positions.length; k += 3) rMax = Math.max(rMax, Math.hypot(m.positions[k] - e.at[0], m.positions[k + 2] - e.at[1]));
    assert.ok(Math.abs(rMax - Math.min(e.body.w, e.body.l) / 2) < 0.5, `${id} drawn round: max radius ${rMax.toFixed(2)}`);
  }
}

console.log("looks.test.ts ok");
