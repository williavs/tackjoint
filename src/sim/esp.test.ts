import assert from 'node:assert/strict';
import fs from 'node:fs';
import { checkLayout } from '../core/check.ts';
import { makeBoardGeom } from '../core/project.ts';
import { type ShelfEntry, shelfToPart } from '../core/shelf.ts';
import type { Board, Layout, OnboardPart } from '../core/types.ts';
import {
  espBoardInfoOf,
  generateBootApp0,
  prepareEspFirmware,
} from './espFirmware.ts';
import { checkCodeForBoard, inspectBoardForSim } from './inspect.ts';
import { PerfwrightSimEngine } from './live.ts';
import { loadCatalogNode, loadEspRuntimeNode, loadWasmBytesNode } from './nodeLoad.ts';
import { instantiatePerfsim } from './runtime.ts';

const tSuite0 = performance.now();
const ROOT = new URL('../..', import.meta.url);
const readJson = (rel: string) => JSON.parse(fs.readFileSync(new URL(rel, ROOT), 'utf8'));
const FIXTURE_DIR = 'src/sim/fixtures/esp';
const hasFixtureDir = fs.existsSync(new URL(FIXTURE_DIR, ROOT));
const readBin = (rel: string): Uint8Array | null =>
  hasFixtureDir ? new Uint8Array(fs.readFileSync(new URL(rel, ROOT))) : null;

const cat = loadCatalogNode();
const wasm = await instantiatePerfsim(loadWasmBytesNode());
const espRuntime = await loadEspRuntimeNode();

const shelfRaw = readJson('public/shelf.json');
const shelfById = new Map<string, ShelfEntry>(shelfRaw.parts.map((e: ShelfEntry) => [e.id, e]));
const getShelf = (id: string) => {
  const hit = shelfById.get(id);
  if (!hit) throw new Error(`Missing shelf entry: ${id}`);
  return hit;
};

const fwC3 = readBin('src/sim/fixtures/esp/proof2-c3-js.bin');
const fwS3 = readBin('src/sim/fixtures/esp/proof2-s3-js.bin');
const fwC3Esptool = readBin('src/sim/fixtures/esp/proof2-c3-esptool.bin');
const fwPeriphC3 = readBin('src/sim/fixtures/esp/periph-c3.bin');
const fwUsbJtagC3 = readBin('src/sim/fixtures/esp/usb-jtag-c3.bin');
const fwEsp32 = readBin('src/sim/fixtures/esp/proof2-esp32.bin');
const fwC6 = readBin('src/sim/fixtures/esp/proof2-c6.bin');
const fwServoDhtC3 = readBin('src/sim/fixtures/esp/servo-dht-c3.bin');
const fwDualUartUsbC3 = readBin('src/sim/fixtures/esp/dual-uart-usb-c3.bin');
const fwI2sToneS3 = readBin('src/sim/fixtures/esp/i2s-tone-s3.bin');
const c3Boot = readBin('src/sim/fixtures/esp/proof2-c3-parts/bootloader.bin');
const c3Parts = readBin('src/sim/fixtures/esp/proof2-c3-parts/partitions.bin');
const c3App = readBin('src/sim/fixtures/esp/proof2-c3-parts/firmware.bin');

/** Wire helper: resolve exact perfboard hole for `${partId}.${pinName}` on a placed board. */
function makeHoleLookup(board: Board, placed: Layout['placed']): (partId: string, pinName: string) => string {
  const chk = checkLayout(board, { placed, wires: [] });
  return (partId: string, pinName: string) => {
    const hole = chk.pinToNode.get(`${partId}.${pinName}`);
    if (!hole) {
      const avail = [...chk.pinToNode.keys()].filter(k => k.startsWith(partId + '.'));
      throw new Error(`No hole for ${partId}.${pinName}; available: ${avail.join(', ')}`);
    }
    return hole;
  };
}

function stepUntil(
  sim: PerfwrightSimEngine,
  pred: (step: ReturnType<PerfwrightSimEngine['step']>) => boolean,
  opts: { maxSimSec?: number; chunkSec?: number; deadlineMs?: number } = {},
) {
  const maxSim = opts.maxSimSec ?? 0.6;
  const chunk = opts.chunkSec ?? 0.04;
  const deadline = opts.deadlineMs ?? 1500;
  const latestRgba = new Map<string, Uint8ClampedArray>();
  const record = (st: ReturnType<PerfwrightSimEngine['step']>) => {
    for (const d of st.displays) {
      if (d.rgba) latestRgba.set(d.partId, d.rgba);
      else if (latestRgba.has(d.partId)) d.rgba = latestRgba.get(d.partId);
    }
    return st;
  };
  let elapsed = 0;
  let last = record(sim.step(chunk, deadline));
  elapsed += chunk;
  while (!pred(last) && elapsed < maxSim && !last.stopped) {
    last = record(sim.step(chunk, deadline));
    elapsed += chunk;
  }
  return last;
}

function countLitOledPixels(rgba: Uint8ClampedArray): number {
  let lit = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i] > 100) lit++;
  }
  return lit;
}

/** Build a real wired perfboard layout for proof2 (MCU + button on IO9 + LED+330R on IO2 + SSD1306 OLED on IO5/IO6). */
function buildProof2Board(
  mcuShelfId: string,
  opts: {
    btnWrongHole?: boolean;
    dropSda?: boolean;
    dropVcc?: boolean;
    dropGnd?: boolean;
    swapI2c?: boolean;
    reverseLed?: boolean;
    noResistor?: boolean;
    batterySwitch?: boolean;
  } = {},
) {
  const mcu = shelfToPart(getShelf(mcuShelfId)) as OnboardPart;
  const btn = shelfToPart(getShelf('kc-sw-tactile-straight-k')) as OnboardPart;
  const res = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { value: '330' }) as OnboardPart;
  const led = shelfToPart(getShelf('kc-led-d5-0mm')) as OnboardPart;
  const oled = shelfToPart(getShelf('pw-ssd1306-i2c-gnd-vcc')) as OnboardPart;

  const parts: Board['parts'] = { u1: mcu, sw1: btn, d1: led, oled1: oled };
  const placed: Layout['placed'] = {
    u1: { side: 'front', col: '02', row: 'X', rot: 0 },
    sw1: { side: 'front', col: '15', row: 'V', rot: 0 },
    d1: { side: 'front', col: '15', row: 'O', rot: 0 },
    oled1: { side: 'front', col: '15', row: 'K', rot: 0 },
  };
  if (!opts.noResistor) {
    parts.r1 = res;
    placed.r1 = { side: 'front', col: '15', row: 'R', rot: 0 };
  }
  if (opts.batterySwitch) {
    parts.bat1 = shelfToPart(getShelf('pw-battery-9v')) as OnboardPart;
    parts.pwrsw = shelfToPart(getShelf('pw-slide-spdt')) as OnboardPart;
    placed.bat1 = { side: 'front', col: '15', row: 'G', rot: 0 };
    placed.pwrsw = { side: 'front', col: '15', row: 'D', rot: 0 };
  }

  const board: Board = {
    name: `ESP proof2 (${mcuShelfId})`,
    board: makeBoardGeom(24, 28),
    parts,
    nets: {},
  };

  const h = makeHoleLookup(board, placed);
  const wires: Layout['wires'] = [];
  let wid = 0;
  const wire = (a: string, b: string) => wires.push({ id: `w${++wid}`, a, b, side: 'back' });

  const gndHole = h('u1', 'GND');
  const v33Hole = h('u1', '3V3');

  // Button: IO9 <-> sw1.1 (or wrong hole IO8 if btnWrongHole), sw1.2 <-> GND
  wire(h('u1', opts.btnWrongHole ? 'IO8' : 'IO9'), h('sw1', '1'));
  wire(h('sw1', '2'), gndHole);

  // LED: IO2 -> (r1 ->) d1.A, d1.K -> GND (or reversed)
  const ledPos = opts.reverseLed ? h('d1', 'K') : h('d1', 'A');
  const ledNeg = opts.reverseLed ? h('d1', 'A') : h('d1', 'K');
  if (opts.noResistor) {
    wire(h('u1', 'IO2'), ledPos);
  } else {
    wire(h('u1', 'IO2'), h('r1', '1'));
    wire(h('r1', '2'), ledPos);
  }
  wire(ledNeg, gndHole);

  // OLED: SDA=IO5, SCL=IO6, VCC=3V3, GND=GND
  if (!opts.dropGnd) wire(h('oled1', 'GND'), gndHole);
  if (!opts.dropVcc) wire(h('oled1', 'VCC'), v33Hole);
  if (!opts.dropSda) {
    wire(h('oled1', 'SDA'), h('u1', opts.swapI2c ? 'IO6' : 'IO5'));
  }
  wire(h('oled1', 'SCL'), h('u1', opts.swapI2c ? 'IO5' : 'IO6'));

  // Optional battery through power switch -> u1.5V (onboard 5V->3V3 LDO)
  if (opts.batterySwitch) {
    wire(h('bat1', '+'), h('pwrsw', '3')); // position 1 closes COM-3 (On), position 0 closes 1-COM (Off)
    wire(h('pwrsw', 'COM'), h('u1', '5V'));
    wire(h('bat1', '-'), gndHole);
  }

  return { board, layout: { placed, wires } };
}

