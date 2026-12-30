// Translate a perfboard-studio (Board, Layout) into a Perfwright document using ONLY real wired connectivity.
import { check } from '../core/access.ts';
import { bodyRect, parseHoleId } from '../core/board.ts';
import { padsOwner } from '../core/extras.ts';
import type { Board, Layout, Part } from '../core/types.ts';
import { boardOf, codeName } from '../third_party/perfwright/core/boards.mjs';
import { type PwCatalog, type PwDoc, type PwPartDef, refPrefix } from '../third_party/perfwright/core/doc.mjs';
import { isGround, isResistor, isSupply, parseValue, railVolts } from '../third_party/perfwright/core/names.mjs';
import { espBoardInfoOf, isValidEspGpio } from './espFirmware.ts';

export type SimPartStatus = 'simulated' | 'passive' | 'unknown';

export interface SimPartReport {
  partId: string;
  label: string;
  ref: string | null;
  status: SimPartStatus;
  matchedId: string | null;
  exact?: boolean;
  pinMap: Record<string, number>;
  unmatchedPins: string[];
  value?: string;
}

export interface NeedsValueItem {
  partId: string;
  label: string;
  kind: 'resistor' | 'capacitor' | 'inductor' | 'potentiometer' | 'led';
  ask: string;
}

export interface PowerOption {
  id: string;
  kind: 'usb' | 'battery' | 'header';
  partId: string;
  label: string;
  volts?: number;
  default?: boolean;
}

export interface ToSimDocOptions {
  /** Selected power option id (e.g. "usb:u1", "battery:bt1", "header:j1"). */
  power?: string;
  /** Voltage when powering through a header option (default 5 V). */
  supplyVolts?: number;
  /** Explicit user-supplied values by partId (e.g. { led1: "red", r1: "330" }). */
  values?: Record<string, string>;
}

export interface ToSimDocResult {
  doc: PwDoc;
  parts: Record<string, SimPartReport>;
  refToPartId: Record<string, string>;
  partIdToRef: Record<string, string>;
  /** Real wired group net name -> our pinRefs ("partId.pinName") in that group. */
  netPins: Record<string, string[]>;
  needsValue: NeedsValueItem[];
  powerOptions: PowerOption[];
  selectedPower: string | null;
  cat: PwCatalog;
  padNotes: string[];
}

// Perfwright IDs that are passive/non-simulated in simNetlist despite not being cat === 'connector'
const NON_ACTIVE_PW_IDS = new Set([
  'crystal-hc49',
  'crystal-hc49us',
  'crystal-hc49u',
  'crystal-32k',
  'resonator-3p',
  'osc-can-14',
  'osc-can-8',
]);

const BATTERY_VOLTS: Record<string, number> = {
  'battery-9v': 9,
  'battery-9v-clip': 9,
  'battery-aa-2': 3,
  'battery-aa-holder': 3,
  'battery-18650': 3.7,
  'coin-holder-keystone-1067': 3,
};

const simCache = new WeakMap<PwCatalog, Map<string, SimPartStatus>>();
// sim.mjs's isSimulated decides "simulated". The modules that run the simulator hand it in, so matching a part (the
// hook-up plan) does not load the simulator; a status read before that fails loudly.
let simTest = (_cat: PwCatalog, _id: string): boolean => { throw new Error('part status read before the simulator was loaded (sim/inspect.ts, bench.ts or runtime.ts sets it)'); };
export const useSimTest = (f: typeof simTest) => { simTest = f; };
type Match = { matchedId: string | null; status: SimPartStatus; exact?: boolean };
const fromCat = (cat: PwCatalog, id: string, exact?: boolean): Match => ({ matchedId: id, get status() { return pwCatalogStatus(cat, id); }, ...(exact === undefined ? {} : { exact }) });

function pwCatalogStatus(cat: PwCatalog, id: string): SimPartStatus {
  let cache = simCache.get(cat);
  if (!cache) {
    cache = new Map();
    simCache.set(cat, cache);
  }
  const hit = cache.get(id);
  if (hit) return hit;
  const def = cat.get(id);
  if (!def) return 'unknown';
  let status: SimPartStatus;
  if (def.cat === 'connector' || NON_ACTIVE_PW_IDS.has(id)) {
    status = 'passive';
  } else if (boardOf(id) || simTest(cat, id)) {
    status = 'simulated';
  } else {
    status = 'unknown';
  }
  cache.set(id, status);
  return status;
}

function getPinNames(part: Part): string[] {
  return part.kind === 'onboard' ? part.pins.map(([, , name]) => name) : part.pins.slice();
}

function normPin(s: string): string {
  return s.trim().toUpperCase().replace(/\s+/g, ' ');
}

function stripDupSuffix(n: string): string {
  // "GND 2" -> "GND", "3.3V 2" -> "3.3V", "RESET 2" -> "RESET", "V+ 2" -> "V+"
  return n.replace(/\s+\d+$/, '');
}

// Explicit shelf source-id -> Perfwright id map for exact canonical parts
const SOURCE_EXACT: Record<string, string> = {
  'fz-arduino-nano3-fix': 'arduino-nano',
  'kc-r-axial-din0207-l6-3m': 'res-quarter',
  'kc-r-axial-din0207-l-2': 'res-quarter',
  'kc-r-axial-din0204-l-2': 'res-eighth',
  'kc-r-axial-din0204-l3-6m': 'res-eighth',
  'kc-r-axial-din0309-l9-0m': 'res-half',
  'kc-r-axial-din0411-l9-9m': 'res-1w',
  'kc-r-axial-din0414-l11-9': 'res-2w',
  'kc-r-array-sip9': 'res-array-sip9',
  'kc-r-array-sip6': 'res-array-sip6',
  'kc-led-d5-0mm': 'led-5mm',
  'kc-led-d3-0mm': 'led-3mm',
  'kc-led-d10-0mm': 'led-5mm',
  'kc-led-d5-0mm-irblack': 'led-ir-5mm',
  'kc-led-d3-0mm-irblack': 'led-ir-5mm',
  'kc-d-do-41-sod81-p10-16m': '1n4007',
  'kc-d-do-41-sod81-p2-54mm': '1n4007',
  'kc-d-do-35-sod27-p7-62mm': '1n4148',
  'kc-d-do-35-sod27-p2-54mm': '1n4148',
  'kc-sw-push-6mm': 'tact-6x6',
  'kc-cp-radial-d5-0mm-p2-5': 'cap-elec-6v3',
  'kc-cp-radial-d6-3mm-p2-5': 'cap-elec-6v3',
  'kc-cp-radial-d10-0mm-p5': 'cap-elec-10',
  'kc-c-disc-d5-0mm-w2-5mm': 'cap-disc',
  'kc-c-disc-d6-0mm-w2-5mm': 'cap-disc',
  'kc-c-disc-d7-5mm-w2-5mm': 'cap-disc',
  'kc-c-disc-d10-0mm-w2-5mm': 'cap-disc',
  'kc-c-rect-l7-2mm-w2-5mm': 'cap-film-5',
  'kc-bourns-3296w-vertical': 'bourns-3296w',
  'fz-hc-sr04-bf8299a-002': 'hc-sr04',
  'kc-ca56-12cgkwa': 'ca56-12',
  'kc-cc56-12gwa': 'cc56-12',
  'kc-crystal-hc49-u-vertic': 'crystal-hc49u',
  'kc-crystal-hc49-u-horizo': 'crystal-hc49u',
  'kc-crystal-hc49-4h-verti': 'crystal-hc49us',
  'kc-crystal-c26-lf-d2-1mm': 'crystal-32k',
  'kc-crystal-at310-d3-0mm': 'crystal-32k',
  'kc-crystal-c38-lf-d3-0mm': 'crystal-32k',
  'kc-keystone-2462-2xaa': 'battery-aa-holder',
  'kc-keystone-103-1x20mm': 'coin-holder-keystone-1067',
  'kc-keystone-104-1x23mm': 'coin-holder-keystone-1067',
  'kc-keystone-105-1x2430': 'coin-holder-keystone-1067',
  'kc-keystone-106-1x20mm': 'coin-holder-keystone-1067',
  'kc-keystone-107-1x23mm': 'coin-holder-keystone-1067',
  'kc-eagle-12bh611-gr': 'battery-aa-holder',
  // on-lead parts sized from datasheets (tools/shelf-extra.json): a speaker is a speaker, a LiPo cell is a 3.7 V Li-ion cell
  'ds-speaker-8r-20mm': 'speaker-8r',
  'ds-speaker-8r-28mm': 'speaker-8r',
  'ds-speaker-8r-oval-30x20': 'speaker-8r',
  'ds-lipo-402030': 'battery-18650',
  'ds-lipo-502030': 'battery-18650',
  'ds-lipo-503450': 'battery-18650',
  'ds-lipo-103450': 'battery-18650',
};
const SOURCE_EXACT_COUNT = new Map<string, number>();
for (const v of Object.values(SOURCE_EXACT)) SOURCE_EXACT_COUNT.set(v, (SOURCE_EXACT_COUNT.get(v) ?? 0) + 1);

