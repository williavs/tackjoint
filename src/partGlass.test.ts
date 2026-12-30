import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
// The pinned shellsmith in node_modules; Node 26 will not type-strip there, so the load hook strips it.
const SS_BASE = `${fs.realpathSync(`${ROOT}/node_modules/shellsmith`)}/src`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "shellsmith/src/kind.ts") {
      return { url: pathToFileURL(`${SS_BASE}/kind.ts`).href, shortCircuit: true };
    }
    if (specifier === "three") {
      return { url: pathToFileURL(`${ROOT}/node_modules/three/build/three.module.js`).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.startsWith(pathToFileURL(SS_BASE).href) || !url.endsWith(".ts")) return nextLoad(url, context);
    return { format: "module", source: stripTypeScriptTypes(fs.readFileSync(fileURLToPath(url), "utf8")), shortCircuit: true };
  },
});

const THREE = await import("three");
const { deriveGlassFromLook } = await import("./partGlass.ts");
const { classifyPart, validGlassRect, validStem } = await import("./core/casePlan.ts");
const { decodePbm } = await import("./core/pbm.ts");
const { shelfToPart } = await import("./core/shelf.ts");
const { buildPerfwrightOverrideDef } = await import("./lookCache.ts");
const { makeCatalog } = await import("./third_party/perfwright/core/doc.mjs");
const { partNode } = await import("./third_party/perfwright/core/scene.mjs");

const shelf = JSON.parse(fs.readFileSync(`${ROOT}/public/shelf.json`, "utf8"));
const looksIndex = JSON.parse(fs.readFileSync(`${ROOT}/public/looks/index.json`, "utf8"));
const modelsIndex = JSON.parse(fs.readFileSync(`${ROOT}/public/models/index.json`, "utf8")).models;
const pwCat = makeCatalog(JSON.parse(fs.readFileSync(`${ROOT}/src/third_party/perfwright/catalog/catalog.json`, "utf8")));

const lookById = new Map();
for (const entry of looksIndex.looks) {
  lookById.set(entry.id, entry);
  for (const sid of entry.shelf_ids) lookById.set(sid, entry);
}

function getShelfOnboard(id: string) {
  const sp = shelf.parts.find((p: { id: string }) => p.id === id);
  assert.ok(sp, `missing shelf part ${id}`);
  return { sp, part: shelfToPart(sp, { asOffboard: false }) as any };
}

