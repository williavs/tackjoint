// A Perfwright catalogue entry and hook-up record for a shelf part Perfwright does not know, made from the part's kind
// and pin labels only. It is data for Perfwright's complete(), in the words of hookup.mjs: `pins` asks for a kind of
// board pin (D2.. any digital pin, A0.. a pin that measures, SCK MOSI MISO CS the SPI pins), `ties` puts a pin on VCC,
// 3V3 or GND, `down` asks for the resistor under a sensor that is only a resistance. Which board pin, which resistor
// and which value stay Perfwright's choice. A pin whose label says nothing is left open and listed, never guessed.
import { boardOf } from '../third_party/perfwright/core/boards.mjs';
import type { PwPartDef } from '../third_party/perfwright/core/doc.mjs';
import { worksOn3V3 } from '../third_party/perfwright/core/hookup.mjs';
import { guessRole } from '../third_party/perfwright/core/parts.mjs';
import type { Pin } from './types.ts';

export interface HookupRecord { pins?: Record<string, string>; ties?: Record<string, string>; down?: string; strict?: true }
export interface GenEntry { kind: string; pins: Pin[]; joined?: [string, string][] }
export type GenResult =
  | { ok: true; def: PwPartDef; hookup: HookupRecord; open: { pin: string; why: string }[]; unconfirmed: string[] }
  | { ok: false; reason: string };

type Cls = 'nc' | 'ground' | 'neg' | 'external' | 'supply' | 'sda' | 'scl' | 'sck' | 'mosi' | 'miso' | 'cs' | 'light' | 'analog' | 'out' | 'in' | 'io';
const CLASSES: [Cls, RegExp][] = [
  ['nc', /^(NC|N\/C|DNC|~|UNUSED)$/],
  ['ground', /^(GND\d*|AGND|DGND|PGND|GNDA|GNDD|VSS|AVSS|DVSS|0V|-)$/],
  ['neg', /^(V-|VEE|-\d+(\.\d+)?V)$/],
  ['external', /^(VBAT|BAT\+?|VMOT|VM|VMOTOR|HV|VSYS|VBUS|\+?(\d{2,}|[6-9])(\.\d+)?V\d*)$/],
  ['supply', /^(VCC\d?|VDD\d?|VIN|AVCC|AVDD|DVDD|VDDIO|VIO|VLOGIC|V\+|\+|VS|\+?[1-5]([.,]\d+)?V\d*|\+?\dV\d)$/],
  ['sda', /^(SDA\d*|I2C_?SDA|SDI\/SDA|SDA\/SDI)$/],
  ['scl', /^(SCL\d*|I2C_?SCL|SCK\/SCL|SCL\/SCK)$/],
  ['sck', /^(SCK|SCLK|SPI_?SCK|SPI_?CLK)$/],
  ['mosi', /^(MOSI|SDI|COPI|SPI_?MOSI)$/],
  ['miso', /^(MISO|SDO|CIPO|SPI_?MISO|SDO\/ADR)$/],
  ['cs', /^(CS|NCS|!CS|CSB|SS|NSS|TFTCS|TFT_?CS|SDCS|SD_?CS|CARDCS|ECS|SRCS)$/],
  ['light', /^(BL|BLK|LED|LITE|BACKLIGHT|LEDA|LEDK|LED\+|LED-)$/],
  ['analog', /^(AO|AOUT\d*|VOUT|ANALOG|VR[XY]|HORZ|VERT)$/],
  ['out', /^(OUT\d*|DOUT|DO|ECHO|INT\d*|!INT|IRQ|!IRQ|DRDY|ALERT|RDY|SQW|TX\d*|TXD\d*|TXO|SO|BUSY|DT)$/],
  ['in', /^(SEL|E|IN\d*|EN|ENABLE|!EN|OE|!OE|NOE|TRIG|DIN|CLK|STEP|DIR|SLEEP|!SLEEP|STBY|SHDN|!SHDN|RX\d*|RXD\d*|RXI|DC|D\/C|RS|RST|RESET|!RESET|NRESET|RES|PWM\d*|SET|CE|SW)$/],
  ['io', /^(IO\d*|GPIO\d+|GP\d+|D\d+|DIO|DATA|DQ|SIG|S)$/],
];
// what complete() itself puts on a rail by name (smart.mjs:225); other supply names need a tie
const ENGINE_SUPPLY = /^(VCC|VDD|VIN|AVCC|3V3|3\.3V|5V|\+5V|V\+)$/i;
// kinds whose wiring depends on the circuit around them, as Perfwright's Auto leaves them alone (smart.mjs:214)
const CIRCUIT_KINDS = /^(resistor|capacitor|diode|transistor|connector|terminal|socket|crystal|fuse|battery|power|board|motor)$/;
const CAT: Record<string, string> = { sensor: 'sensor', display: 'display', module: 'module', wireless: 'module', audio: 'module', ic: 'logic', driver: 'driver', switch: 'switch', led: 'led', buzzer: 'sound', relay: 'relay', potentiometer: 'passive' };