// Ordered specific chip/module/board/sensor/display patterns -> Perfwright catalog id
const NAME_RULES: Array<[RegExp, string | ((pins: string[], text: string) => string | null)]> = [
  // MCU boards
  [/\barduino\s+nano\b/i, 'arduino-nano'],
  [/\barduino\s+uno\b/i, 'arduino-uno'],
  [/\bpro\s*mini\b/i, 'pro-mini'],
  [/\bboarduino\b/i, 'arduino-nano'],
  [/\bfeather\s+328p\b/i, 'arduino-nano'],
  [/\braspberry\s+pi\s+pico\s*2\s*w\b|\bpico\s*2\s*w\b/i, 'rpi-pico-2-w'],
  [/\braspberry\s+pi\s+pico\s*2\b|\bpico\s*2\b/i, 'rpi-pico-2'],
  [/\braspberry\s+pi\s+pico\s*w\b|\bpico\s*w\b/i, 'rpi-pico-w'],
  [/\braspberry\s+pi\s+pico\b|\brpi[- ]pico\b/i, 'rpi-pico'],
  [/\bxiao\s+esp32[- ]?s3\b/i, 'seeed-xiao-esp32s3'],
  [/\bxiao\s+esp32[- ]?c3\b/i, 'seeed-xiao-esp32c3'],
  [/\bxiao\s+esp32[- ]?c6\b/i, 'seeed-xiao-esp32c6'],
  [/\bxiao\s+rp2040\b/i, 'seeed-xiao-rp2040'],
  [/\besp32[- ]?s3\b/i, 'esp32-s3-devkitc-1'],
  [/\besp32[- ]?s2\b/i, 'esp32-s2-devkitm-1'],
  [/\besp32[- ]?c6\b/i, 'esp32-c6-devkitc-1'],
  [/\besp32[- ]?c3\b/i, 'esp32-c3-devkitm-1'],
  [/\besp32[- ]?c2\b/i, 'esp32-c2-devkitm-1'],
  [/\besp32[- ]?h2\b/i, 'esp32-h2-devkitm-1'],
  [/\besp32[- ]?cam\b/i, 'esp32-cam'],
  [/\besp32\s*devkit\s*v1\b/i, 'esp32-devkit-v1'],
  [/\besp32\b/i, 'esp32-devkitc'],
  [/\bnodemcu\b/i, 'nodemcu-devkit-1.0'],
  [/\bwemos\s+d1\s+mini\b|\bd1\s+mini\b/i, 'wemos-d1-mini'],
  [/\bhuzzah\b.*\besp8266\b|\besp8266\b/i, 'nodemcu-devkit-1.0'],
  [/\batmega328p?\b/i, 'atmega328p'],
  [/\battiny85\b/i, 'attiny85'],

  // Displays
  [/\bssd1306\b/i, (pins) => {
    const u = pins.map(normPin);
    const gi = u.findIndex(p => p === 'GND' || p === 'G');
    const vi = u.findIndex(p => p === 'VCC' || p === 'VIN' || p === 'VDD' || p === '3V3' || p === '3.3V');
    if (vi >= 0 && gi >= 0 && vi < gi) return 'ssd1306-i2c-vcc-gnd';
    return 'ssd1306-i2c-gnd-vcc';
  }],
  [/\bsh1106\b/i, 'sh1106-oled'],
  [/\bst7789\b/i, (pins) => {
    const u = new Set(pins.map(normPin));
    return u.has('TFTCS') || u.has('SDCS') ? 'adafruit-tft-1-14' : 'st7789-13';
  }],
  [/\bst7735\b/i, 'st7735-tft-18'],
  [/\bili9341\b/i, 'adafruit-ili9341-tft'],
  [/\bmax7219\b/i, 'max7219-matrix'],
  [/\btm1637\b/i, 'tm1637-display'],
  [/\blcd\s*1602\b.*i2c|\bi2c\b.*\blcd\s*1602\b/i, 'lcd-1602-i2c'],
  [/\blcd\s*1602\b|\b16x2\b.*lcd/i, 'lcd-1602'],
  [/\blcd\s*2004\b|\b20x4\b.*lcd/i, 'lcd-2004'],

  // Sensors
  [/\bbme280\b/i, 'bme280'],
  [/\bbmp280\b/i, 'bmp280'],
  [/\bbmp180\b/i, 'bmp180'],
  [/\bbmp388\b|\bbmp390\b/i, 'bmp280'],
  [/\bsht3[015]\b/i, 'sht31'],
  [/\baht20\b/i, 'aht20'],
  [/\bsgp30\b/i, 'sgp30'],
  [/\bccs811\b/i, 'ccs811'],
  [/\bhtu21d\b/i, 'htu21d'],
  [/\bmpu[- ]?6050\b/i, 'mpu6050'],
  [/\badxl345\b/i, 'adxl345'],
  [/\bbno055\b/i, 'adafruit-bno055'],
  [/\bas5600\b/i, 'adafruit-as5600'],
  [/\bhmc5883l\b/i, 'hmc5883l'],
  [/\bqmc5883p\b/i, 'adafruit-qmc5883p'],
  [/\bqmc5883l\b/i, 'qmc5883l'],
  [/\btcs34725\b/i, 'tcs34725'],
  [/\bbh1750\b/i, 'bh1750'],
  [/\btsl2561\b/i, 'tsl2561'],
  [/\bvl53l0x\b/i, 'vl53l0x'],
  [/\bmpr121\b/i, 'adafruit-mpr121'],
  [/\bscd4[x01]\b/i, 'adafruit-scd4x'],
  [/\bmax31855\b/i, 'adafruit-max31855'],
  [/\bmax4466\b/i, 'adafruit-max4466'],
  [/\bmax9814\b/i, 'adafruit-max9814'],
  [/\btemt6000\b/i, 'sparkfun-temt6000'],
  [/\bthumb\s+joystick\b/i, 'sparkfun-thumb-joystick'],
  [/\bina219\b/i, 'ina219'],
  [/\bina260\b/i, 'ina260'],
  [/\bads1115\b/i, 'ads1115'],
  [/\bads1015\b/i, 'ads1015'],
  [/\bpcf8591\b/i, 'pcf8591'],
  [/\bmcp4725\b/i, 'mcp4725'],
  [/\bmcp23017\b/i, 'mcp23017'],
  [/\bmcp23008\b/i, 'mcp23008'],
  [/\bpcf8574\b/i, 'pcf8574'],
  [/\bds3231\b/i, 'ds3231'],
  [/\bds1307\b/i, 'ds1307'],
  [/\bpcf8523\b/i, 'pcf8523'],
  [/\bds18b20\b/i, 'ds18b20'],
  [/\bdht22\b|\bam2302\b/i, 'dht22'],
  [/\bdht11\b/i, 'dht11'],
  [/\bhc[- ]?sr04\b/i, 'hc-sr04'],
  [/\bjsn[- ]?sr04t\b/i, 'jsn-sr04t'],
  [/\bhc[- ]?sr501\b/i, 'hc-sr501'],
  [/\blm35\b/i, 'lm35'],
  [/\btmp36\b/i, 'tmp36'],
  [/\bmax6675\b/i, 'max6675'],
  [/\bhx711\b/i, 'hx711'],
  [/\bat24c256\b|\b24lc256\b/i, 'at24c256'],
  [/\b24lc32\b|\bat24c32\b/i, 'at24c32'],

  // Encoders / switches / modules / drivers / power
  [/\bky[- ]?040\b/i, 'ky-040-encoder'],
  [/\bec11\b/i, 'ec11-encoder'],
  [/\btp4056\b/i, 'tp4056-module'],
  [/\blm2596\b/i, 'lm2596-mod'],
  [/\bmt3608\b/i, 'mt3608-mod'],
  [/\bmp1584\b/i, 'mp1584-mod'],
  [/\ba4988\b/i, 'a4988'],
  [/\bdrv8833\b/i, 'drv8833'],
  [/\btb6612\b/i, 'tb6612fng'],
  [/\bl298n\b/i, 'l298n-module'],
  [/\bl293d\b/i, 'l293d'],
  [/\buln2003\b/i, 'uln2003'],
  [/\bsg90\b|\bservo\b/i, 'servo-sg90'],
  [/\b28byj\b/i, 'stepper-28byj'],
  [/\bi2c[- ]?safe.*level\s*(converter|shifter)|\blevel\s*(converter|shifter)\b/i, 'bss138-shifter'],
  [/\bws2812b?\b|\bneopixel\b/i, 'ws2812b-strip'],
  [/\brelay\s*module\b|\b1[- ]?ch.*relay/i, 'relay-module-1ch'],
  [/\bsrd[- ]?05vdc\b/i, 'srd-05vdc-sl-c'],
  [/\bsrd[- ]?12vdc\b/i, 'srd-12vdc-sl-c'],

  // Regulators, timers, logic, analog, transistors, diodes
  [/\b(lm)?7805\b/i, '7805'],
  [/\b(lm)?7812\b/i, '7812'],
  [/\b(lm)?7809\b/i, '7809'],
  [/\blm317\b/i, 'lm317t'],
  [/\bams1117[- ]?3\.?3\b|\bld1117v33\b/i, 'ld1117v33'],
  [/\bne555\b|\blm555\b|\btlc555\b/i, 'ne555'],
  [/\b74hc595\b/i, '74hc595'],
  [/\b74hc165\b/i, '74hc165'],
  [/\bcd4017\b|\b74hc4017\b/i, 'cd4017'],
  [/\blm358\b/i, 'lm358'],
  [/\blm324\b/i, 'lm324'],
  [/\blm386\b/i, 'lm386'],
  [/\btl072\b/i, 'tl072'],
  [/\bmcp6002\b/i, 'mcp6002'],
  [/\b2n3904\b/i, '2n3904'],
  [/\b2n3906\b/i, '2n3906'],
  [/\b2n2222\b|\bpn2222/i, 'pn2222a'],
  [/\bbc547\b/i, 'bc547'],
  [/\bbc557\b/i, 'bc557'],
  [/\bbc337\b/i, 'bc337'],
  [/\b2n7000\b/i, '2n7000'],
  [/\birlz44n\b/i, 'irlz44n'],
  [/\birf540\b/i, 'irf540'],
  [/\birfz44n\b/i, 'irfz44n'],
  [/\b1n4148\b/i, '1n4148'],
  [/\b1n4007\b/i, '1n4007'],
  [/\b1n4001\b/i, '1n4001'],
  [/\b1n5819\b/i, '1n5819'],
];