// =========================================================================
// (h) Merged image from 4 files is byte-identical to esptool + boot_app0 check
// =========================================================================
hBlock: {
  const genBootApp0 = generateBootApp0();
  const pioBootApp0Path = process.env.HOME + '/.platformio/packages/framework-arduinoespressif32/tools/partitions/boot_app0.bin';
  if (fs.existsSync(pioBootApp0Path)) {
    const refBootApp0 = new Uint8Array(fs.readFileSync(pioBootApp0Path));
    assert.equal(genBootApp0.length, refBootApp0.length, 'boot_app0 length should match PlatformIO');
    assert.equal(Buffer.compare(genBootApp0, refBootApp0), 0, 'generated boot_app0 must be byte-identical to PlatformIO boot_app0.bin');
  }
  if (!c3Boot || !c3Parts || !c3App || !fwC3Esptool) break hBlock;

  // Merge from 3 files (generating boot_app0 automatically) and verify byte-identical to esptool merge_bin
  const mergedAuto = prepareEspFirmware(
    {
      files: [
        { name: 'bootloader.bin', bytes: c3Boot },
        { name: 'partitions.bin', bytes: c3Parts },
        { name: 'firmware.bin', bytes: c3App },
      ],
    },
    'esp32c3',
  );
  assert.equal(mergedAuto.chip, 'esp32c3');
  assert.equal(mergedAuto.appOffset, 0x10000);
  assert.equal(mergedAuto.bootloaderOffset, 0x0);
  assert.equal(mergedAuto.flashImage.length, fwC3Esptool.length, 'merged length matches esptool');
  assert.equal(Buffer.compare(mergedAuto.flashImage, fwC3Esptool), 0, 'merged image must be byte-identical to esptool');

  // Also test Arduino naming (*.ino.bootloader.bin / *.ino.partitions.bin / *.ino.bin)
  const mergedArduino = prepareEspFirmware(
    {
      files: [
        { name: 'sketch.ino.bootloader.bin', bytes: c3Boot },
        { name: 'sketch.ino.partitions.bin', bytes: c3Parts },
        { name: 'boot_app0.bin', bytes: genBootApp0 },
        { name: 'sketch.ino.bin', bytes: c3App },
      ],
    },
    'esp32c3',
  );
  assert.equal(Buffer.compare(mergedArduino.flashImage, fwC3Esptool), 0, 'Arduino 4-file merge matches esptool');
  console.log('PASS (h): 4-file merge & generated boot_app0 byte-identical to esptool (353,776 B)');
}

// =========================================================================
// (g) Wrong chip, unsupported chip, app-only file, garbage file, >16 MB
// =========================================================================
{
  // Wrong chip: C3 firmware on S3 SuperMini board
  const s3Setup = buildProof2Board('real-esp32-s3-supermini-hw747');
  const { report: s3Report } = inspectBoardForSim(s3Setup.board, s3Setup.layout, cat);
  assert.equal(s3Report.mcuChip, 'esp32s3');
  if (fwC3) {
    const wrongChip = checkCodeForBoard(s3Report, { name: 'proof2-c3.bin', bytes: fwC3 });
    assert.equal(wrongChip.ok, false);
    assert.equal(wrongChip.error, 'This firmware is for the ESP32-C3. Your board has an ESP32-S3.');
  }

  // Unsupported chip: ESP32-S2, ESP32-C2, ESP8266
  assert.equal(espBoardInfoOf('pw-esp32-s2-devkitm-1')?.chip, 'esp32s2');
  const sampleFw = fwC3 ?? new Uint8Array();
  assert.throws(() => prepareEspFirmware({ name: 'fw.bin', bytes: sampleFw }, 'esp32s2'), /ESP32-S2 firmware cannot run yet/);
  assert.throws(() => prepareEspFirmware({ name: 'fw.bin', bytes: sampleFw }, 'esp32c2'), /ESP32-C2 firmware cannot run yet/);
  assert.throws(() => prepareEspFirmware({ name: 'fw.bin', bytes: sampleFw }, 'esp32c61'), /ESP32-C61 firmware cannot run yet/);
  assert.throws(() => prepareEspFirmware({ name: 'fw.bin', bytes: sampleFw }, 'esp8266'), /ESP8266 firmware cannot run yet/);

  // App-only file
  const c3Setup = buildProof2Board('pw-esp32-c3-devkitm-1');
  const { report: c3Report } = inspectBoardForSim(c3Setup.board, c3Setup.layout, cat);
  if (c3App) {
    const appOnly = checkCodeForBoard(c3Report, { name: 'firmware.bin', bytes: c3App });
    assert.equal(appOnly.ok, false);
    assert.match(appOnly.error ?? '', /app-only/i);
    assert.match(appOnly.error ?? '', /bootloader\.bin/);
    assert.match(appOnly.error ?? '', /partitions\.bin/);
  }

  // Garbage file
  const garbage = checkCodeForBoard(c3Report, { name: 'junk.bin', bytes: new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x11]) });
  assert.equal(garbage.ok, false);
  assert.match(garbage.error ?? '', /not a valid ESP32/i);

  // Oversized file (>16 MB)
  const huge = new Uint8Array(16 * 1024 * 1024 + 16);
  const tooBig = checkCodeForBoard(c3Report, { name: 'huge.bin', bytes: huge });
  assert.equal(tooBig.ok, false);
  assert.match(tooBig.error ?? '', /16 MB/);

  if (fwC3 && c3App) console.log('PASS (g): wrong chip, unsupported chips, app-only, garbage, and >16 MB errors verified');
}

if (!fwC3 || !fwS3 || !fwC3Esptool || !fwPeriphC3 || !fwUsbJtagC3 || !fwEsp32 || !fwC6 || !fwServoDhtC3 || !fwDualUartUsbC3 || !fwI2sToneS3 || !c3Boot || !c3Parts || !c3App) {
  console.log(`SKIP esp.test.ts: firmware fixture folder absent (${FIXTURE_DIR})`);
  process.exit(0);
}

// =========================================================================
// (a) & (c-ok) Button -> LED (real mA from circuit) + OLED picture on C3 & S3
// =========================================================================
for (const [label, shelfId, fw] of [
  ['ESP32-C3', 'pw-esp32-c3-devkitm-1', fwC3],
  ['ESP32-S3 SuperMini', 'real-esp32-s3-supermini-hw747', fwS3],
  ['ESP32-S3 DevKitC', 'pw-esp32-s3-devkitc-1', fwS3],
] as const) {
  const { board, layout } = buildProof2Board(shelfId);
  const sim = new PerfwrightSimEngine(cat, wasm, espRuntime);
  sim.load({ board, layout, code: { name: `${label}.bin`, bytes: fw }, values: { d1: 'red' } });
  const loadedRep = sim.getReport();
  assert.equal(loadedRep?.mcuLabel, board.parts.u1.label, `${label}: mcuLabel should be user part label`);
  assert.equal(loadedRep?.mcuLanguage, 'firmware', `${label}: firmware run should report language=firmware`);
  if (shelfId === 'real-esp32-s3-supermini-hw747') assert.equal(loadedRep?.mcuSpecName, 'ESP32-S3-DevKitC-1');
  sim.start();

  // Wait for boot + initial OLED flush
  const bootStep = stepUntil(sim, () => sim.serial().includes('BOOT:'), { maxSimSec: 0.5, chunkSec: 0.04, deadlineMs: 4000 });
  assert.ok(sim.serial().includes('oled=ok'), `${label} should see OLED: ${sim.serial()}`);
  assert.equal(bootStep.parts.d1?.led?.currentMa ?? 0, 0, `${label} LED should start at 0 mA`);

  const oledBoot = bootStep.displays.find(d => d.partId === 'oled1');
  assert.ok(oledBoot?.rgba, `${label} OLED should emit RGBA frame on boot`);
  const litBefore = countLitOledPixels(oledBoot!.rgba!);
  assert.ok(litBefore > 100, `${label} OLED should have lit pixels on boot, got ${litBefore}`);

  // Press button -> LED turns on with real mA from circuit (~(3.3 - 1.8) / (330 + 40) ~= 3.5-4.5 mA) and OLED updates
  sim.setInput('sw1', 1);
  const pressStep = stepUntil(sim, () => sim.serial().includes('BTN: pressed count=1'), { maxSimSec: 0.3, chunkSec: 0.03, deadlineMs: 3000 });
  assert.ok(sim.serial().includes('BTN: pressed count=1 led=1 oled=ok'), `${label} press log: ${sim.serial()}`);
  const ledMaOn = pressStep.parts.d1?.led?.currentMa ?? 0;
  assert.ok(ledMaOn > 2.0 && ledMaOn < 8.0, `${label} LED current should be ~3-5 mA from 330R on 3.3V, got ${ledMaOn} mA`);
  assert.ok((pressStep.parts.d1?.led?.brightness ?? 0) > 0.3, `${label} LED brightness > 0.3`);

  const oledAfter = pressStep.displays.find(d => d.partId === 'oled1');
  assert.ok(oledAfter, `${label} OLED frame after press`);
  assert.notEqual(oledAfter!.hash, oledBoot!.hash, `${label} OLED picture hash should change on press`);
  if (oledAfter!.rgba) {
    const litAfter = countLitOledPixels(oledAfter!.rgba);
    assert.ok(litAfter > litBefore + 300, `${label} OLED should draw filled indicator box (before=${litBefore}, after=${litAfter})`);
  }

  // Release button, then press a second time -> toggles LED back off
  sim.setInput('sw1', 0);
  stepUntil(sim, () => sim.serial().includes('BTN: released'), { maxSimSec: 0.2, chunkSec: 0.03, deadlineMs: 2000 });
  sim.setInput('sw1', 1);
  const offStep = stepUntil(sim, () => sim.serial().includes('BTN: pressed count=2'), { maxSimSec: 0.2, chunkSec: 0.03, deadlineMs: 2000 });
  // One clean step after LED turned off so step-averaged current is 0
  const steadyOff = sim.step(0.02, 2000);
  assert.equal(steadyOff.parts.d1?.led?.currentMa ?? 0, 0, `${label} LED should return to 0 mA on 2nd press (was ${offStep.parts.d1?.led?.currentMa})`);

  sim.dispose();
  console.log(`PASS (a,c-ok) [${label}]: LED=${ledMaOn.toFixed(2)} mA, OLED lit=${litBefore} px -> hash changed`);
}