function pwGeo(part: any, bodyH: number) {
  const pwId = part.source?.startsWith("pw-") ? part.source.slice(3) : null;
  const built = buildPerfwrightOverrideDef(part, bodyH, pwId ? ((pwCat.get(pwId) as Record<string, unknown> | undefined) ?? null) : null);
  const node = partNode({ id: built.id, ref: "P", x: 0, y: 0, rot: 0 }, new Map([[built.id, built.def]]));
  assert.ok(node, `no Perfwright node for ${part.source}`);
  const pos: number[] = [], idx: number[] = [];
  for (const m of node.meshes) {
    const isLead = m.role === "lead", { positions: pArr, indices: iArr } = m;
    for (let t = 0; t + 2 < iArr.length; t += 3) {
      const ia = iArr[t] * 3, ib = iArr[t + 1] * 3, ic = iArr[t + 2] * 3;
      if (isLead && pArr[ia + 1] <= -0.05 && pArr[ib + 1] <= -0.05 && pArr[ic + 1] <= -0.05) continue;
      const base = pos.length / 3;
      for (const k of [ia, ib, ic]) pos.push(pArr[k], -pArr[k + 2], Math.max(0, Math.min(bodyH, pArr[k + 1])));
      idx.push(base, base + 1, base + 2);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeBoundingBox();
  return geo;
}

// 1. pw-max7219-matrix (look): ~32 x 32 mm on the LED end (+y half), zTop ~13 mm
{
  const { sp, part } = getShelfOnboard("pw-max7219-matrix");
  const entry = lookById.get("pw-max7219-matrix");
  const g = deriveGlassFromLook(part, sp.body.h, { kind: "look", entry, texture: null });
  assert.ok(g, "pw-max7219-matrix must derive glass");
  assert.ok(!g.guess, "pw-max7219-matrix glass must not be marked as a guess");
  const v = validGlassRect(g, sp.body.w, sp.body.l);
  assert.ok(v, "pw-max7219-matrix must pass sanity");
  const [x0, y0, w, h] = v.rect;
  assert.ok(w >= 31 && w <= 33 && h >= 31 && h <= 34, `expected ~32x32 LED block, got ${w.toFixed(1)}x${h.toFixed(1)}`);
  assert.ok(y0 + h / 2 > 8, `expected LED block on +y end (centre > 8 mm), got ${(y0 + h / 2).toFixed(1)}`);
  assert.ok(v.zTop >= 12.5 && v.zTop <= 13.5, `expected zTop ~13 mm, got ${v.zTop}`);
  assert.ok(Math.abs(x0) < 20);
}

// 2. pw-ssd1306-i2c-vcc-gnd (look): bitsOf separates OLED screen (~27x16) from thin PCB
{
  const { sp, part } = getShelfOnboard("pw-ssd1306-i2c-vcc-gnd");
  const entry = lookById.get("pw-ssd1306-i2c-vcc-gnd");
  const g = deriveGlassFromLook(part, sp.body.h, { kind: "look", entry, texture: null });
  const v = validGlassRect(g ?? undefined, sp.body.w, sp.body.l);
  assert.ok(v, "SSD1306 must pass sanity");
  assert.ok(v.rect[2] >= 25 && v.rect[2] <= 28 && v.rect[3] >= 14 && v.rect[3] <= 18, `unexpected OLED rect ${v.rect}`);
}

// 3. af-adafruit-esp32-s3-rev (look): bitsOf finds screen (~27x16) under taller USB/buttons, not the 4.6x1.6 button
{
  const { sp, part } = getShelfOnboard("af-adafruit-esp32-s3-rev");
  const entry = lookById.get("af-adafruit-esp32-s3-rev");
  const g = deriveGlassFromLook(part, sp.body.h, { kind: "look", entry, texture: null });
  const v = validGlassRect(g ?? undefined, sp.body.w, sp.body.l);
  assert.ok(v, "ESP32-S3 Reverse TFT must pass sanity");
  assert.ok(v.rect[2] >= 25 && v.rect[3] >= 15, `expected TFT screen, got ${v.rect}`);
}

// 4. pw-st7735-tft-18 (Perfwright): ~30.8 x 40.3 mm screen
{
  const { sp, part } = getShelfOnboard("pw-st7735-tft-18");
  const geo = pwGeo(part, sp.body.h);
  const g = deriveGlassFromLook(part, sp.body.h, { kind: "perfwright", geo });
  const v = validGlassRect(g ?? undefined, sp.body.w, sp.body.l);
  assert.ok(v, "ST7735 TFT must pass sanity");
  assert.ok(Math.abs(v.rect[2] - 30.8) < 0.5 && Math.abs(v.rect[3] - 40.3) < 0.5, `unexpected TFT rect ${v.rect}`);
  geo.dispose();
}

// 5. kc-7segmentled-lts6760-l (STEP): 19.1 x 12.6 mm 7-segment top
{
  const { sp, part } = getShelfOnboard("kc-7segmentled-lts6760-l");
  const entry = modelsIndex[part.step.url];
  const buf = fs.readFileSync(`${ROOT}/public/models/${entry.file}`);
  const data = decodePbm(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  assert.ok(data);
  const g = deriveGlassFromLook(part, sp.body.h, { kind: "step", data, step: part.step });
  const v = validGlassRect(g ?? undefined, sp.body.w, sp.body.l);
  assert.ok(v, "7-segment STEP must pass sanity");
  assert.ok(Math.abs(v.rect[2] - 19.05) < 0.3 && Math.abs(v.rect[3] - 12.6) < 0.3);
}

// 6. pw-st7789-13 (stripOnly): must return null so header pin tips are never taken for glass
{
  const { sp, part } = getShelfOnboard("pw-st7789-13");
  const geo = pwGeo(part, sp.body.h);
  assert.equal(deriveGlassFromLook(part, sp.body.h, { kind: "perfwright", geo }), null);
  geo.dispose();
}

// 7. af-fadecandy-usb-neopixe: USB plug (<10% footprint) fails sanity
{
  const { sp, part } = getShelfOnboard("af-fadecandy-usb-neopixe");
  const entry = lookById.get("af-fadecandy-usb-neopixe");
  const g = deriveGlassFromLook(part, sp.body.h, { kind: "look", entry, texture: null });
  assert.equal(validGlassRect(g ?? undefined, sp.body.w, sp.body.l), null, "8% USB plug must fail sanity");
}

// 8. Push button STEP plungers: kc-sw-push-6mm (~3.5 mm, z=4.3) and kc-sw-push-12mm-wuerth-4 (~7.0 mm, z=8.5)
{
  const loadStep = (url: string) => {
    const buf = fs.readFileSync(`${ROOT}/public/models/${modelsIndex[url].file}`);
    return decodePbm(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))!;
  };
  const b6 = getShelfOnboard("kc-sw-push-6mm");
  const g6 = deriveGlassFromLook(b6.part, b6.sp.body.h, { kind: "step", data: loadStep(b6.part.step.url), step: b6.part.step });
  const s6 = validStem(g6 ?? undefined, b6.sp.body.w, b6.sp.body.l, b6.sp.body.h, false);
  assert.ok(s6 && !g6?.guess, "kc-sw-push-6mm must derive non-guess plunger");
  assert.ok(Math.abs(s6.w - 3.5) < 0.1 && Math.abs(s6.hi - 4.3) < 0.05, `unexpected 6mm plunger ${JSON.stringify(s6)}`);

  const b12 = getShelfOnboard("kc-sw-push-12mm-wuerth-4");
  const g12 = deriveGlassFromLook(b12.part, b12.sp.body.h, { kind: "step", data: loadStep(b12.part.step.url), step: b12.part.step });
  const s12 = validStem(g12 ?? undefined, b12.sp.body.w, b12.sp.body.l, b12.sp.body.h, false);
  assert.ok(s12 && !g12?.guess, "12mm button must derive non-guess plunger");
  assert.ok(Math.abs(s12.w - 7.0) < 0.1 && Math.abs(s12.hi - 8.5) < 0.05, `unexpected 12mm plunger ${JSON.stringify(s12)}`);

  // 9. Knobs: pw-rv09-pot derives 6 mm shaft (lo=10, hi=20, guess=true); wide-knob encoder & short trimmer get none
  const pot = getShelfOnboard("pw-rv09-pot");
  const potGeo = pwGeo(pot.part, pot.sp.body.h);
  const gPot = deriveGlassFromLook(pot.part, pot.sp.body.h, { kind: "perfwright", geo: potGeo });
  const sPot = validStem(gPot ?? undefined, pot.sp.body.w, pot.sp.body.l, pot.sp.body.h, true);
  assert.ok(sPot && gPot?.guess === true, "pw-rv09-pot must derive Perfwright shaft");
  assert.ok(Math.abs(sPot.lo - 10) < 0.1 && Math.abs(sPot.hi - 20) < 0.1 && Math.abs(sPot.w - 5.94) < 0.1, `unexpected rv09 shaft ${JSON.stringify(sPot)}`);
  potGeo.dispose();

  const enc = getShelfOnboard("pw-ec11-encoder");
  const encGeo = pwGeo(enc.part, enc.sp.body.h);
  assert.equal(deriveGlassFromLook(enc.part, enc.sp.body.h, { kind: "perfwright", geo: encGeo }), null, "wide-knob encoder must not invent a shaft");
  encGeo.dispose();

  const trim = getShelfOnboard("kc-bourns-3296w-vertical");
  assert.equal(deriveGlassFromLook(trim.part, trim.sp.body.h, { kind: "step", data: loadStep(trim.part.step.url), step: trim.part.step }), null, "1 mm trimmer screw is not a shaft");

  // 10. Slide, toggle and DIP switches are never classified as cappable push buttons
  for (const swId of ["pw-slide-spdt", "pw-toggle-spdt", "kc-sw-dip-spstx04-slide"]) {
    const { part } = getShelfOnboard(swId);
    assert.notEqual(classifyPart(swId, part).category, "button", `${swId} must not be category button`);
  }
}

// 11. Round display (af-adafruit-1-28-240x240): carries round: true from screen solid; rectangular displays stay undefined; oval stays round
{
  const { sp, part } = getShelfOnboard("af-adafruit-1-28-240x240");
  const entry = lookById.get("af-adafruit-1-28-240x240");
  const g = deriveGlassFromLook(part, sp.body.h, { kind: "look", entry, texture: null });
  assert.ok(g, "af-adafruit-1-28-240x240 must derive glass");
  assert.equal(g.round, true, "round screen solid must set PartGlass.round = true");
  const v = validGlassRect(g, sp.body.w, sp.body.l);
  assert.ok(v && v.round === true, "validGlassRect must preserve round: true");
  assert.ok(Math.abs(v.rect[2] - 35.11) < 0.1 && Math.abs(v.rect[3] - 35.19) < 0.1, `unexpected round rect ${v.rect}`);

  // Rectangular displays must not set round
  const mat = getShelfOnboard("pw-max7219-matrix");
  const gMat = deriveGlassFromLook(mat.part, mat.sp.body.h, { kind: "look", entry: lookById.get("pw-max7219-matrix"), texture: null });
  assert.equal(gMat?.round, undefined);
  const oled = getShelfOnboard("pw-ssd1306-i2c-vcc-gnd");
  const gOled = deriveGlassFromLook(oled.part, oled.sp.body.h, { kind: "look", entry: lookById.get("pw-ssd1306-i2c-vcc-gnd"), texture: null });
  assert.equal(gOled?.round, undefined);

  // Non-square round screen solid (oval) also sets round: true with its exact bounding rect
  const ovalEntry = {
    ...entry,
    id: "test-oval-display",
    solids: [{ kind: "screen" as const, rect: [-2.3, -31.0, 30.0, 18.0] as [number, number, number, number], h: 1.2, color: "#282828", round: true as const }],
  };
  const gOval = deriveGlassFromLook(part, sp.body.h, { kind: "look", entry: ovalEntry, texture: null });
  assert.ok(gOval && gOval.round === true && gOval.rect, "oval round screen solid must set round: true");
  assert.ok(Math.abs(gOval.rect[2] - 30) < 0.1 && Math.abs(gOval.rect[3] - 18) < 0.1, `unexpected oval rect ${gOval.rect}`);
}

console.log("partGlass tests ok");