/** Try to match a part (from board.parts or shelf) to a Perfwright catalog id and status. */
export function matchPerfwrightPart(
  part: { label: string; source?: string; pins: string[]; kind?: string },
  cat: PwCatalog,
): Match {
  const src = (part.source ?? '').trim();
  const label = (part.label ?? '').trim();
  const pins = part.pins;
  const text = `${src} ${label}`;

  // 1. Direct pw-<id> source (from merged Perfwright shelf entries)
  if (src.startsWith('pw-')) {
    const id = src.slice(3);
    if (cat.get(id)) return fromCat(cat, id, true);
  }

  // 2. Exact shelf source ID table
  if (src && SOURCE_EXACT[src] && cat.get(SOURCE_EXACT[src])) {
    const id = SOURCE_EXACT[src];
    return fromCat(cat, id, SOURCE_EXACT_COUNT.get(id) === 1);
  }

  // 3. Exact Perfwright catalog ID match against source or slugified label
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (cat.get(slug)) {
    return fromCat(cat, slug, true);
  }

  // 4. Specific chip / board / sensor / display / module rules
  for (const [re, target] of NAME_RULES) {
    if (!re.test(text)) continue;
    const id = typeof target === 'function' ? target(pins, text) : target;
    if (id && cat.get(id)) {
      return fromCat(cat, id);
    }
  }

  // 5. Generic family rules by source prefix, label, and pin names
  // 5a. DIP switches (kc-sw-dip-spstxNN-slide or "DIP switch N-way")
  const dipM = /dip\s*switch\s*(\d+)[- ]?way|spstx0?(\d+)/i.exec(text);
  if (dipM) {
    const ways = Number(dipM[1] || dipM[2]);
    const id = `dipsw-${ways}`;
    if (cat.get(id)) return fromCat(cat, id);
  }

  // 5b. Pin headers / pin sockets / screw terminals / IC sockets / JST / DC jack / audio jack -> passive
  const hdr1M = /pin\s+(header|socket)\s+1\s*x\s*(\d+)|kc-1x0?(\d+)-/i.exec(text);
  if (hdr1M) {
    const isFemale = hdr1M[1]?.toLowerCase() === 'socket';
    const n = Number(hdr1M[2] || hdr1M[3]);
    const id = `${isFemale ? 'fhdr' : 'hdr'}-1x${n}`;
    if (cat.get(id)) return { matchedId: id, status: 'passive' };
    if (cat.get(`hdr-1x${n}`)) return { matchedId: `hdr-1x${n}`, status: 'passive' };
    return { matchedId: null, status: 'passive' };
  }
  const hdr2M = /pin\s+(header|socket)\s+2\s*x\s*(\d+)|kc-2x0?(\d+)-/i.exec(text);
  if (hdr2M) {
    const n = Number(hdr2M[2] || hdr2M[3]);
    const id = `hdr-2x${n}`;
    if (cat.get(id)) return { matchedId: id, status: 'passive' };
    return { matchedId: null, status: 'passive' };
  }
  const termM = /screw\s+terminal\s+(\d+)\s+pins?/i.exec(text);
  if (termM) {
    const n = Number(termM[1]);
    const id = `terminal-${n}-508`;
    if (cat.get(id)) return { matchedId: id, status: 'passive' };
    return { matchedId: null, status: 'passive' };
  }
  const sktM = /chip\s+socket\s+(\d+)\s+pins?|kc-dip-(\d+)-.*socket/i.exec(text);
  if (sktM) {
    const n = Number(sktM[1] || sktM[2]);
    const id = `skt-dip${n}`;
    if (cat.get(id)) return { matchedId: id, status: 'passive' };
    return { matchedId: null, status: 'passive' };
  }
  if (/dc\s*(barrel)?\s*jack/i.test(text) && cat.get('dc-jack-55x21')) {
    return { matchedId: 'dc-jack-55x21', status: 'passive' };
  }
  if (/\b(jack|connector|header|socket|terminal|jst|molex|dupont|usb[- ]?c\s+breakout|swd\s+breakout|stemma)\b/i.test(label) && !/relay|sensor|driver|amp|motor|display|board|feather|xiao/i.test(label)) {
    return { matchedId: null, status: 'passive' };
  }

  // 5c. Resistors (shelf or custom like "470R left", "10k pullup", "Resistor 330")
  if (pins.length === 2 && (/\bresistor\b|^kc-r-axial/i.test(text) || /^\s*\d+(?:\.\d+)?\s*(?:r|ohm|k\d?|m\d?)\b/i.test(label))) {
    if (/\b1\/8\s*w\b/i.test(label)) return { matchedId: 'res-eighth', status: 'simulated' };
    if (/\b1\/2\s*w\b/i.test(label)) return { matchedId: 'res-half', status: 'simulated' };
    if (/\b1\s*w\b/i.test(label)) return { matchedId: 'res-1w', status: 'simulated' };
    if (/\b2\s*w\b/i.test(label)) return { matchedId: 'res-2w', status: 'simulated' };
    return { matchedId: 'res-quarter', status: 'simulated' };
  }

  // 5d. Capacitors (shelf or custom like "220uF left", "100nF")
  if (pins.length === 2 && (/\bcapacitor\b|^kc-c[p]?-|^\s*\d+(?:\.\d+)?\s*[pnuµ]f?\b/i.test(text))) {
    const up = new Set(pins.map(normPin));
    if (/\belectrolytic\b|^kc-cp-/i.test(text) || (up.has('+') && up.has('-'))) {
      return { matchedId: /\b10\s*mm\b/i.test(label) ? 'cap-elec-10' : 'cap-elec-6v3', status: 'simulated' };
    }
    if (/\bfilm\b|^kc-c-rect/i.test(text)) return { matchedId: 'cap-film-5', status: 'simulated' };
    return { matchedId: 'cap-disc', status: 'simulated' };
  }

  // 5e. LEDs
  if (pins.length === 2 && /\bled\b|^kc-led-/i.test(text)) {
    const up = new Set(pins.map(normPin));
    if (up.has('A') || up.has('K') || up.has('+') || up.has('-') || up.has('ANODE') || up.has('CATHODE')) {
      if (/\bir\b|infrared/i.test(text)) return { matchedId: 'led-ir-5mm', status: 'simulated' };
      return { matchedId: /\b3\s*mm\b/i.test(label) ? 'led-3mm' : 'led-5mm', status: 'simulated' };
    }
  }

  // 5f. Diodes
  if (pins.length === 2 && /\bdiode\b|^kc-d-/i.test(text)) {
    const up = new Set(pins.map(normPin));
    if (up.has('A') || up.has('K') || up.has('+') || up.has('-')) {
      return { matchedId: /do-35/i.test(text) ? '1n4148' : '1n4007', status: 'simulated' };
    }
  }

  // 5g. Buttons & switches
  if (/\b(push\s*button|tactile|tact\s*switch|button)\b|^kc-sw-push/i.test(text) && (pins.length === 2 || pins.length === 4)) {
    return { matchedId: 'tact-6x6', status: 'simulated' };
  }
  if (/\b((?:slide|power|main|on\/off)\s*switch|spdt)\b/i.test(text) && (pins.length === 2 || pins.length === 3)) {
    return { matchedId: 'slide-spdt', status: 'simulated' };
  }
  if (/\b(toggle|rocker)\s*switch\b/i.test(text) && (pins.length === 2 || pins.length === 3)) {
    return { matchedId: 'toggle-spdt', status: 'simulated' };
  }

  // 5h. Potentiometers / trimmers
  if (pins.length === 3 && (/\b(potentiometer|trimmer\s*pot|bourns)\b|^kc-bourns-/i.test(text))) {
    return { matchedId: /3296/i.test(text) ? 'bourns-3296w' : 'pot-trimmer-3296', status: 'simulated' };
  }

  // 5i. Buzzers
  if (pins.length === 2 && /\bbuzzer\b|^kc-.*buzzer|^kc-1[25]x/i.test(text)) {
    return { matchedId: /\bpassive|piezo\b/i.test(text) ? 'buzzer-passive' : 'buzzer-active', status: 'simulated' };
  }

  // 5j. Fuse holders
  if (/\bfuse\s*holder\b|^kc-fuseholder/i.test(text)) {
    return { matchedId: 'fuse-5x20', status: 'simulated' };
  }

  // 5k. Crystals
  if (/\bcrystal\b|^kc-crystal/i.test(text)) {
    return { matchedId: 'crystal-hc49', status: 'passive' };
  }

  // 5l. Battery holders / coin cell breakouts
  if (/\b(coin\s*cell|cr2032|1x20mm|1x23mm|1x2430)\b/i.test(text)) {
    return { matchedId: 'coin-holder-keystone-1067', status: 'simulated' };
  }
  if (/\bbattery\s*holder\b/i.test(text) && pins.includes('+') && pins.includes('-')) {
    return { matchedId: /\b9v\b/i.test(text) ? 'battery-9v' : /\b18650\b/i.test(text) ? 'battery-18650' : 'battery-aa-holder', status: 'simulated' };
  }

  return { matchedId: null, status: 'unknown' };
}