// =========================================================================
// (b) Button wire on another hole: pressing button does nothing
// =========================================================================
{
  const { board, layout } = buildProof2Board('pw-esp32-c3-devkitm-1', { btnWrongHole: true });
  const sim = new PerfwrightSimEngine(cat, wasm, espRuntime);
  sim.load({ board, layout, code: { name: 'c3.bin', bytes: fwC3 }, values: { d1: 'red' } });
  sim.start();
  stepUntil(sim, () => sim.serial().includes('BOOT:'), { maxSimSec: 0.5, deadlineMs: 4000 });

  sim.setInput('sw1', 1);
  const after = sim.step(0.1, 3000);
  assert.equal(sim.serial().includes('BTN: pressed'), false, 'button on wrong hole must not trigger firmware');
  assert.equal(after.parts.d1?.led?.currentMa ?? 0, 0, 'LED must stay at 0 mA when button is on wrong hole');
  sim.dispose();
  console.log('PASS (b): button on wrong hole -> 0 mA, no trigger');
}

// =========================================================================
// (c-faults) OLED wiring faults: missing SDA, missing VCC, missing GND, swapped SDA/SCL
// =========================================================================
for (const [name, opts] of [
  ['missing-SDA', { dropSda: true }],
  ['missing-VCC', { dropVcc: true }],
  ['missing-GND', { dropGnd: true }],
  ['swapped-SDA-SCL', { swapI2c: true }],
] as const) {
  const { board, layout } = buildProof2Board('pw-esp32-c3-devkitm-1', opts);
  const sim = new PerfwrightSimEngine(cat, wasm, espRuntime);
  sim.load({ board, layout, code: { name: 'c3.bin', bytes: fwC3 }, values: { d1: 'red' } });
  sim.start();
  const step = stepUntil(sim, () => sim.serial().includes('BOOT:'), { maxSimSec: 0.5, deadlineMs: 4000 });
  assert.ok(sim.serial().includes('oled=missing'), `${name}: firmware must see oled=missing, got: ${sim.serial()}`);
  const oled = step.displays.find(d => d.partId === 'oled1');
  const lit = oled?.rgba ? countLitOledPixels(oled.rgba) : 0;
  assert.equal(lit, 0, `${name}: OLED must stay dark (0 lit px), got ${lit}`);
  const pwrNote = `${board.parts.oled1.label} has no power.`;
  if (name === 'missing-VCC' || name === 'missing-GND') {
    assert.ok(step.missingNotes.includes(pwrNote), `${name}: expected "${pwrNote}" in ${JSON.stringify(step.missingNotes)}`);
  } else {
    assert.ok(!step.missingNotes.includes(pwrNote), `${name}: unexpected "${pwrNote}" in ${JSON.stringify(step.missingNotes)}`);
  }
  sim.dispose();
  console.log(`PASS (c-${name}): firmware saw oled=missing, OLED dark (0 px)`);
}

// =========================================================================
// (d) LED reversed -> dark; LED without resistor -> burn fault shows
// =========================================================================
{
  const rev = buildProof2Board('pw-esp32-c3-devkitm-1', { reverseLed: true });
  const sim = new PerfwrightSimEngine(cat, wasm, espRuntime);
  sim.load({ board: rev.board, layout: rev.layout, code: { name: 'c3.bin', bytes: fwC3 }, values: { d1: 'red' } });
  sim.start();
  stepUntil(sim, () => sim.serial().includes('BOOT:'), { maxSimSec: 0.5, deadlineMs: 4000 });
  sim.setInput('sw1', 1);
  stepUntil(sim, () => sim.serial().includes('BTN: pressed count=1'), { maxSimSec: 0.3, deadlineMs: 3000 });
  const step = sim.step(0.03, 2000);
  assert.equal(step.parts.d1?.led?.currentMa ?? 0, 0, 'reversed LED must draw 0 mA');
  assert.equal(step.parts.d1?.led?.brightness ?? 0, 0, 'reversed LED must have 0 brightness');
  sim.dispose();
}
{
  const burn = buildProof2Board('pw-esp32-c3-devkitm-1', { noResistor: true });
  const sim = new PerfwrightSimEngine(cat, wasm, espRuntime);
  sim.load({ board: burn.board, layout: burn.layout, code: { name: 'c3.bin', bytes: fwC3 }, values: { d1: 'red' } });
  sim.start();
  stepUntil(sim, () => sim.serial().includes('BOOT:'), { maxSimSec: 0.5, deadlineMs: 4000 });
  sim.setInput('sw1', 1);
  stepUntil(sim, () => sim.serial().includes('BTN: pressed count=1'), { maxSimSec: 0.3, deadlineMs: 3000 });
  const step = sim.step(0.03, 2000);
  const burnFault = step.faults.find(f => f.code === 'led-burnout');
  assert.ok(burnFault, `LED without resistor must trigger led-burnout fault, got: ${JSON.stringify(step.faults.map(f => f.code))}`);
  assert.equal(step.parts.d1?.burned, true, 'burned flag set on d1');
  sim.dispose();
  console.log('PASS (d): reversed LED=0 mA; LED without resistor -> led-burnout fault + burned=true');
}

