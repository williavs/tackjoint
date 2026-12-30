// Converters and memory that trade bits with the Arduino: MCP3008, MAX6675, MAX31855, HX711, 25LC256 and ADC0804.
// edge(pin, high) tells one that a pin changed. drive(pin, high) sets its data pin, null lets go of it.

// MCP3008: a start bit, single or difference, three bits for the channel, then ten bits come back
class Mcp3008 {
  constructor(_, { level, drive }) {
    this.level = level;
    this.drive = drive;
    this.idle();
  }
  idle() {
    this.sent = [];
    this.out = null;
    this.drive('DOUT', null);
  }
  measure([single, a, b, c]) {
    const n = (a << 2) | (b << 1) | c,
      volts = pin => this.level(`CH${pin}`);
    const across = single ? volts(n) : volts(n) - volts(n ^ 1);
    const code = Math.max(0, Math.min(1023, Math.floor((across / (this.level('VREF') || 1)) * 1024)));
    this.out = [0, ...Array.from({ length: 10 }, (_, i) => (code >> (9 - i)) & 1)];
  }
  edge(pin, high) {
    if (pin === 'nCS') return high ? this.idle() : undefined;
    if (pin !== 'CLK' || this.level('nCS') > 2) return;
    if (high) {
      const bit = this.level('DIN') > 2 ? 1 : 0;
      if (this.out || (!this.sent.length && !bit)) return;
      this.sent.push(bit);
      if (this.sent.length === 5) this.ready = true;
    } else if (this.ready) {
      // the sample is taken during one more clock
      this.ready = false;
      this.measure(this.sent.slice(1));
    } else if (this.out) this.drive('DOUT', (this.out.shift() ?? 0) === 1);
  }
}

// MAX6675 and MAX31855: the whole word is ready when the chip is selected, the highest bit first
class Thermocouple {
  constructor(id, { level, drive, see }) {
    Object.assign(this, { level, drive, see });
    this.large = /31855/.test(id);
    this.data = this.large ? 'DO' : 'SO';
    this.clock = this.large ? 'CLK' : 'SCK';
    this.drive(this.data, null);
  }
  word() {
    const celsius = this.see('temperature'),
      steps = Math.round(celsius * 4);
    if (!this.large) return [...Array(16).keys()].map(i => ((Math.max(0, Math.min(4095, steps)) << 3) >> (15 - i)) & 1);
    const inside = 21 * 16,
      whole = (((steps & 0x3fff) << 18) | ((inside & 0xfff) << 4)) >>> 0;
    return [...Array(32).keys()].map(i => (whole >>> (31 - i)) & 1);
  }
  edge(pin, high) {
    if (pin === 'CS') {
      this.bits = high ? null : this.word();
      this.drive(this.data, high ? null : this.bits[0] === 1);
    } else if (pin === this.clock && !high && this.bits) {
      this.bits.shift();
      this.drive(this.data, this.bits[0] === 1);
    }
  }
}

// HX711: data goes low when a number is ready; 24 clocks fetch it, one to three more choose the gain
export const HX711_PER_GRAM = 420;
class Hx711 {
  constructor(id, { level, drive, see }) {
    Object.assign(this, { level, drive, see });
    this.data = /sparkfun/.test(id) ? 'DAT' : 'DT';
    this.count = 0;
    this.rest = 0;
    this.drive(this.data, true);
  }
  edge(pin, high) {
    if (pin !== 'SCK' || !high || !this.word) return;
    if (this.count < 24) this.drive(this.data, ((this.word >> (23 - this.count)) & 1) === 1);
    else this.drive(this.data, true);
    this.count++;
    this.since = this.now;
  }
  // ten measurements a second
  look(now) {
    this.now = now;
    if (this.word && this.count >= 24 && now - this.since > 0.0002) this.word = null;
    if (this.word || now < this.rest) return;
    this.rest = now + 0.1;
    this.count = 0;
    this.word = (Math.round(this.see('weight') * HX711_PER_GRAM) + 0x1000000) & 0xffffff || 1;
    this.drive(this.data, false);
  }
}