/** Generate ordered candidate Perfwright pin names for one of our pin names (BY NAME ONLY, never position). */
function pinNameCandidates(rawPin: string, def: PwPartDef): string[] {
  const n = normPin(rawPin);
  const base = stripDupSuffix(n);
  const out: string[] = [];
  const add = (x: string) => {
    const u = x.toUpperCase();
    if (u && !out.includes(u)) out.push(u);
  };

  add(n);
  add(base);
  // Slash-separated pin labels like "D1/TX", "D0/RX", "D4/SDA"
  for (const seg of base.split('/')) {
    if (seg.trim()) add(seg.trim());
  }

  // Tactile switch (Perfwright uses A1, A2, B1, B2)
  if (/^tact-/.test(def.id)) {
    if (base === '1' || base === 'LEG0' || base === 'PIN 0' || base === 'PIN 1' || base === 'A') add('A1');
    if (base === '1B' || base === '1_2' || base === 'A2') add('A2');
    if (base === '2' || base === 'LEG1' || base === 'PIN 2' || base === 'B') add('B1');
    if (base === '2B' || base === '2_2' || base === 'B2') add('B2');
  }

  // 2-pin or 3-pin slide/toggle switch (Perfwright uses 1, COM, 3 or A, COM, B)
  if (/^(slide-spdt|toggle-spdt|ss-12d00)$/.test(def.id)) {
    if (base === '1' || base === 'A' || base === 'L1' || base === 'LEG0') { add('1'); add('A'); }
    if (base === '2' || base === 'COM' || base === 'C' || base === 'COMMON' || base === 'LEG1') add('COM');
    if (base === '3' || base === 'B' || base === 'L2') { add('3'); add('B'); }
  }

  // Symmetric 2-pin passives (resistors, non-polarized caps, inductors, fuses, crystals)
  if (
    isResistor(def.id) ||
    /^cap-(disc|mlcc|film)|^ind-|^ferrite|^fuse-|^crystal-/.test(def.id)
  ) {
    if (base === '1' || base === 'PIN 0' || base === 'PIN 1' || base === 'P1' || base === 'A' || base === 'L1' || base === 'LEG0') { add('1'); add('A'); }
    if (base === '2' || base === 'PIN 1' || base === 'PIN 2' || base === 'P2' || base === 'B' || base === 'L2' || base === 'LEG1') { add('2'); add('B'); }
  }
  // Bussed SIP resistor network: pin 1 = COM, pins 2..N = R1..R(N-1)
  if (/^res-array-sip/.test(def.id)) {
    const nm = /^(\d+)$/.exec(base);
    if (nm) {
      const k = Number(nm[1]);
      add(k === 1 ? 'COM' : `R${k - 1}`);
    }
  }

  // Polarized 2-pin parts (LED, diode, electrolytic cap, battery, buzzer)
  if (def.cat === 'led' || def.cat === 'diode') {
    if (base === 'A' || base === '+' || base === 'ANODE' || base === 'POS') add('A');
    if (base === 'K' || base === 'C' || base === '-' || base === 'CATHODE' || base === 'NEG') add('K');
  }
  if (/^cap-(elec|tant)|^supercap|^battery-|^coin-holder|^buzzer-/.test(def.id)) {
    if (base === '+' || base === 'POS' || base === 'ANODE' || base === 'A' || base === 'V+' || base === 'VCC') add('+');
    if (base === '-' || base === 'NEG' || base === 'CATHODE' || base === 'K' || base === 'GND') add('-');
  }

  // Potentiometer (Perfwright pins: 1, 2, 3 or CCW, W, CW)
  if (/^(pot-|bourns-|rv09)/.test(def.id)) {
    if (base === '1' || base === 'CCW' || base === 'A') { add('1'); add('CCW'); add('A'); }
    if (base === '2' || base === 'W' || base === 'WIPER') { add('2'); add('W'); add('WIPER'); }
    if (base === '3' || base === 'CW' || base === 'B') { add('3'); add('CW'); add('B'); }
  }

  // Transistors / MOSFETs / Regulators
  if (def.cat === 'transistor') {
    if (base === 'BASE') add('B');
    if (base === 'COLLECTOR') add('C');
    if (base === 'EMITTER') add('E');
  }
  if (def.cat === 'mosfet') {
    if (base === 'GATE') add('G');
    if (base === 'DRAIN') add('D');
    if (base === 'SOURCE') add('S');
  }
  if (def.cat === 'regulator') {
    if (base === 'VIN' || base === 'VI' || base === 'INPUT') add('IN');
    if (base === 'VOUT' || base === 'VO' || base === 'OUTPUT') add('OUT');
  }

  // Generic numbered headers / terminals / sockets / DIP switches ("P1" / "PIN 1" -> "1")
  if (def.cat === 'connector' || /^dipsw-/.test(def.id)) {
    const pm = /^(?:P|PIN\s*)(\d+)$/.exec(base);
    if (pm) add(pm[1]);
  }

  // Power / Ground / Reset / Bus / Display / MCU GPIO aliases
  if (base === 'G' || base === 'VSS' || base === '0V' || base === 'AGND' || base === 'DGND') add('GND');
  if (base === 'V+' || base === '+5V' || base === '5.0V' || base === 'VDD' || base === 'VIN') {
    if (base === 'V+') { add('VCC'); add('VDD'); add('+'); add('5V'); }
    if (base === '+5V' || base === '5.0V') { add('5V'); add('VCC'); add('+5V'); }
    if (base === 'VDD') add('VCC');
    if (base === 'VIN') { add('VIN'); add('VCC'); add('5V'); }
  }
  if (base === 'VCC') { add('VDD'); add('VIN'); add('V+'); add('+'); add('5V'); }
  if (base === '3.3V' || base === '+3V3' || base === '+3.3V' || base === '3VO' || base === '3V') add('3V3');
  if (base === '3V3') { add('3.3V'); add('3V'); add('VCC'); }
  if (base === 'RESET' || base === '!RESET' || base === 'NRESET' || base === 'RES' || base === 'EN') {
    add('RST'); add('RES'); add('RESET'); add('EN');
  }
  if (base === 'RST') { add('RES'); add('RESET'); }

  // Display aliases (e.g. Newxie ST7789: BL, DC, CS, DA, CL, G, V+)
  if (def.cat === 'display') {
    if (base === 'BL' || base === 'LITE' || base === 'LIT' || base === 'LED' || base === 'LIGHT') { add('BLK'); add('LED'); add('LIT'); }
    if (base === 'DA' || base === 'MOSI' || base === 'DIN' || base === 'SDI') { add('SDA'); add('MOSI'); add('DIN'); }
    if (base === 'CL' || base === 'CLK' || base === 'SCLK' || base === 'SCK') { add('SCL'); add('SCK'); add('CLK'); }
    if (base === 'D/C' || base === 'A0' || base === 'RS') { add('DC'); add('D/C'); add('A0'); }
  }

  // MCU GPIO aliases by board family
  const bSpec = boardOf(def.id);
  if (bSpec?.esp) {
    // ESP32: IO9 <-> GPIO9 <-> GP9 <-> D9 <-> 9
    const m = /^(?:GPIO|IO|GP|D)?(\d+)$/.exec(base);
    if (m) {
      add('GP' + m[1]);
      add('IO' + m[1]);
      add('D' + m[1]);
    }
    if (base === 'TX' || base === 'TXD' || base === 'TX0') { add('TX'); add('TX0'); }
    if (base === 'RX' || base === 'RXD' || base === 'RX0') { add('RX'); add('RX0'); }
  } else if (def.id.startsWith('rpi-')) {
    const m = /^(?:GPIO|IO|GP)?(\d+)$/.exec(base);
    if (m) add('GP' + m[1]);
    if (base === 'RUN' || base === 'RESET') add('RUN');
  } else if (def.id === 'arduino-nano' || def.id === 'arduino-uno' || def.id === 'pro-mini') {
    const m = /^(\d+)$/.exec(base);
    if (m) add('D' + m[1]);
    if (base === 'TX' || base === 'TX1' || base === 'TXO') { add('D1'); add('TXO'); }
    if (base === 'RX' || base === 'RX0' || base === 'RXI') { add('D0'); add('RXI'); }
  }

  return out;
}