// =========================================================================
// (e) PWM fade + analogRead pot + WS2812 colours + SPI ST7789 + serial RX + esp_restart
// =========================================================================
{
  const mcu = shelfToPart(getShelf('pw-esp32-c3-devkitm-1')) as OnboardPart;
  const led = shelfToPart(getShelf('kc-led-d5-0mm')) as OnboardPart;
  const res = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { value: '330' }) as OnboardPart;
  const pot = shelfToPart(getShelf('pw-pot-9mm'), { value: '10k' }) as OnboardPart;
  const strip = shelfToPart(getShelf('pw-ws2812b-strip'), { value: '3' }) as OnboardPart;
  const tft = shelfToPart(getShelf('pw-st7789-13')) as OnboardPart;

  const board: Board = {
    name: 'ESP32-C3 Peripherals',
    board: makeBoardGeom(26, 26),
    parts: { u1: mcu, r1: res, d1: led, pot1: pot, strip1: strip, tft1: tft },
    nets: {},
  };
  const placed: Layout['placed'] = {
    u1: { side: 'front', col: '02', row: 'V', rot: 0 },
    r1: { side: 'front', col: '15', row: 'U', rot: 0 },
    d1: { side: 'front', col: '15', row: 'R', rot: 0 },
    pot1: { side: 'front', col: '15', row: 'O', rot: 0 },
    strip1: { side: 'front', col: '15', row: 'L', rot: 0 },
    tft1: { side: 'front', col: '15', row: 'H', rot: 0 },
  };
  const h = makeHoleLookup(board, placed);
  const wires: Layout['wires'] = [];
  let wid = 0;
  const wire = (a: string, b: string) => wires.push({ id: `w${++wid}`, a, b, side: 'back' });

  const gnd = h('u1', 'GND');
  const v33 = h('u1', '3V3');
  const v5 = h('u1', '5V');

  // PWM LED on IO3 (1000 Hz LEDC)
  wire(h('u1', 'IO3'), h('r1', '1'));
  wire(h('r1', '2'), h('d1', 'A'));
  wire(h('d1', 'K'), gnd);

  // Pot on IO0 (1 -> GND, W -> IO0, 3 -> 3V3)
  wire(h('pot1', '1'), gnd);
  wire(h('pot1', 'W'), h('u1', 'IO0'));
  wire(h('pot1', '3'), v33);

  // WS2812 strip on IO8 (+5V -> 5V, DIN -> IO8, GND -> GND)
  wire(h('strip1', '+5V'), v5);
  wire(h('strip1', 'DIN'), h('u1', 'IO8'));
  wire(h('strip1', 'GND'), gnd);

  // ST7789 SPI TFT (SCK=IO4, MOSI=IO7, CS=IO10, DC=IO1, RST=IO2, VCC=3V3, GND=GND, BLK=3V3)
  wire(h('tft1', 'GND'), gnd);
  wire(h('tft1', 'VCC'), v33);
  wire(h('tft1', 'BLK'), v33);
  wire(h('tft1', 'SCL'), h('u1', 'IO4'));
  wire(h('tft1', 'SDA'), h('u1', 'IO7'));
  wire(h('tft1', 'RES'), h('u1', 'IO2'));
  wire(h('tft1', 'DC'), h('u1', 'IO1'));
  wire(h('tft1', 'CS'), h('u1', 'IO10'));

  const sim = new PerfwrightSimEngine(cat, wasm, espRuntime);
  sim.load({
    board,
    layout: { placed, wires },
    code: { name: 'periph-c3.bin', bytes: fwPeriphC3 },
    values: { d1: 'red', pot1: '10k', strip1: '3' },
  });
  sim.start();

  const readyStep = stepUntil(sim, () => sim.serial().includes('PERIPH_READY'), { maxSimSec: 0.6, chunkSec: 0.04, deadlineMs: 5000 });
  assert.ok(sim.serial().includes('PERIPH_READY'), `periph-c3 should boot and print PERIPH_READY: ${sim.serial()}`);

  // 1. WS2812B strip colours (Red, Green, Blue)
  const stripFrame = readyStep.displays.find(d => d.partId === 'strip1');
  assert.ok(stripFrame?.rgba, 'WS2812 strip should produce a display frame');
  const pxAt = (rgba: Uint8ClampedArray, w: number, x: number, y: number): [number, number, number] => {
    const o = (y * w + x) * 4;
    return [rgba[o], rgba[o + 1], rgba[o + 2]];
  };
  const led0 = pxAt(stripFrame!.rgba!, stripFrame!.width, 4, 4);
  const led1 = pxAt(stripFrame!.rgba!, stripFrame!.width, 12, 4);
  const led2 = pxAt(stripFrame!.rgba!, stripFrame!.width, 20, 4);
  assert.deepEqual(led0, [255, 0, 0], `WS2812 LED 0 should be red, got ${JSON.stringify(led0)}`);
  assert.deepEqual(led1, [0, 255, 0], `WS2812 LED 1 should be green, got ${JSON.stringify(led1)}`);
  assert.deepEqual(led2, [0, 0, 255], `WS2812 LED 2 should be blue, got ${JSON.stringify(led2)}`);

  // 2. SPI ST7789 TFT display picture (16x16 red square at top-left)
  const tftFrame = readyStep.displays.find(d => d.partId === 'tft1');
  assert.ok(tftFrame?.rgba, 'ST7789 TFT should produce a display frame');
  // In Perfwright's Tft model, mirrored=false with default MADCTL=0 flips X horizontally, so scan the whole frame for red pixels
  let redPixels = 0;
  for (let i = 0; i < tftFrame!.rgba!.length; i += 4) {
    if (tftFrame!.rgba![i] > 200 && tftFrame!.rgba![i + 1] < 30 && tftFrame!.rgba![i + 2] < 30) redPixels++;
  }
  assert.ok(redPixels >= 200, `ST7789 should show red 16x16 square (>=200 red px), got ${redPixels}`);

  // 3. PWM fade (starts at 64/255 = 25%, then 192/255 = 75%, then 255/255 = 100%, then 0)
  const pwm25 = sim.step(0.02, 2000).parts.d1?.led!;
  sim.sendSerial('PWM 192\n');
  stepUntil(sim, () => sim.serial().includes('PWM=192'), { maxSimSec: 0.2, chunkSec: 0.02, deadlineMs: 2000 });
  const pwm75 = sim.step(0.02, 2000).parts.d1?.led!;
  sim.sendSerial('PWM 255\n');
  stepUntil(sim, () => sim.serial().includes('PWM=255'), { maxSimSec: 0.2, chunkSec: 0.02, deadlineMs: 2000 });
  const pwm100 = sim.step(0.02, 2000).parts.d1?.led!;
  sim.sendSerial('PWM 0\n');
  stepUntil(sim, () => sim.serial().includes('PWM=0'), { maxSimSec: 0.2, chunkSec: 0.02, deadlineMs: 2000 });
  const pwm0 = sim.step(0.02, 2000).parts.d1?.led!;

  assert.ok(pwm25.currentMa > 0.5 && pwm25.brightness > 0.1, `PWM 25% should glow: ${JSON.stringify(pwm25)}`);
  assert.ok(pwm75.currentMa > pwm25.currentMa * 2.0, `PWM 75% (${pwm75.currentMa} mA) > 2x PWM 25% (${pwm25.currentMa} mA)`);
  assert.ok(pwm100.currentMa > pwm75.currentMa * 1.15, `PWM 100% (${pwm100.currentMa} mA) > PWM 75% (${pwm75.currentMa} mA)`);
  assert.ok(pwm100.brightness > pwm75.brightness && pwm75.brightness > pwm25.brightness, 'PWM brightness strictly rises with duty');
  assert.equal(pwm0.currentMa, 0, 'PWM 0% should be 0 mA');

  // 4. analogRead of pot follows slider (0.15 -> 0.50 -> 0.85)
  const lastAdcMv = () => {
    const matches = [...sim.serial().matchAll(/ADC raw=(\d+) mv=(\d+)/g)];
    return matches.length ? Number(matches[matches.length - 1][2]) : -1;
  };
  sim.setInput('pot1', 0.15);
  sim.step(0.04, 2000);
  sim.sendSerial('ADC\n');
  const prevLen1 = sim.serial().length;
  stepUntil(sim, () => sim.serial().slice(prevLen1).includes('ADC raw='), { maxSimSec: 0.2, chunkSec: 0.02, deadlineMs: 2000 });
  const mvLow = lastAdcMv();

  sim.setInput('pot1', 0.85);
  sim.step(0.04, 2000);
  sim.sendSerial('ADC\n');
  const prevLen2 = sim.serial().length;
  stepUntil(sim, () => sim.serial().slice(prevLen2).includes('ADC raw='), { maxSimSec: 0.2, chunkSec: 0.02, deadlineMs: 2000 });
  const mvHigh = lastAdcMv();

  assert.ok(mvLow > 200 && mvLow < 800, `pot at 15% of 3.3V should read ~495 mV, got ${mvLow} mV`);
  assert.ok(mvHigh > 2400 && mvHigh < 3100, `pot at 85% of 3.3V should read ~2805 mV, got ${mvHigh} mV`);

  // 5. esp_restart via serial command -> plain reset notice + fresh boot, then reboot-loop guard
  const beforeReboot = sim.serial().length;
  sim.sendSerial('REBOOT\n');
  stepUntil(sim, () => sim.serial().slice(beforeReboot).includes('PERIPH_READY'), { maxSimSec: 0.6, chunkSec: 0.04, deadlineMs: 4000 });
  const afterReboot = sim.serial().slice(beforeReboot);
  assert.ok(afterReboot.includes('[reset]'), `expected [reset] line in log: ${afterReboot}`);
  assert.ok(afterReboot.includes('PERIPH_READY'), 'firmware should boot again after esp_restart');

  // Trigger rapid reboot loop (4 more restarts within <2 s emulated time -> 5th restart stops with plain message)
  let loopStep = sim.step(0.01, 2000);
  for (let r = 0; r < 5 && !loopStep.stopped; r++) {
    const mark = sim.serial().length;
    sim.sendSerial('REBOOT\n');
    loopStep = stepUntil(sim, s => s.stopped || sim.serial().slice(mark).includes('PERIPH_READY'), {
      maxSimSec: 0.35,
      chunkSec: 0.04,
      deadlineMs: 3000,
    });
  }
  assert.equal(loopStep.stopped, true, 'reboot loop must stop simulation');
  assert.match(loopStep.crashed?.message ?? '', /reboot loop/i, `reboot loop message: ${loopStep.crashed?.message}`);

  sim.dispose();
  console.log(
    `PASS (e): PWM ${pwm25.currentMa}/${pwm75.currentMa}/${pwm100.currentMa} mA, ADC ${mvLow}->${mvHigh} mV, WS2812 RGB ok, ST7789 ${redPixels} red px, esp_restart + reboot-loop ok`,
  );
}

