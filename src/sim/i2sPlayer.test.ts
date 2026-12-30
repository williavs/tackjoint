import assert from 'node:assert/strict';
import { I2sPlayer } from './i2sPlayer.ts';

interface FakeOsc {
  type: OscillatorType;
  frequency: { value: number };
  started: boolean;
  stopped: boolean;
  disconnected: boolean;
  connectedTo: unknown[];
  connect: (dest: unknown) => void;
  disconnect: () => void;
  start: () => void;
  stop: () => void;
}

interface FakeGain {
  gain: { value: number };
  disconnected: boolean;
  connectedTo: unknown[];
  connect: (dest: unknown) => void;
  disconnect: () => void;
}

function makeFakeAudioCtx() {
  const oscs: FakeOsc[] = [];
  const gains: FakeGain[] = [];
  let state: AudioContextState = 'suspended';
  let resumes = 0, suspends = 0;
  const ctx = {
    sampleRate: 48000,
    currentTime: 0,
    destination: { kind: 'destination' },
    get state() { return state; },
    resume: async () => { resumes++; state = 'running'; },
    suspend: async () => { suspends++; state = 'suspended'; },
    createGain: (): FakeGain => {
      const g: FakeGain = {
        gain: { value: 1 },
        disconnected: false,
        connectedTo: [],
        connect(dest) { this.connectedTo.push(dest); },
        disconnect() { this.disconnected = true; },
      };
      gains.push(g);
      return g;
    },
    createOscillator: (): FakeOsc => {
      const o: FakeOsc = {
        type: 'sine',
        frequency: { value: 440 },
        started: false,
        stopped: false,
        disconnected: false,
        connectedTo: [],
        connect(dest) { this.connectedTo.push(dest); },
        disconnect() { this.disconnected = true; },
        start() { this.started = true; },
        stop() { this.stopped = true; },
      };
      oscs.push(o);
      return o;
    },
  };
  return {
    ctx: ctx as unknown as AudioContext,
    oscs,
    gains,
    counts: () => ({ resumes, suspends, state }),
    runningOscs: () => oscs.filter(o => o.started && !o.stopped),
  };
}

// 1. Start, retune, mute, stop on Hz=0, pause/leave via stop()
{
  const fake = makeFakeAudioCtx();
  const player = new I2sPlayer(() => fake.ctx);

  // Silent map creates no AudioContext / oscillators
  player.syncBuzzers({});
  assert.equal(fake.oscs.length, 0);

  // Start one passive buzzer at 440 Hz
  player.syncBuzzers({ bz1: 440 });
  assert.equal(fake.runningOscs().length, 1);
  const osc1 = fake.runningOscs()[0];
  assert.equal(osc1.type, 'square');
  assert.equal(osc1.frequency.value, 440);
  // Master gain = gains[0] (value 1), buzzer gain = gains[1] (value ~0.05)
  assert.equal(fake.gains[0].gain.value, 1);
  assert.ok(Math.abs(fake.gains[1].gain.value - 0.05) < 1e-6);
  assert.deepEqual(player.stats().buzzers, { bz1: 440 });

  // Retune updates frequency in place without creating a second oscillator
  player.syncBuzzers({ bz1: 880 });
  assert.equal(fake.oscs.length, 1);
  assert.equal(osc1.frequency.value, 880);
  assert.deepEqual(player.stats().buzzers, { bz1: 880 });

  // Second simultaneous buzzer gets its own oscillator
  player.syncBuzzers({ bz1: 880, bz2: 2300 });
  assert.equal(fake.runningOscs().length, 2);
  assert.deepEqual(player.stats().buzzers, { bz1: 880, bz2: 2300 });

  // Mute / unmute toggles master gain
  player.setMuted(true);
  assert.equal(fake.gains[0].gain.value, 0);
  player.setMuted(false);
  assert.equal(fake.gains[0].gain.value, 1);

  // Stopping one buzzer (Hz = 0) stops only that oscillator
  player.syncBuzzers({ bz1: 0, bz2: 2300 });
  assert.equal(osc1.stopped, true);
  assert.equal(osc1.disconnected, true);
  assert.equal(fake.runningOscs().length, 1);
  assert.equal(fake.runningOscs()[0].frequency.value, 2300);

  // Pause / restart / leave (stop()) stops all running oscillators and suspends context
  player.stop();
  assert.equal(fake.runningOscs().length, 0);
  assert.deepEqual(player.stats().buzzers, {});
  assert.equal(fake.counts().suspends, 1);

  // After resume + new frequency, a fresh oscillator starts
  player.resume();
  player.syncBuzzers({ bz1: 523 });
  assert.equal(fake.runningOscs().length, 1);
  assert.equal(fake.runningOscs()[0].frequency.value, 523);

  // Leaving stage calls stop() again -> 0 running oscillators
  player.stop();
  assert.equal(fake.runningOscs().length, 0);
}

console.log('i2sPlayer.test.ts ok');