/** Match every pin of our part to Perfwright pin numbers BY NAME ONLY. */
export function matchPinsByName(ourPins: string[], def: PwPartDef): {
  pinMap: Record<string, number>;
  unmatchedPins: string[];
} {
  const pinMap: Record<string, number> = {};
  const unmatchedPins: string[] = [];
  const usedPwPins = new Set<number>();

  // Index Perfwright pins by normalized name (preserving multiplicity, e.g. two GND pins)
  const pwByNorm = new Map<string, number[]>();
  for (const p of def.pins) {
    const k = normPin(p.name), cn = normPin(codeName(def.id, p.name));
    for (const key of cn !== k ? [k, cn] : [k]) { const l = pwByNorm.get(key) ?? []; if (!l.includes(p.n)) l.push(p.n); pwByNorm.set(key, l); }
    // Also index slash parts on Perfwright side (e.g. "PC6/RESET", "D4/SDA")
    if (k.includes('/')) {
      for (const seg of k.split('/')) {
        const s = seg.trim();
        if (!s) continue;
        if (!pwByNorm.has(s)) pwByNorm.set(s, []);
        if (!pwByNorm.get(s)!.includes(p.n)) pwByNorm.get(s)!.push(p.n);
      }
    }
  }

  // Special case: symmetric 2-pin passive where our pins are literally ["Pin 0", "Pin 1"]
  const normSet = new Set(ourPins.map(normPin));
  const isZeroBasedPair = ourPins.length === 2 && normSet.has('PIN 0') && normSet.has('PIN 1');
  // 2-pin slide/toggle/rocker switches map onto COM + 3/B of Perfwright's SPDT model (sim.mjs closes COM-3 at state 1,
  // open at state 0, whereas 1-COM is closed at state 0 and would behave backwards).
  const isTwoPinSpdt = ourPins.length === 2 && /^(slide-spdt|toggle-spdt|ss-12d00)$/.test(def.id);

  for (const raw of ourPins) {
    let matched: number | undefined;
    if (isTwoPinSpdt) {
      const base = stripDupSuffix(normPin(raw));
      const cands: string[] = [];
      if (['1', 'A', 'L1', 'LEG0', 'PIN 0', 'COM', 'C', 'COMMON', 'IN', 'P1'].includes(base)) {
        cands.push('COM', '3', 'B');
      } else if (['2', 'B', 'L2', 'LEG1', 'PIN 1', 'PIN 2', 'NO', 'OUT', '3', 'P2'].includes(base)) {
        cands.push('3', 'B', 'COM');
      }
      for (const c of cands) {
        const list = pwByNorm.get(c);
        const unused = list?.find(n => !usedPwPins.has(n));
        if (unused !== undefined) {
          matched = unused;
          break;
        }
      }
    } else if (isZeroBasedPair && (isResistor(def.id) || /^cap-(disc|mlcc|film)|^ind-|^fuse-|^crystal-/.test(def.id))) {
      const target = normPin(raw) === 'PIN 0' ? '1' : '2';
      matched = pwByNorm.get(target)?.[0];
    } else {
      const cands = pinNameCandidates(raw, def);
      // First pass: prefer an unused Perfwright pin (so "GND" and "GND 2" map to distinct GND pins when available)
      for (const c of cands) {
        const list = pwByNorm.get(c);
        if (!list) continue;
        const unused = list.find(n => !usedPwPins.has(n));
        if (unused !== undefined) {
          matched = unused;
          break;
        }
      }
      // Second pass: if all pins with that name are already used (e.g. two GND pins on our breakout, one on PW), share it
      if (matched === undefined) {
        for (const c of cands) {
          const list = pwByNorm.get(c);
          if (list && list.length > 0) {
            matched = list[0];
            break;
          }
        }
      }
    }

    if (matched !== undefined) {
      pinMap[raw] = matched;
      usedPwPins.add(matched);
    } else {
      unmatchedPins.push(raw);
    }
  }

  return { pinMap, unmatchedPins };
}