// =========================================================================
// (e2) Passive buzzer tone frequency (1000 Hz LEDC) + USB Serial/JTAG console
// =========================================================================
{
  const mcu = shelfToPart(getShelf('pw-esp32-c3-devkitm-1')) as OnboardPart;
  const buzzer = shelfToPart(getShelf('pw-buzzer-passive')) as OnboardPart;
  const board: Board = { name: 'ESP32-C3 Buzzer', board: makeBoardGeom(18, 22), parts: { u1: mcu, bz1: buzzer }, nets: {} };
  const placed: Layout['placed'] = {
    u1: { side: 'front', col: '02', row: 'S', rot: 0 },
    bz1: { side: 'front', col: '14', row: 'N', rot: 0 },
  };
  const h = makeHoleLookup(board, placed);
  const layout: Layout = {
    placed,
    wires: [
      { id: 'w1', a: h('u1', 'IO3'), b: h('bz1', '+'), side: 'back' },
      { id: 'w2', a: h('bz1', '-'), b: h('u1', 'GND'), side: 'back' },
    ],
  };
  const sim = new PerfwrightSimEngine(cat, wasm, espRuntime);
  sim.load({ board, layout, code: { name: 'periph-c3.bin', bytes: fwPeriphC3 } });
  sim.start();
  const ready = stepUntil(sim, () => sim.serial().includes('PERIPH_READY'), { maxSimSec: 0.5, chunkSec: 0.04, deadlineMs: 4000 });
  assert.equal(ready.parts.bz1?.buzzerHz, 1000, `passive buzzer on 1 kHz LEDC should read 1000 Hz, got ${ready.parts.bz1?.buzzerHz}`);
  sim.dispose();
  console.log('PASS (e2-buzzer): passive buzzer reads exact 1000 Hz from LEDC PwmState');
}
{
  const mcu = shelfToPart(getShelf('pw-esp32-c3-devkitm-1')) as OnboardPart;
  const board: Board = { name: 'ESP32-C3 USB-JTAG', board: makeBoardGeom(18, 22), parts: { u1: mcu }, nets: {} };
  const layout: Layout = { placed: { u1: { side: 'front', col: '02', row: 'S', rot: 0 } }, wires: [] };
  const sim = new PerfwrightSimEngine(cat, wasm, espRuntime);
  sim.load({ board, layout, code: { name: 'usb-jtag-c3.bin', bytes: fwUsbJtagC3 } });
  sim.start();
  stepUntil(sim, () => sim.serial().includes('USB_LINE_3'), { maxSimSec: 0.5, chunkSec: 0.04, deadlineMs: 4000 });
  assert.ok(sim.serial().includes('USB_JTAG_BOOT'), `USB-JTAG serial missing boot line: ${sim.serial()}`);
  assert.ok(sim.serial().includes('USB_LINE_3'), `USB-JTAG serial missing loop lines: ${sim.serial()}`);
  sim.dispose();
  console.log('PASS (e2-usb-jtag): USB Serial/JTAG console captured cleanly (USB_JTAG_BOOT + USB_LINE_1..3)');
}

// =========================================================================
// (f) Board on battery through a switch: off=no power, on=boots, off+on=boots again
// =========================================================================
{
  const { board, layout } = buildProof2Board('pw-esp32-c3-devkitm-1', { batterySwitch: true });
  const sim = new PerfwrightSimEngine(cat, wasm, espRuntime);
  sim.load({ board, layout, code: { name: 'c3.bin', bytes: fwC3 }, power: 'bat1', values: { d1: 'red' } });
  sim.start();

  // Switch starts at position 0 (Off: 1-COM closed, COM-3 open) -> no power
  const offStep = sim.step(0.05, 2000);
  assert.equal(offStep.powered, false, 'board must be unpowered while battery switch is off');
  assert.equal(sim.serial().includes('BOOT:'), false, 'unpowered board must not boot');
  assert.ok(offStep.faults.some(f => f.code === 'no-power'), 'should report no-power fault while switch is off');

  // Switch ON -> boots
  sim.setInput('pwrsw', 1);
  const onStep1 = stepUntil(sim, () => sim.serial().includes('BOOT:'), { maxSimSec: 0.6, chunkSec: 0.04, deadlineMs: 4000 });
  assert.equal(onStep1.powered, true, 'board must be powered when switch is on');
  const bootsAfter1 = (sim.serial().match(/BOOT:/g) ?? []).length;
  assert.equal(bootsAfter1, 1, 'should boot once when switch turns on');

  // Switch OFF -> loses power
  sim.setInput('pwrsw', 0);
  const offStep2 = sim.step(0.05, 2000);
  assert.equal(offStep2.powered, false, 'board must lose power when switch turns off');

  // Switch ON again -> boots a second time from scratch!
  sim.setInput('pwrsw', 1);
  stepUntil(sim, () => (sim.serial().match(/BOOT:/g) ?? []).length >= 2, { maxSimSec: 0.6, chunkSec: 0.04, deadlineMs: 4000 });
  const bootsAfter2 = (sim.serial().match(/BOOT:/g) ?? []).length;
  assert.equal(bootsAfter2, 2, `board must boot again after power cycle, got ${bootsAfter2} boots`);

  sim.dispose();
  console.log('PASS (f): battery+switch off=no power, on=boot #1, off=dead, on=boot #2');
}

// =========================================================================
// (i) Measured speed: simulated seconds per real second for C3 and S3 OLED firmware
// =========================================================================
for (const [label, shelfId, fw] of [
  ['C3-OLED', 'pw-esp32-c3-devkitm-1', fwC3],
  ['S3-OLED', 'pw-esp32-s3-devkitc-1', fwS3],
] as const) {
  const { board, layout } = buildProof2Board(shelfId);
  const sim = new PerfwrightSimEngine(cat, wasm, espRuntime);
  sim.load({ board, layout, code: { name: `${label}.bin`, bytes: fw }, values: { d1: 'red' } });
  sim.start();

  const tBoot0 = performance.now();
  stepUntil(sim, () => sim.serial().includes('BOOT:'), { maxSimSec: 0.6, chunkSec: 0.05, deadlineMs: 5000 });
  const bootWallMs = performance.now() - tBoot0;

  // Measure steady-state 1.0 simulated second (with a button press + OLED redraw mid-way)
  const simStart = sim.step(0.001, 2000).simTime;
  const profBefore = { ...sim.getEspProfile()! };
  const tRun0 = performance.now();
  for (let i = 0; i < 20; i++) {
    if (i === 5) sim.setInput('sw1', 1);
    if (i === 7) sim.setInput('sw1', 0);
    sim.step(0.05, 5000);
  }
  const runWallMs = performance.now() - tRun0;
  const simEnd = sim.step(0.001, 2000).simTime;
  const profAfter = sim.getEspProfile()!;

  const simSec = simEnd - simStart;
  const speed = simSec / (runWallMs / 1000);
  const dRun = profAfter.runUntilMs - profBefore.runUntilMs;
  const dCosim = profAfter.cosimDrainMs - profBefore.cosimDrainMs;
  const dReg = profAfter.regReadMs - profBefore.regReadMs;
  const dSim = profAfter.simStepMs - profBefore.simStepMs;
  const dSettle = profAfter.settleMs - profBefore.settleMs;
  const dBatches = profAfter.batches - profBefore.batches;
  const dDecodes = profAfter.cosimDecodeCount - profBefore.cosimDecodeCount;
  const dSkips = profAfter.clockSkipCount - profBefore.clockSkipCount;

  console.log(
    `MEASURE (i) [${label}]: boot=${bootWallMs.toFixed(0)}ms | steady ${simSec.toFixed(3)}s in ${runWallMs.toFixed(1)}ms = ${speed.toFixed(2)}x realtime | ` +
      `run_until=${dRun.toFixed(1)}ms cosim=${dCosim.toFixed(1)}ms regs=${dReg.toFixed(1)}ms perfsim=${dSim.toFixed(1)}ms settle=${dSettle.toFixed(1)}ms | ` +
      `batches=${dBatches} decodes=${dDecodes} clockSkips=${dSkips}`,
  );
  sim.dispose();
}