const base = (label: string) => label.trim().toUpperCase().replace(/\s+\d+$/, '');
// busPin (i2c.mjs:214) reads any name with SDA or SCL in it as the I2C bus, so such a label is SDA or SCL here too
const classOf = (label: string): Cls | null =>
  CLASSES.find(([, re]) => re.test(base(label)))?.[0] ?? (/SDA/.test(base(label)) ? 'sda' : /SCL(?!K)/.test(base(label)) ? 'scl' : null);
const voltsOf = (label: string): number | null => {
  const m = /^\+?(\d)V(\d)$|^\+?(\d+(?:[.,]\d+)?)V\d*$/.exec(base(label));
  return m ? (m[1] ? Number(`${m[1]}.${m[2]}`) : Number(m[3].replace(',', '.'))) : null;
};
const refuse = (reason: string): GenResult => ({ ok: false, reason });

export function generateHookup(entry: GenEntry, boardId: string, id = 'gen-part'): GenResult {
  const brain = boardOf(boardId);
  if (!brain) return refuse(`${boardId} is not a board Perfwright runs`);
  const kind = entry.kind, labels = entry.pins.map(p => p[2]), cat = CAT[kind];
  if (CIRCUIT_KINDS.test(kind) || !cat) return refuse(`kind ${kind}: how it is wired depends on the circuit around it`);
  let order = labels.map((_, i) => i);
  const hookup: HookupRecord = {}, open: { pin: string; why: string }[] = [], unconfirmed = new Set<string>();
  const pins = (hookup.pins = {} as Record<string, string>), ties = (hookup.ties = {} as Record<string, string>);
  const is = (l: string, re: RegExp) => re.test(base(l));
  const numbered = labels.every((l, i) => l === String(i + 1)), sendsBack = new Set<string>();
  const shaped = (kind === 'switch' && !labels.some(l => classOf(l) && classOf(l) !== 'ground')) || kind === 'potentiometer' ||
    (kind === 'sensor' && labels.length === 2 && labels.every(l => !classOf(l))) || kind === 'buzzer' ||
    (kind === 'led' && !labels.some(l => /^(supply|in|io)$/.test(classOf(l) ?? '') && !is(l, /^\+$/)));

  // the shapes of hookup.mjs: a button (line 13), a change-over switch (41), a knob (19), a resistance (21), a buzzer (74)
  if (kind === 'switch' && shaped) {
    const sides: string[][] = [];
    for (const l of labels) {
      const pair = entry.joined?.find(j => j.includes(l)), side = pair && sides.find(s => s.some(x => pair.includes(x)));
      side ? side.push(l) : sides.push([l]);
    }
    const com = labels.find(l => is(l, /^(COM|COMMON)$/)), n = labels.length / 2;
    if (sides.length === 2) { pins[sides[0][0]] = 'D2'; ties[sides[1][0]] = 'GND'; }
    else if (labels.every(l => /^[RC]\d$/.test(base(l)))) labels.forEach((l, i) => (pins[l] = 'D' + (2 + i))); // a key matrix (line 99)
    else if (numbered && !entry.joined && n >= 2 && n % 1 === 0) labels.forEach((l, i) => (i < n ? (pins[l] = 'D' + (2 + i)) : (ties[l] = 'GND'))); // DIP (15)
    else if (labels.length === 3 && com) { const [a, b] = labels.filter(l => l !== com); pins[com] = 'D2'; ties[a] = 'GND'; ties[b] = 'VCC'; }
    else return refuse('switch: which legs are one side is not in the labels');
  } else if (kind === 'potentiometer') {
    const w = labels.find(l => is(l, /^(W|WIPER)$/)) ?? (labels.join() === '1,2,3' ? '2' : undefined); // KiCad's pin 2 is the wiper
    if (labels.length !== 3 || !w) return refuse('potentiometer: the wiper is not in the labels');
    const [a, b] = labels.filter(l => l !== w);
    pins[w] = 'A0'; ties[a] = 'GND'; ties[b] = 'VCC';
  } else if (kind === 'sensor' && shaped) {
    pins[labels[0]] = 'A0'; ties[labels[1]] = 'VCC'; hookup.down = labels[0];
  } else if (kind === 'buzzer') {
    const plus = labels.find(l => is(l, /^(\+|POS)$/)), minus = labels.find(l => is(l, /^(-|NEG)$/));
    if (labels.length !== 2 || !plus || !minus) return refuse('buzzer: polarity is not in the labels');
    pins[plus] = 'D8'; ties[minus] = 'GND';
  } else if ((kind === 'led' && shaped) || (kind === 'display' && labels.filter(l => /^([A-G]|DP)$/.test(base(l))).length >= 7)) {
    const a = labels.findIndex(l => is(l, /^(A|\+|ANODE)$/)), k = labels.findIndex(l => is(l, /^(K|C|-|CATHODE)$/));
    if (labels.length !== 2) return refuse('several LEDs: each needs its own series resistor, and no Perfwright record says which');
    if (a < 0 || k < 0) return refuse('LED: anode and cathode are not in the labels');
    order = [a, k]; // complete() feeds pin 1 of a two-lead LED through its resistor (smart.mjs:195)
  } else {
    // every pin by its label
    const cls = labels.map(classOf);
    const has = (c: Cls) => cls.includes(c);
    // SDA beside DC, MOSI or SCK is the data line of SPI (as busPin, i2c.mjs:212); A0, A1, A2 and WP of an I2C chip go to
    // ground and its active-low reset to the supply (hookup.mjs:116-120)
    const spi = has('sck') && (has('mosi') || has('miso')), spiDisplay = labels.some(l => is(l, /^(DC|D\/C|MOSI|SCK)$/));
    const i2c = !spiDisplay && has('sda') && has('scl');
    for (const c of ['sda', 'scl'] as const)
      if (!spiDisplay && new Set(labels.filter((_, i) => cls[i] === c).map(base)).size > 1)
        return refuse(`several ${c.toUpperCase()} pins (a multiplexer, level shifter or second bus): complete() would join them all to one bus`);
    let cs = 0;
    const otherSupply = labels.some((l, i) => cls[i] === 'supply' && !/^\+?3/.test(base(l)));
    let d = 2, an = 0;
    labels.forEach((l, i) => {
      const c = spiDisplay && cls[i] === 'sda' ? 'mosi' : spiDisplay && cls[i] === 'scl' ? 'sck' : cls[i];
      if (i2c && is(l, /^(A[0-2]|WP)$/)) return void (ties[l] = 'GND');
      if (i2c && is(l, /^(NRESET|!RESET|!RST)$/)) return void (ties[l] = 'VCC');
      if (!c) return void open.push({ pin: l, why: 'label does not say what it does' });
      if (c !== 'in' && !/supply|ground|neg|external|light|nc/.test(c)) sendsBack.add(l);
      if (c === 'supply') {
        const v = voltsOf(l);
        if (v !== null && v < 4 && otherSupply) return void open.push({ pin: l, why: '3.3 V pin next to another supply pin: may be its own regulator output' });
        if (v !== null && (v < 3 || v > 5.5)) return void open.push({ pin: l, why: `no ${v} V rail` });
        if (v === null) unconfirmed.add('supply voltage');
        if (v !== null && v < 4) ties[l] = '3V3';
        else if (!ENGINE_SUPPLY.test(base(l))) ties[l] = 'VCC';
      } else if (c === 'external') open.push({ pin: l, why: 'supply from outside the controller' });
      else if (c === 'light') open.push({ pin: l, why: 'backlight: may need a series resistor' });
      else if (c === 'sck' || c === 'mosi' || c === 'miso' || (c === 'cs' && !cs++)) pins[l] = spi || spiDisplay ? c.toUpperCase() : 'D' + d++;
      else if (c === 'cs') pins[l] = 'D' + d++;
      else if (c === 'analog') pins[l] = 'A' + an++;
      else if (c === 'out' || c === 'in' || c === 'io') pins[l] = d <= 9 ? 'D' + d++ : 'D2';
    });
    if (spi || spiDisplay) hookup.strict = true;
    if (!Object.keys(pins).length && !cls.some(c => c === 'sda' || c === 'scl')) return refuse('no pin label says it carries a signal');
  }

  const role = (l: string): string => {
    if (shaped || open.some(o => o.pin === l)) return 'passive'; // complete() wires a power pin by its name (smart.mjs:225)
    const c = classOf(l);
    const by: Partial<Record<Cls, string>> = { supply: 'power', external: 'power', ground: 'ground', neg: 'power-neg', in: 'in', scl: 'in', sck: 'in', mosi: 'in', cs: 'in', out: 'out', miso: 'out', io: 'io', sda: 'io' };
    return (c && by[c]) || guessRole(base(l));
  };
  const at = order.map(i => entry.pins[i]), xs = at.map(p => p[0]), ys = at.map(p => p[1]);
  const def: PwPartDef = {
    id, name: 'Generated from the shelf', cat, desc: `from shelf kind ${kind} and pin labels`, fp: 'own', flag: 'generated', verified: 'generated',
    pins: order.map((i, n) => ({ n: n + 1, name: labels[i], role: role(labels[i]) })),
    g: { pins: at.map(p => [p[0] - xs[0], p[1] - ys[0]]), body: { x: Math.min(...xs) - xs[0] - 0.5, y: Math.min(...ys) - ys[0] - 0.5, w: Math.max(...xs) - Math.min(...xs) + 1, h: Math.max(...ys) - Math.min(...ys) + 1 } },
  };
  // a part Perfwright feeds from 5 V on a board with 3.3 V pins would send 5 V into them (no level shifter is known)
  if (brain.high < 5 && !worksOn3V3(def) && sendsBack.size)
    return refuse(`a ${cat} is fed from 5 V on this 3.3 V board, and ${[...sendsBack][0]} can send its 5 V back`);
  if (!Object.keys(pins).length) delete hookup.pins;
  if (!Object.keys(ties).length) delete hookup.ties;
  return { ok: true, def, hookup, open, unconfirmed: [...unconfirmed] };
}