/** Parse a component value out of part.value or (for older projects) out of part.label. Returns null if missing/ambiguous. */
export function extractPartValue(
  part: { label: string; value?: unknown },
  pwId: string,
  cat: PwCatalog,
): { value: string | null; needsKind: NeedsValueItem['kind'] | null; ask?: string } {
  const def = cat.get(pwId);
  if (!def) return { value: null, needsKind: null };

  const explicit = typeof part.value === 'string' && part.value.trim() ? part.value.trim() : null;
  const label = part.label || '';

  // Resistors
  if (isResistor(pwId) || /^res-array-/.test(pwId)) {
    if (explicit && parseValue(explicit, -1) > 0) return { value: explicit, needsKind: null };
    const parsed = parseResistorFromLabel(label);
    if (parsed) return { value: parsed, needsKind: null };
    return { value: null, needsKind: 'resistor', ask: 'Resistance (for example 330, 4k7, 10k)' };
  }

  // Potentiometers
  if (/^(pot-|bourns-|rv09)/.test(pwId)) {
    if (explicit && parseValue(explicit, -1) > 0) return { value: explicit, needsKind: null };
    const parsed = parseResistorFromLabel(label, true);
    if (parsed) return { value: parsed, needsKind: null };
    return { value: null, needsKind: 'potentiometer', ask: 'Potentiometer value (for example 10k, 100k)' };
  }

  // Capacitors
  if (/^(cap-|supercap)/.test(pwId)) {
    if (explicit && parseCapText(explicit)) return { value: parseCapText(explicit)!, needsKind: null };
    const parsed = parseCapFromLabel(label);
    if (parsed) return { value: parsed, needsKind: null };
    return { value: null, needsKind: 'capacitor', ask: 'Capacitance (for example 100 nF, 10 uF, 100 uF)' };
  }

  // Inductors
  if (/^(ind-|bourns-78f)/.test(pwId)) {
    if (explicit && parseIndText(explicit)) return { value: parseIndText(explicit)!, needsKind: null };
    const parsed = parseIndFromLabel(label);
    if (parsed) return { value: parsed, needsKind: null };
    return { value: null, needsKind: 'inductor', ask: 'Inductance (for example 100 uH, 10 mH)' };
  }

  // 2-pin visible LEDs: colour sets forward voltage
  if (def.cat === 'led' && def.pins.length === 2 && pwId !== 'led-ir-5mm' && pwId !== 'photodiode-5mm' && pwId !== 'phototransistor-5mm') {
    const colourRe = /\b(red|green|yellow|amber|blue|white|orange)\b/i;
    const m = (explicit && colourRe.exec(explicit)) || colourRe.exec(label);
    if (m) return { value: m[1].toLowerCase(), needsKind: null };
    return { value: null, needsKind: 'led', ask: 'LED colour (red, green, yellow, blue, white)' };
  }

  return { value: explicit, needsKind: null };
}

function parseResistorFromLabel(label: string, requireUnit = false): string | null {
  // Strip known package / wattage / size tokens so "Resistor 1/4 W", "Resistor 1/4 W 2", "Potentiometer 9 mm" don't false-parse!
  const cleaned = label
    .replace(/\b\d+\s*\/\s*\d+\s*w\b/gi, ' ')
    .replace(/\b\d+(?:\.\d+)?\s*(?:w|watt|mm|cm|v|volt|mv|a|ma)\b/gi, ' ')
    .replace(/\b(?:3296w?|300[569][pyw]?|rv09|din\d+|sip-?\d+)\b/gi, ' ');

  // Explicit resistance notation: "4k7", "10k", "2.2M", "470R", "330 ohm", "330 Ω"
  const unitM = /\b(\d+(?:[.,]\d+)?\s*[kKmMgGrR]\d*|\d+(?:[.,]\d+)?\s*(?:ohm|ohms|Ω))\b/.exec(cleaned);
  if (unitM) {
    const raw = unitM[1].replace(/\s*(?:ohms?|Ω)\s*$/i, '').replace(/\s+/g, '');
    if (parseValue(raw, -1) > 0) return raw;
  }
  if (requireUnit) return null;

  // Bare number right after "Resistor", e.g. "Resistor 330" or "Resistor 330 2" (but NOT "Resistor 1/4 W 2")
  const bareM = /\bresistor\s+(\d+(?:[.,]\d+)?)\b/i.exec(label);
  if (bareM) {
    // Reject if immediately followed by "/" or "W" or "mm" (wattage/dimension)
    const after = label.slice(bareM.index + bareM[0].length);
    if (!/^\s*(?:\/|\s*w\b|\s*mm\b)/i.test(after)) {
      const v = Number(bareM[1].replace(',', '.'));
      if (Number.isFinite(v) && v >= 1) return bareM[1];
    }
  }
  return null;
}

function parseCapText(text: string): string | null {
  const m = /\b(\d+(?:[.,]\d+)?)\s*(p|n|u|µ|m)\s*f?\b/i.exec(text);
  if (!m) return null;
  const unit = m[2] === 'µ' ? 'u' : m[2].toLowerCase();
  return `${m[1].replace(',', '.')}${unit}`;
}

function parseCapFromLabel(label: string): string | null {
  const cleaned = label.replace(/\b\d+(?:\.\d+)?\s*(?:mm|cm|v|volt)\b/gi, ' ');
  const m = /\b(\d+(?:[.,]\d+)?)\s*(p|n|u|µ)\s*f?\b/i.exec(cleaned);
  if (!m) return null;
  const unit = m[2] === 'µ' ? 'u' : m[2].toLowerCase();
  return `${m[1].replace(',', '.')}${unit}`;
}

function parseIndText(text: string): string | null {
  const m = /\b(\d+(?:[.,]\d+)?)\s*(n|u|µ|m)\s*h\b/i.exec(text);
  if (!m) return null;
  const unit = m[2] === 'µ' ? 'u' : m[2].toLowerCase();
  return `${m[1].replace(',', '.')}${unit}`;
}

function parseIndFromLabel(label: string): string | null {
  return parseIndText(label);
}

/**
 * Translate a perfboard-studio (Board, Layout) into a Perfwright document.
 * Connectivity is strictly what is REALLY wired (checkLayout compMeta + joined + both faces), never board.nets.
 */