// =========================================================================
// (j) Classic ESP32 (pw-esp32-devkit-v1 with VIN, pw-esp32-devkitc) & ESP32-C6
//     Prove bootloader offset (0x1000 on classic ESP32, 0x0 on C6), button, LED mA, OLED, missing SDA
// =========================================================================
for (const cfg of [
  {
    label: 'ESP32-DevKit-V1',
    mcuId: 'pw-esp32-devkit-v1',
    fw: fwEsp32,
    chip: 'esp32' as const,
    bootOff: 0x1000,
    pwrPin: 'VIN',
    pBtn: 'D4',
    pLed: 'D18',
    pSda: 'D21',
    pScl: 'D22',
  },
  {
    label: 'ESP32-DevKitC',
    mcuId: 'pw-esp32-devkitc',
    fw: fwEsp32,
    chip: 'esp32' as const,
    bootOff: 0x1000,
    pwrPin: '5V',
    pBtn: 'IO4',
    pLed: 'IO18',
    pSda: 'IO21',
    pScl: 'IO22',
  },
  {
    label: 'ESP32-C6-DevKitC-1',
    mcuId: 'pw-esp32-c6-devkitc-1',
    fw: fwC6,
    chip: 'esp32c6' as const,
    bootOff: 0x0,
    pwrPin: '5V',
    pBtn: 'IO9',
    pLed: 'IO2',
    pSda: 'IO5',
    pScl: 'IO6',
  },
]) {
  const prep = prepareEspFirmware({ name: `${cfg.label}.bin`, bytes: cfg.fw }, cfg.chip);
  assert.equal(prep.bootloaderOffset, cfg.bootOff, `${cfg.label} bootloader offset`);

  const buildChipBoard = (dropSda = false, useBattery = false) => {
    const parts: Board['parts'] = {
      u1: shelfToPart(getShelf(cfg.mcuId)) as OnboardPart,
      sw1: shelfToPart(getShelf('kc-sw-tactile-straight-k')) as OnboardPart,
      r1: shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { value: '330' }) as OnboardPart,
      d1: shelfToPart(getShelf('kc-led-d5-0mm')) as OnboardPart,
      oled1: shelfToPart(getShelf('pw-ssd1306-i2c-gnd-vcc')) as OnboardPart,
    };
    const placed: Layout['placed'] = {
      u1: { side: 'front', col: '02', row: 'X', rot: 0 },
      sw1: { side: 'front', col: '15', row: 'V', rot: 0 },
      r1: { side: 'front', col: '15', row: 'R', rot: 0 },
      d1: { side: 'front', col: '15', row: 'O', rot: 0 },
      oled1: { side: 'front', col: '15', row: 'K', rot: 0 },
    };
    if (useBattery) {
      parts.bat1 = shelfToPart(getShelf('pw-battery-9v')) as OnboardPart;
      placed.bat1 = { side: 'front', col: '15', row: 'G', rot: 0 };
    }
    const board: Board = { name: cfg.label, board: makeBoardGeom(26, 28), parts, nets: {} };
    const h = makeHoleLookup(board, placed);
    const wires: Layout['wires'] = [];
    let wid = 0;
    const wire = (a: string, b: string) => wires.push({ id: `w${++wid}`, a, b, side: 'back' });
    wire(h('u1', cfg.pBtn), h('sw1', '1'));
    wire(h('sw1', '2'), h('u1', 'GND'));
    wire(h('u1', cfg.pLed), h('r1', '1'));
    wire(h('r1', '2'), h('d1', 'A'));
    wire(h('d1', 'K'), h('u1', 'GND'));
    wire(h('oled1', 'GND'), h('u1', 'GND'));
    wire(h('oled1', 'VCC'), h('u1', '3V3'));
    if (!dropSda) wire(h('oled1', 'SDA'), h('u1', cfg.pSda));
    wire(h('oled1', 'SCL'), h('u1', cfg.pScl));
    if (useBattery) {
      wire(h('bat1', '+'), h('u1', cfg.pwrPin));
      wire(h('bat1', '-'), h('u1', 'GND'));
    }
    return { board, layout: { placed, wires } };
  };

  // Full board: verify power via VIN/5V on battery for devkit-v1, button -> LED mA + OLED redraw
  const useBat = cfg.mcuId === 'pw-esp32-devkit-v1';
  const { board, layout } = buildChipBoard(false, useBat);
  const sim = new PerfwrightSimEngine(cat, wasm, espRuntime);
  sim.load({
    board,
    layout,
    code: { name: `${cfg.label}.bin`, bytes: cfg.fw },
    power: useBat ? 'bat:bat1' : undefined,
    values: { d1: 'red' },
  });
  sim.start();
  const bootStep = stepUntil(sim, () => sim.serial().includes('BOOT:'), { maxSimSec: 1.0, chunkSec: 0.05, deadlineMs: 4000 });
  assert.ok(sim.serial().includes(`BOOT: chip=${cfg.chip} oled=ok`), `${cfg.label} boot serial: ${sim.serial()}`);
  const bootOled = bootStep.displays.find(d => d.partId === 'oled1');
  assert.ok(bootOled?.rgba && countLitOledPixels(bootOled.rgba) > 100, `${cfg.label} OLED lit at boot`);

  sim.setInput('sw1', 1);
  const pressStep = stepUntil(sim, () => sim.serial().includes('BTN: pressed count=1'), { maxSimSec: 0.4, chunkSec: 0.03, deadlineMs: 3000 });
  const ledMa = pressStep.parts.d1?.led?.currentMa ?? 0;
  assert.ok(ledMa >= 2 && ledMa <= 8, `${cfg.label} LED current expected 2..8 mA, got ${ledMa}`);
  const pressOled = pressStep.displays.find(d => d.partId === 'oled1');
  assert.ok(pressOled?.rgba && countLitOledPixels(pressOled.rgba) > countLitOledPixels(bootOled!.rgba!), `${cfg.label} OLED updated on press`);
  sim.setInput('sw1', 0);
  sim.dispose();

  // Missing SDA: OLED stays dark and firmware logs oled=missing
  const { board: noSdaB, layout: noSdaL } = buildChipBoard(true, false);
  const simNoSda = new PerfwrightSimEngine(cat, wasm, espRuntime);
  simNoSda.load({ board: noSdaB, layout: noSdaL, code: { name: `${cfg.label}.bin`, bytes: cfg.fw }, values: { d1: 'red' } });
  simNoSda.start();
  const sNoSda = stepUntil(simNoSda, () => simNoSda.serial().includes('BOOT:'), { maxSimSec: 1.0, chunkSec: 0.05, deadlineMs: 4000 });
  assert.ok(simNoSda.serial().includes('oled=missing'), `${cfg.label} missing SDA should report oled=missing: ${simNoSda.serial()}`);
  const darkOled = sNoSda.displays.find(d => d.partId === 'oled1');
  assert.equal(darkOled?.rgba ? countLitOledPixels(darkOled.rgba) : 0, 0, `${cfg.label} OLED must be dark without SDA`);
  simNoSda.dispose();
  console.log(`PASS (j) [${cfg.label}]: boot@0x${cfg.bootOff.toString(16)}, btn+LED(${ledMa.toFixed(1)}mA)+OLED ok, missing SDA dark`);
}