// 25LC256: 32 KB of SPI memory. Instruction, two address bytes, then data; a write ends when it is let go.
class Eeprom {
  constructor(_, { level, drive }) {
    Object.assign(this, { level, drive });
    this.bytes = new Uint8Array(32768).fill(0xff);
    this.writable = false;
    this.drive('SO', null);
    this.idle();
  }
  idle() {
    this.got = [];
    this.shift = this.count = 0;
    this.out = [];
  }
  // what goes out while the next byte comes in
  answer() {
    const [order] = this.got;
    if (order === 0x05) return this.writable ? 2 : 0;
    if (order === 0x03 && this.got.length >= 3) return this.bytes[this.address++ & 32767];
    return null;
  }
  take(byte) {
    this.got.push(byte);
    const [order, high, low] = this.got;
    if (this.got.length === 3) this.address = ((high << 8) | low) & 32767;
    // a page of 64 bytes: writing past its end starts it again
    if (order === 0x02 && this.got.length > 3 && this.writable && this.level('nWP') > 2) {
      this.bytes[this.address] = byte;
      this.address = (this.address & ~63) | ((this.address + 1) & 63);
      this.wrote = true;
    }
    const next = this.answer();
    this.out = next === null ? [] : [...Array(8).keys()].map(i => (next >> (7 - i)) & 1);
  }
  edge(pin, high) {
    if (pin === 'nCS') {
      if (!high) return this.idle();
      if (this.got[0] === 0x06) this.writable = true;
      if (this.got[0] === 0x04 || this.wrote) this.writable = false;
      this.wrote = false;
      this.drive('SO', null);
      return;
    }
    if (pin !== 'SCK' || this.level('nCS') > 2 || this.level('nHOLD') < 2) return;
    if (high) {
      this.shift = ((this.shift << 1) | (this.level('SI') > 2 ? 1 : 0)) & 255;
      if (++this.count % 8 === 0) this.take(this.shift);
    } else if (this.out.length) this.drive('SO', this.out.shift() === 1);
  }
}

// ADC0804: a low pulse on WR starts a conversion, INTR goes low when it is done, RD puts the eight bits out
class Adc0804 {
  constructor(_, { level, drive }) {
    Object.assign(this, { level, drive });
    this.code = 0;
    this.drive('nINTR', true);
    this.release();
  }
  release() {
    for (let bit = 0; bit < 8; bit++) this.drive(`DB${bit}`, null);
  }
  edge(pin, high) {
    if (pin === 'nWR' && !high) this.drive('nINTR', true);
    if (this.level('nCS') > 2) return pin === 'nCS' ? this.release() : undefined;
    if (pin === 'nWR' && high) {
      // VREF/2 left open is half the supply, set by the chip itself
      const full = 2 * this.level('VREF/2') || this.level('VCC');
      this.code = Math.max(0, Math.min(255, Math.round(((this.level('VIN+') - this.level('VIN-')) / full) * 256)));
      this.drive('nINTR', false);
    }
    if (pin === 'nRD') {
      if (high) return this.release();
      this.drive('nINTR', true);
      for (let bit = 0; bit < 8; bit++) this.drive(`DB${bit}`, !!((this.code >> bit) & 1));
    }
  }
}

const knob = (name, label, min, max, step, usual) => ({ name, label, min, max, step, usual });
export const CONVERTERS = [
  { test: /^mcp3008$/, Make: Mcp3008, supply: 'VDD', ground: 'DGND', driven: ['DOUT'] },
  {
    test: /^max6675$/,
    Make: Thermocouple,
    supply: 'VCC',
    ground: 'GND',
    driven: ['SO'],
    knobs: [knob('temperature', '°C', 0, 1000, 1, 21)],
  },
  {
    test: /^adafruit-max31855$/,
    Make: Thermocouple,
    supply: 'Vin',
    ground: 'GND',
    driven: ['DO'],
    knobs: [knob('temperature', '°C', -200, 1300, 1, 21)],
  },
  {
    test: /^hx711$/,
    Make: Hx711,
    supply: 'VCC',
    ground: 'GND',
    driven: ['DT'],
    knobs: [knob('weight', 'g', 0, 5000, 10, 500)],
  },
  {
    test: /^sparkfun-hx711$/,
    Make: Hx711,
    supply: 'VCC',
    ground: 'GND',
    driven: ['DAT'],
    knobs: [knob('weight', 'g', 0, 5000, 10, 500)],
  },
  { test: /^25lc256$/, Make: Eeprom, supply: 'VCC', ground: 'VSS', driven: ['SO'] },
  {
    test: /^adc0804$/,
    Make: Adc0804,
    supply: 'VCC',
    ground: 'DGND',
    driven: ['nINTR', 'DB0', 'DB1', 'DB2', 'DB3', 'DB4', 'DB5', 'DB6', 'DB7'],
  },
].map(model => ({ kind: 'converter', held: [], knobs: [], ...model }));