export function toSimDoc(
  board: Board,
  layout: Layout,
  cat: PwCatalog,
  opts: ToSimDocOptions = {},
): ToSimDocResult {
  const chk = check(board, layout);
  const partsReport: Record<string, SimPartReport> = {};
  const refToPartId: Record<string, string> = {};
  const partIdToRef: Record<string, string> = {};
  const needsValue: NeedsValueItem[] = [];
  const powerOptions: PowerOption[] = [];

  const pwParts: PwDoc['parts'] = [];
  const usedRefs = new Set<string>();
  const allocRef = (def: PwPartDef): string => {
    const pre = refPrefix(def);
    let n = 1;
    while (usedRefs.has(pre + n)) n++;
    usedRefs.add(pre + n);
    return pre + n;
  };

  // PinRef ("partId.pinName") -> Perfwright pin id ("U1.4")
  const pinRefToPw = new Map<string, string>();
  const pwPinToPartId = new Map<string, string>();
  const pwPinDef = new Map<string, { partId: string; pwId: string; role: string; name: string }>();
  const extraDefs = new Map<string, PwPartDef>(), padNotes: string[] = [], padPartIds: string[] = [];

  for (const [partId, part] of Object.entries(board.parts)) {
    if (padsOwner(board, partId)) { padPartIds.push(partId); continue; }
    const pins = getPinNames(part);
    const match = matchPerfwrightPart({ label: part.label, source: part.source, pins, kind: part.kind }, cat), { matchedId, exact } = match;

    if (!matchedId) {
      partsReport[partId] = {
        partId,
        label: part.label,
        ref: null,
        get status() { return match.status; },
        matchedId: null,
        pinMap: {},
        unmatchedPins: pins.slice(),
      };
      continue;
    }

    const def = cat.get(matchedId)!;
    const { pinMap, unmatchedPins } = matchPinsByName(pins, def);
    const ref = allocRef(def);
    refToPartId[ref] = partId;
    partIdToRef[partId] = ref;

    // Extract value (explicit opts.values > part.value > label)
    const overrideVal = opts.values?.[partId];
    const partForVal = overrideVal ? { label: part.label, value: overrideVal } : part;
    const valInfo = extractPartValue(partForVal, matchedId, cat);
    if (valInfo.needsKind && !valInfo.value) {
      needsValue.push({
        partId,
        label: part.label,
        kind: valInfo.needsKind,
        ask: valInfo.ask ?? 'Value',
      });
    }

    // Position on board (best-effort for Perfwright checks/neighbours; offboard marked onCase)
    let x = 0;
    let y = 0;
    let rot = 0;
    let onCase = false;
    let leads: Record<number, [number, number]> | undefined;
    if (part.kind === 'onboard') {
      const pl = layout.placed[partId];
      if (pl) {
        const body = bodyRect(board, partId, pl);
        x = body.c0;
        y = body.r0;
        rot = Math.round((((pl.rot || 0) % 360) + 360) % 360 / 90) % 4;
      }
    } else {
      onCase = true;
      leads = {};
      for (const w of layout.wires ?? []) {
        for (const [end, other] of [[w.a, w.b], [w.b, w.a]] as const) {
          if (!end.startsWith(partId + '.')) continue;
          const ourPin = end.slice(partId.length + 1);
          const pwNum = pinMap[ourPin];
          const xy = parseHoleId(board, other);
          if (pwNum !== undefined && xy && !leads[pwNum]) leads[pwNum] = xy;
        }
      }
    }

    pwParts.push({
      ref,
      id: matchedId,
      x,
      y,
      rot,
      ...(valInfo.value ? { value: valInfo.value } : {}),
      ...(onCase ? { onCase: true, leads } : {}),
    });

    for (const [ourPin, pwNum] of Object.entries(pinMap)) {
      const refPin = `${partId}.${ourPin}`;
      const pwPin = `${ref}.${pwNum}`;
      pinRefToPw.set(refPin, pwPin);
      pwPinToPartId.set(pwPin, partId);
      const q = def.pins.find(x => x.n === pwNum);
      pwPinDef.set(pwPin, { partId, pwId: matchedId, role: q?.role ?? '', name: q?.name ?? ourPin });
    }

    partsReport[partId] = {
      partId,
      label: part.label,
      ref,
      get status() { return match.status; },
      matchedId,
      ...(exact ? { exact: true } : {}),
      pinMap,
      unmatchedPins,
      ...(valInfo.value ? { value: valInfo.value } : {}),
    };

    // Power options
    const bSpec = boardOf(matchedId);
    if (bSpec) {
      powerOptions.push({
        id: `usb:${partId}`,
        kind: 'usb',
        partId,
        label: `USB on ${part.label}`,
        volts: bSpec.rails['5V'] ?? bSpec.rails['VBUS'] ?? bSpec.rails['3V3'] ?? 5,
      });
    } else if (BATTERY_VOLTS[matchedId]) {
      powerOptions.push({
        id: `battery:${partId}`,
        kind: 'battery',
        partId,
        label: `Battery (${part.label})`,
        volts: BATTERY_VOLTS[matchedId],
      });
    } else if (def.cat === 'connector' && pins.length <= 4 && /^(hdr-1x2|terminal-2|dc-jack|usb-|power-)/.test(matchedId)) {
      powerOptions.push({
        id: `header:${partId}`,
        kind: 'header',
        partId,
        label: `External supply via ${part.label}`,
      });
    }
  }

  for (const padId of padPartIds) {
    const padPart = board.parts[padId], ownerId = padsOwner(board, padId)!, owner = board.parts[ownerId], ownerRep = partsReport[ownerId];
    const pins = getPinNames(padPart), padPinMap: Record<string, number> = {}, padUnmatched: string[] = [];
    const matchedId = ownerRep?.matchedId ?? null, bSpec = matchedId ? boardOf(matchedId) : undefined;
    if (ownerRep?.ref && matchedId && bSpec) {
      let def = extraDefs.get(matchedId) ?? cat.get(matchedId)!;
      const espChip = bSpec.esp ? espBoardInfoOf(owner.kind === 'onboard' ? owner.source : undefined, matchedId)?.chip : null;
      for (const pin of pins) {
        let pwNum: number | undefined = matchPinsByName([pin], def).pinMap[pin];
        if (pwNum !== undefined && !bSpec.io.test(codeName(matchedId, def.pins.find(q => q.n === pwNum)?.name ?? ''))) pwNum = undefined;
        if (pwNum === undefined && bSpec.esp) {
          const gm = /^GP(\d+)$/.exec(pinNameCandidates(pin, def).find(c => bSpec.io.test(c)) ?? '');
          if (gm && isValidEspGpio(espChip, Number(gm[1]))) {
            pwNum = Math.max(0, ...def.pins.map(q => q.n)) + 1;
            const gPins = Array.isArray((def as any).g?.pins) ? [...(def as any).g.pins, [0, 0]] : undefined;
            def = { ...def, pins: [...def.pins, { n: pwNum, name: 'IO' + gm[1], role: 'io' }], ...(gPins ? { g: { ...(def as any).g, pins: gPins } } : {}) };
            extraDefs.set(matchedId, def);
          }
        }
        if (pwNum !== undefined) {
          padPinMap[pin] = pwNum;
          const pwPin = `${ownerRep.ref}.${pwNum}`, q = def.pins.find(x => x.n === pwNum);
          pinRefToPw.set(`${padId}.${pin}`, pwPin);
          if (!pwPinToPartId.has(pwPin)) pwPinToPartId.set(pwPin, ownerId);
          if (!pwPinDef.has(pwPin)) pwPinDef.set(pwPin, { partId: ownerId, pwId: matchedId, role: q?.role ?? 'io', name: q?.name ?? pin });
        } else { padUnmatched.push(pin); padNotes.push(`Pad ${pin} on ${owner.label} is not a pin the simulator knows.`); }
      }
    } else if (ownerRep?.ref && matchedId) {
      const { pinMap: pm, unmatchedPins: um } = matchPinsByName(pins, cat.get(matchedId)!);
      Object.assign(padPinMap, pm); padUnmatched.push(...um);
      for (const [ourPin, pwNum] of Object.entries(pm)) pinRefToPw.set(`${padId}.${ourPin}`, `${ownerRep.ref}.${pwNum}`);
    } else padUnmatched.push(...pins);
    partsReport[padId] = { partId: padId, label: padPart.label, ref: null, status: 'passive', matchedId: null, pinMap: padPinMap, unmatchedPins: padUnmatched };
  }
  const effectiveCat: PwCatalog = extraDefs.size ? { ...cat, get: (id: string) => extraDefs.get(id) ?? cat.get(id) } : cat;

  // Mark default power option (prefer USB on first MCU, else first battery, else first header)
  const defaultOpt =
    powerOptions.find(o => o.kind === 'usb') ??
    powerOptions.find(o => o.kind === 'battery') ??
    powerOptions[0] ??
    null;
  if (defaultOpt) defaultOpt.default = true;
  const selectedPower = opts.power ?? defaultOpt?.id ?? null;

  // Build real wired nets strictly from checkLayout(...).compMeta!
  // Determine which component root is the authoritative ground and which roots are actually powered rails.
  const selectedOpt = powerOptions.find(o => o.id === selectedPower) ?? defaultOpt;

  // Map each compMeta group -> deduplicated Perfwright pins + our original pinRefs
  interface Group {
    root: string;
    ourPins: string[];
    pwPins: string[];
    plannedNets: string[];
  }
  const groups: Group[] = [];
  for (const [root, meta] of chk.compMeta.entries()) {
    const ourPins: string[] = meta.pins ?? [];
    const pwPinSet = new Set<string>();
    for (const p of ourPins) {
      const mapped = pinRefToPw.get(p);
      if (mapped) pwPinSet.add(mapped);
    }
    const pwPins = [...pwPinSet];
    if (pwPins.length < 2) continue; // a pin that reaches nothing is on its own!
    groups.push({
      root,
      ourPins: ourPins.slice(),
      pwPins,
      plannedNets: Array.isArray(meta.nets) ? meta.nets : [],
    });
  }
  for (let i = 0; i < groups.length; i++) for (let j = i + 1; j < groups.length; j++) {
    if (!groups[j].pwPins.some(pp => groups[i].pwPins.includes(pp))) continue;
    groups[i].ourPins = [...new Set([...groups[i].ourPins, ...groups[j].ourPins])];
    groups[i].pwPins = [...new Set([...groups[i].pwPins, ...groups[j].pwPins])];
    groups[i].plannedNets = [...new Set([...groups[i].plannedNets, ...groups[j].plannedNets])];
    groups.splice(j--, 1);
  }

  // Pick the primary ground group (contains MCU ground pin or battery '-' pin)
  let groundGroup: Group | null = null;
  for (const g of groups) {
    const hasSourceGnd = g.pwPins.some(pp => {
      const info = pwPinDef.get(pp);
      if (!info) return false;
      if (boardOf(info.pwId) && info.role === 'ground') return true;
      if (BATTERY_VOLTS[info.pwId] && info.name === '-') return true;
      return false;
    });
    if (hasSourceGnd) {
      groundGroup = g;
      break;
    }
  }
  if (!groundGroup) {
    groundGroup = groups.find(g => g.pwPins.some(pp => pwPinDef.get(pp)?.role === 'ground')) ?? null;
  }

  // Assign safe, deterministic net names:
  // NEVER give a net a supply-rail name unless an actual source (MCU rail / battery / selected header supply) is in that group!
  const usedNetNames = new Set<string>();
  const allocNetName = (base: string): string => {
    if (!usedNetNames.has(base)) {
      usedNetNames.add(base);
      return base;
    }
    let i = 2;
    while (usedNetNames.has(`${base}_${i}`)) i++;
    const name = `${base}_${i}`;
    usedNetNames.add(name);
    return name;
  };

  const pwNets: PwDoc['nets'] = [];
  const netPins: Record<string, string[]> = {};
  const rootToNet = new Map<string, string>();
  let seq = 1;

  for (const g of groups) {
    let name: string | null = null;

    if (g === groundGroup) {
      name = allocNetName('GND');
    } else {
      // If powering explicitly through a header option, its chosen supply voltage wins even if wired straight to an MCU rail pin
      if (selectedOpt?.kind === 'header') {
        const hdrRef = partIdToRef[selectedOpt.partId];
        if (hdrRef && g.pwPins.some(pp => pp.startsWith(hdrRef + '.'))) {
          const v = opts.supplyVolts ?? 5;
          name = allocNetName(`+${v}V`);
        }
      }
      // Check if this group is directly driven by the USB-powered MCU's rail pin (e.g. Nano 5V / 3V3)
      if (!name) {
        for (const pp of g.pwPins) {
          const info = pwPinDef.get(pp);
          if (!info) continue;
          const bSpec = boardOf(info.pwId);
          if (bSpec && info.name in bSpec.rails && selectedOpt?.kind === 'usb' && info.partId === selectedOpt.partId) {
            name = allocNetName(info.name);
            break;
          }
        }
      }
      // Otherwise use a non-supply, non-ground label if all pins share one planned net name (for readable fault messages),
      // else fall back to N1, N2, ...
      if (!name) {
        const candidate = g.plannedNets.length === 1 ? g.plannedNets[0] : null;
        if (candidate && !isGround(candidate) && !isSupply(candidate) && railVolts(candidate) == null) {
          name = allocNetName(candidate);
        } else {
          while (usedNetNames.has(`N${seq}`)) seq++;
          name = allocNetName(`N${seq++}`);
        }
      }
    }

    pwNets.push({ name, pins: g.pwPins });
    netPins[name] = g.ourPins;
    rootToNet.set(g.root, name);
  }

  // Also translate physical onboard wires/traces/pads into routes so bench.mjs `neighbours()` can check solder bridges
  const traces: any[] = [];
  const wires: any[] = [];
  const traceCellsByNet = new Map<string, [number, number][]>();
  const addTraceCell = (netName: string, cr: [number, number]) => {
    if (!netName) return;
    let list = traceCellsByNet.get(netName);
    if (!list) {
      list = [];
      traceCellsByNet.set(netName, list);
    }
    if (!list.some(([c, r]) => c === cr[0] && r === cr[1])) list.push(cr);
  };
  const netForHole = (h: string): string => rootToNet.get(chk.find(h)) ?? '';
  for (const [netName, pins] of Object.entries(netPins)) {
    for (const p of pins) {
      const h = chk.pinToNode.get(p);
      const cr = h ? parseHoleId(board, h) : null;
      if (cr) addTraceCell(netName, cr);
    }
  }
  for (const w of layout.wires ?? []) {
    const a = parseHoleId(board, w.a);
    const b = parseHoleId(board, w.b);
    const netName = netForHole(w.a) || netForHole(w.b);
    if (a) addTraceCell(netName, a);
    if (b) addTraceCell(netName, b);
    if (w.kind === 'solder') {
      const pts = [w.a, ...(w.via ?? []), w.b].map(id => parseHoleId(board, id)).filter((x): x is [number, number] => x !== null);
      const cells: [number, number][] = [];
      for (let i = 0; i + 1 < pts.length; i++) {
        const [c0, r0] = pts[i];
        const [c1, r1] = pts[i + 1];
        const steps = Math.max(Math.abs(c1 - c0), Math.abs(r1 - r0));
        for (let k = 0; k <= steps; k++) {
          const c = steps === 0 ? c0 : Math.round(c0 + ((c1 - c0) * k) / steps);
          const r = steps === 0 ? r0 : Math.round(r0 + ((r1 - r0) * k) / steps);
          cells.push([c, r]);
          addTraceCell(netName, [c, r]);
        }
      }
      if (cells.length >= 2 && netName) traces.push({ net: netName, cells, manual: true });
    } else if (a && b && netName) {
      wires.push({ net: netName, a, b, manual: true });
    }
  }
  for (const [netName, cells] of traceCellsByNet) {
    if (cells.length > 0) traces.push({ net: netName, cells, manual: true });
  }

  const doc: PwDoc = {
    board: { cols: board.board.cols, rows: board.board.rows, maxH: 0 },
    parts: pwParts,
    nets: pwNets,
    routes: { traces, wires },
  };

  return {
    doc,
    parts: partsReport,
    refToPartId,
    partIdToRef,
    netPins,
    needsValue,
    powerOptions,
    selectedPower,
    cat: effectiveCat,
    padNotes,
  };
}