// =========================================================================
// (k) SG90 servo (50 Hz LEDC PWM) + DHT22 1-wire sensor on ESP32-C3
// =========================================================================
{
  const buildServoDhtBoard = (dropDhtPower = false) => {
    const parts: Board['parts'] = {
      u1: shelfToPart(getShelf('pw-esp32-c3-devkitm-1')) as OnboardPart,
      srv1: shelfToPart(getShelf('pw-servo-sg90')) as OnboardPart,
      dht1: shelfToPart(getShelf('pw-dht22')) as OnboardPart,
    };
    const placed: Layout['placed'] = {
      u1: { side: 'front', col: '02', row: 'X', rot: 0 },
      srv1: { side: 'front', col: '15', row: 'V', rot: 0 },
      dht1: { side: 'front', col: '15', row: 'O', rot: 0 },
    };
    const board: Board = { name: 'C3 servo + DHT22', board: makeBoardGeom(24, 28), parts, nets: {} };
    const h = makeHoleLookup(board, placed);
    const wires: Layout['wires'] = [
      { id: 'w1', a: h('u1', 'IO3'), b: h('srv1', 'SIG'), side: 'back' },
      { id: 'w2', a: h('u1', '5V'), b: h('srv1', 'VCC'), side: 'back' },
      { id: 'w3', a: h('u1', 'GND'), b: h('srv1', 'GND'), side: 'back' },
      { id: 'w4', a: h('u1', 'IO4'), b: h('dht1', 'DATA'), side: 'back' },
      { id: 'w5', a: h('u1', 'GND'), b: h('dht1', 'GND'), side: 'back' },
    ];
    if (!dropDhtPower) wires.push({ id: 'w6', a: h('u1', '3V3'), b: h('dht1', 'VCC'), side: 'back' });
    return { board, layout: { placed, wires } };
  };

  const { board, layout } = buildServoDhtBoard(false);
  const sim = new PerfwrightSimEngine(cat, wasm, espRuntime);
  sim.load({ board, layout, code: { name: 'servo-dht.bin', bytes: fwServoDhtC3 } });
  sim.start();
  const sBoot = stepUntil(sim, () => sim.serial().includes('SERVO_DHT_READY'), { maxSimSec: 0.8, chunkSec: 0.05, deadlineMs: 4000 });
  assert.ok(sim.serial().includes('DHT: T=21.0 H=45.0'), `initial DHT22 read failed: ${sim.serial()}`);
  const angMid = sBoot.parts.srv1?.servoAngle ?? -1;
  assert.ok(Math.abs(angMid - 90) < 3, `expected servo ~90 deg at 1472 us, got ${angMid}`);

  // Move servo to 0 deg (544 us) and 180 deg (2400 us)
  sim.sendSerial('SERVO 544\n');
  const s0 = stepUntil(sim, s => (s.parts.srv1?.servoAngle ?? 99) < 3, { maxSimSec: 0.4, chunkSec: 0.04, deadlineMs: 3000 });
  assert.ok((s0.parts.srv1?.servoAngle ?? 99) < 3, `expected servo ~0 deg, got ${s0.parts.srv1?.servoAngle}`);

  sim.sendSerial('SERVO 2400\n');
  const s180 = stepUntil(sim, s => (s.parts.srv1?.servoAngle ?? 0) > 177, { maxSimSec: 0.4, chunkSec: 0.04, deadlineMs: 3000 });
  assert.ok((s180.parts.srv1?.servoAngle ?? 0) > 177, `expected servo ~180 deg, got ${s180.parts.srv1?.servoAngle}`);

  // Change DHT22 sensor knobs and re-read twice to prove bidirectional pad is not stuck after first read
  sim.setSensor('dht1', 'temperature', 31.4);
  sim.setSensor('dht1', 'humidity', 72.5);
  sim.sendSerial('DHT\n');
  stepUntil(sim, () => sim.serial().includes('DHT: T=31.4 H=72.5'), { maxSimSec: 0.4, chunkSec: 0.04, deadlineMs: 3000 });
  assert.ok(sim.serial().includes('DHT: T=31.4 H=72.5'), `second DHT22 read failed: ${sim.serial()}`);

  sim.setSensor('dht1', 'temperature', -5.2);
  sim.setSensor('dht1', 'humidity', 20.0);
  sim.sendSerial('DHT\n');
  stepUntil(sim, () => sim.serial().includes('DHT: T=-5.2 H=20.0'), { maxSimSec: 0.4, chunkSec: 0.04, deadlineMs: 3000 });
  assert.ok(sim.serial().includes('DHT: T=-5.2 H=20.0'), `third DHT22 read failed: ${sim.serial()}`);
  sim.dispose();

  // Unpowered DHT22 must fail with DHT: ERR
  const { board: bUnp, layout: lUnp } = buildServoDhtBoard(true);
  const simUnp = new PerfwrightSimEngine(cat, wasm, espRuntime);
  simUnp.load({ board: bUnp, layout: lUnp, code: { name: 'servo-dht.bin', bytes: fwServoDhtC3 } });
  simUnp.start();
  stepUntil(simUnp, () => simUnp.serial().includes('SERVO_DHT_READY'), { maxSimSec: 0.8, chunkSec: 0.05, deadlineMs: 4000 });
  assert.ok(simUnp.serial().includes('DHT: ERR'), `unpowered DHT22 must fail: ${simUnp.serial()}`);
  simUnp.dispose();
  console.log('PASS (k): SG90 servo (90->0->180 deg) + DHT22 multi-read (21.0->31.4->-5.2 C) + unpowered DHT ERR');
}

// =========================================================================
// (l) Dual UART0 + USB Serial/JTAG output on ESP32-C3 shows both streams
// =========================================================================
{
  const parts: Board['parts'] = { u1: shelfToPart(getShelf('pw-esp32-c3-devkitm-1')) as OnboardPart };
  const placed: Layout['placed'] = { u1: { side: 'front', col: '02', row: 'X', rot: 0 } };
  const board: Board = { name: 'C3 dual console', board: makeBoardGeom(18, 26), parts, nets: {} };
  const sim = new PerfwrightSimEngine(cat, wasm, espRuntime);
  sim.load({ board, layout: { placed, wires: [] }, code: { name: 'dual.bin', bytes: fwDualUartUsbC3 } });
  sim.start();
  stepUntil(sim, () => sim.serial().includes('USB_TICK_3') && sim.serial().includes('UART0_TICK_3'), {
    maxSimSec: 0.6,
    chunkSec: 0.05,
    deadlineMs: 3000,
  });
  assert.ok(sim.serial().includes('FROM_USB_JTAG'), `missing USB-JTAG output: ${sim.serial()}`);
  assert.ok(sim.serial().includes('FROM_UART0_LINE_1'), `missing UART0 output: ${sim.serial()}`);
  assert.ok(sim.serial().includes('USB_TICK_3') && sim.serial().includes('UART0_TICK_3'), `missing dual ticks: ${sim.serial()}`);
  sim.dispose();
  console.log('PASS (l): dual UART0 + USB Serial/JTAG firmware shows both streams');
}

// =========================================================================
// (m) WS2812 strip honesty: DIN shorted to GND through a resistor stays dark
// =========================================================================
{
  const parts: Board['parts'] = {
    u1: shelfToPart(getShelf('pw-esp32-c3-devkitm-1')) as OnboardPart,
    r1: shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { value: '1k' }) as OnboardPart,
    s1: shelfToPart(getShelf('pw-ws2812b-strip')) as OnboardPart,
  };
  const placed: Layout['placed'] = {
    u1: { side: 'front', col: '02', row: 'X', rot: 0 },
    r1: { side: 'front', col: '15', row: 'R', rot: 0 },
    s1: { side: 'front', col: '15', row: 'M', rot: 0 },
  };
  const board: Board = { name: 'WS2812 short', board: makeBoardGeom(24, 28), parts, nets: {} };
  const h = makeHoleLookup(board, placed);
  const wires: Layout['wires'] = [
    { id: 'w1', a: h('u1', 'GND'), b: h('s1', 'GND'), side: 'back' },
    { id: 'w2', a: h('u1', '5V'), b: h('s1', '+5V'), side: 'back' },
    { id: 'w3', a: h('u1', 'IO8'), b: h('r1', '1'), side: 'back' },
    { id: 'w4', a: h('r1', '2'), b: h('s1', 'DIN'), side: 'back' },
    { id: 'w5', a: h('s1', 'DIN'), b: h('u1', 'GND'), side: 'back' }, // short DIN to GND
  ];
  const sim = new PerfwrightSimEngine(cat, wasm, espRuntime);
  sim.load({ board, layout: { placed, wires }, code: { name: 'periph.bin', bytes: fwPeriphC3 } });
  sim.start();
  const s = stepUntil(sim, () => sim.serial().includes('PERIPH_READY'), { maxSimSec: 0.6, chunkSec: 0.05, deadlineMs: 3000 });
  const strip = s.displays.find(d => d.partId === 's1');
  const sum = strip?.rgba ? strip.rgba[0] + strip.rgba[1] + strip.rgba[2] : 0;
  assert.equal(sum, 0, `WS2812 strip with DIN shorted to GND must stay dark, got pixel [${strip?.rgba?.slice(0, 3)}]`);
  sim.dispose();
  console.log('PASS (m): WS2812 strip stays dark when DIN is shorted to GND');
}

// =========================================================================
// (n) I2S audio honesty: 440 Hz tone on MAX98357A, unwired DIN, unpowered amp
// =========================================================================
{
  const runI2s = (
    opts: { dropDin?: boolean; dropBclk?: boolean; dropWs?: boolean; dropPower?: boolean; dinViaPads?: 'linked' | 'unlinked'; ampPads?: 'open' | 'speaker' } = {},
    maxSec = 0.35,
  ) => {
    const parts: Board['parts'] = {
      u1: shelfToPart(getShelf('real-esp32-s3-supermini-hw747')) as OnboardPart,
      amp1: shelfToPart(getShelf('pw-adafruit-max98357')) as OnboardPart,
    };
    if (opts.dinViaPads) {
      parts.pads = { label: 'Back pads', kind: 'offboard', pins: ['IO7', 'FOO'], ...(opts.dinViaPads === 'linked' ? { pads_of: 'u1' } : {}) };
    }
    if (opts.ampPads) {
      parts.amp_spk = { label: 'Speaker terminals', kind: 'offboard', pins: ['+', '-'], pads_of: 'amp1' };
      if (opts.ampPads === 'speaker') parts.spk = shelfToPart(getShelf('pw-speaker-8r'), { asOffboard: true });
    }
    const placed: Layout['placed'] = {
      u1: { side: 'front', col: '02', row: 'W', rot: 0 },
      amp1: { side: 'front', col: '12', row: 'M', rot: 0 },
    };
    const board: Board = { name: 'I2S tone', board: makeBoardGeom(18, 24), parts, nets: {} };
    const h = makeHoleLookup(board, placed);
    const wires: Layout['wires'] = [
      { id: 'w1', a: h('u1', 'GND'), b: h('amp1', 'GND'), side: 'back' },
      ...(opts.dropBclk ? [] : [{ id: 'w2', a: h('u1', 'IO5'), b: h('amp1', 'BCLK'), side: 'back' as const }]),
      ...(opts.dropWs ? [] : [{ id: 'w3', a: h('u1', 'IO6'), b: h('amp1', 'LRC'), side: 'back' as const }]),
      ...(opts.dropPower ? [] : [{ id: 'w4', a: h('u1', '5V'), b: h('amp1', 'Vin'), side: 'back' as const }]),
      ...(opts.dropDin ? [] : [{ id: 'w5', a: opts.dinViaPads ? 'pads.IO7' : h('u1', 'IO7'), b: h('amp1', 'DIN'), side: 'back' as const, ...(opts.dinViaPads ? { kind: 'lead' as const } : {}) }]),
      ...(opts.ampPads === 'speaker' ? [
        { id: 'w6', a: 'amp_spk.+', b: 'spk.1', side: 'back' as const, kind: 'lead' as const },
        { id: 'w7', a: 'amp_spk.-', b: 'spk.2', side: 'back' as const, kind: 'lead' as const },
      ] : []),
    ];
    const sim = new PerfwrightSimEngine(cat, wasm, espRuntime);
    sim.load({ board, layout: { placed, wires }, code: { name: 'i2s-tone-s3.bin', bytes: fwI2sToneS3 } });
    sim.start();
    const chunks: Uint8Array[] = [];
    const st: { fmt: { sampleRateHz: number; channels: number; bits: number } | null; heard: boolean; notes: string[]; codePins: ReturnType<PerfwrightSimEngine['codePins']> } = { fmt: null, heard: false, notes: [], codePins: [] };
    let last = sim.step(0.02, 2000);
    const collect = () => {
      st.notes = last.missingNotes;
      st.codePins = sim.codePins();
      if (last.audio?.pcm.length) {
        st.fmt = { sampleRateHz: last.audio.sampleRateHz, channels: last.audio.channels, bits: last.audio.bits };
        chunks.push(last.audio.pcm);
        if (last.audio.heard) st.heard = true;
      }
    };
    collect();
    while (last.simTime < maxSec && !last.stopped) { last = sim.step(0.02, 2000); collect(); }
    sim.dispose();
    return { pcm: Buffer.concat(chunks), ...st };
  };

  // Test A: wired MAX98357A -> heard 16 kHz / 2 ch / 16 bit 440 Hz tone
  const a = runI2s();
  assert.ok(a.pcm.length > 0 && a.fmt, 'Test A: expected I2S PCM audio');
  assert.equal(a.heard, true, 'Test A: audio must be heard when wired and powered');
  assert.deepEqual(a.fmt, { sampleRateHz: 16000, channels: 2, bits: 16 });
  const frames = Math.floor(a.pcm.length / 4);
  const left = new Float64Array(frames);
  for (let i = 0; i < frames; i++) left[i] = a.pcm.readInt16LE(i * 4) / 32768;
  let start = 0;
  while (start < frames && Math.abs(left[start]) < 1e-4) start++;
  let crossings = 0, firstX = -1, lastX = -1;
  for (let i = start + 1; i < frames; i++) {
    if (left[i - 1] <= 0 && left[i] > 0) {
      const pos = i - 1 - left[i - 1] / (left[i] - left[i - 1]);
      if (firstX < 0) firstX = pos;
      lastX = pos; crossings++;
    }
  }
  const hz = crossings > 1 ? ((crossings - 1) * a.fmt.sampleRateHz) / (lastX - firstX) : 0;
  assert.ok(Math.abs(hz - 440) <= 2, `Test A: expected 440 +/- 2 Hz, got ${hz.toFixed(2)} Hz`);

  // Test B: DIN wire removed -> audio produced, heard false, note mentions IO7
  const b = runI2s({ dropDin: true }, 0.25);
  assert.ok(b.pcm.length > 0, 'Test B: audio should still be produced without DIN wire');
  assert.equal(b.heard, false, 'Test B: audio must not be heard without DIN wire');
  assert.ok(b.notes.some(n => n.includes('IO7') && /DIN/i.test(n)), `Test B: expected IO7 DIN note, got ${JSON.stringify(b.notes)}`);

  // Test C: amplifier supply wire removed -> audio produced, heard false, power note
  const c = runI2s({ dropPower: true }, 0.25);
  assert.ok(c.pcm.length > 0, 'Test C: audio should still be produced without amp power');
  assert.equal(c.heard, false, 'Test C: audio must not be heard without amp power');
  assert.ok(c.notes.some(n => /power/i.test(n)), `Test C: expected power note, got ${JSON.stringify(c.notes)}`);

  // Test D: DIN wired only via pads_of controller part -> heard=true, unknown pad noted; without pads_of -> heard=false
  const dOk = runI2s({ dinViaPads: 'linked' }, 0.25);
  assert.equal(dOk.heard, true, `Test D: DIN via pads_of must be heard; notes=${JSON.stringify(dOk.notes)}`);
  assert.ok(dOk.notes.includes('Pad FOO on ESP32-S3 SuperMini (HW-747) is not a pin the simulator knows.'), `Test D: expected unknown pad note, got ${JSON.stringify(dOk.notes)}`);
  assert.ok(!dOk.notes.some(n => n.includes('The code drives IO7')), `Test D: IO7 via pads_of must not report unwired: ${JSON.stringify(dOk.notes)}`);
  const dNoLink = runI2s({ dinViaPads: 'unlinked' }, 0.25);
  assert.equal(dNoLink.heard, false, 'Test D: without pads_of, DIN on off-board part must not be heard');

  // Test E: BCLK wire removed -> heard=false with BCLK note; LRC wire removed -> heard=false with LRC note
  const eBclk = runI2s({ dropBclk: true }, 0.25);
  assert.equal(eBclk.heard, false, 'Test E: audio must not be heard without BCLK');
  assert.ok(eBclk.notes.includes("The amplifier's BCLK is not wired to IO5."), `Test E: expected BCLK note, got ${JSON.stringify(eBclk.notes)}`);
  const eWs = runI2s({ dropWs: true }, 0.25);
  assert.equal(eWs.heard, false, 'Test E: audio must not be heard without LRC');
  assert.ok(eWs.notes.includes("The amplifier's LRC is not wired to IO6."), `Test E: expected LRC note, got ${JSON.stringify(eWs.notes)}`);

  // Test F: amplifier with pads_of "+"/"-" terminals needs a speaker wired across them
  const fOpen = runI2s({ ampPads: 'open' }, 0.25);
  assert.equal(fOpen.heard, false, 'Test F: amp with +/- pads and no speaker must not be heard');
  assert.ok(fOpen.notes.includes('No speaker is wired to the amplifier.'), `Test F: expected speaker note, got ${JSON.stringify(fOpen.notes)}`);
  const fSpk = runI2s({ ampPads: 'speaker' }, 0.25);
  assert.equal(fSpk.heard, true, `Test F: amp with +/- pads and speaker wired must be heard; notes=${JSON.stringify(fSpk.notes)}`);

  console.log(`PASS (n): I2S 440 Hz tone (${hz.toFixed(2)} Hz, ${a.pcm.length} B heard=true), no-DIN, no-power, pads_of (D), no-BCLK/LRC (E), amp pads+speaker (F)`);
}

// =========================================================================
// (o) Driven unwired pin note: present when IO2 unwired, absent when wired to LED
// =========================================================================
{
  const runPinCheck = (dropLedWire: boolean) => {
    const { board, layout } = buildProof2Board('pw-esp32-c3-devkitm-1');
    const h = makeHoleLookup(board, layout.placed), io2 = h('u1', 'IO2');
    const wires = dropLedWire ? layout.wires.filter(w => w.a !== io2 && w.b !== io2) : layout.wires;
    const sim = new PerfwrightSimEngine(cat, wasm, espRuntime);
    sim.load({ board, layout: { placed: layout.placed, wires }, code: { name: 'c3.bin', bytes: fwC3 }, values: { d1: 'red' } });
    sim.start();
    stepUntil(sim, () => sim.serial().includes('BOOT:'), { maxSimSec: 0.5, deadlineMs: 4000 });
    sim.setInput('sw1', 1);
    const step = stepUntil(sim, () => sim.serial().includes('BTN: pressed count=1'), { maxSimSec: 0.3, deadlineMs: 3000 });
    sim.dispose();
    return step.missingNotes;
  };
  const note = 'The code drives IO2, but nothing is wired to it.';
  assert.ok(runPinCheck(true).includes(note), 'expected unwired IO2 note when LED wire removed');
  assert.ok(!runPinCheck(false).includes(note), 'unexpected unwired IO2 note when wired to LED');
  console.log('PASS (o): unwired driven pin note present/absent');
}

const totalS = ((performance.now() - tSuite0) / 1000).toFixed(2);
console.log(`ALL ESP32 EMULATION TESTS PASSED in ${totalS}s`);
