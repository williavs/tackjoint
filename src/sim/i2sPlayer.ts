// Real-time I2S PCM playback via scheduled Web Audio AudioBufferSourceNodes.
import type { SimAudioChunk } from './engine.ts';

export interface I2sPlayerStats {
  framesPushed: number; // input stream frames scheduled
  framesPlayed: number; // input stream frames finished (via source.onended)
  underruns: number;
  sampleRateHz: number;
  buzzers: Record<string, number>; // currently running buzzer oscillators: partId -> Hz
}

export class I2sPlayer {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private active = new Map<AudioBufferSourceNode, GainNode>();
  private buzzers = new Map<string, { osc: OscillatorNode; gain: GainNode; hz: number }>();
  private tailGain: GainNode | null = null;
  private tailAt = 0;
  private nextTime = 0;
  private muted = false;
  private framesPushed = 0;
  private framesPlayed = 0;
  private underruns = 0;
  private makeCtx?: () => AudioContext;

  constructor(makeCtx?: () => AudioContext) { this.makeCtx = makeCtx; }

  private ensureCtx(): AudioContext | null {
    if (this.ctx) return this.ctx;
    if (!this.makeCtx && typeof AudioContext === 'undefined') return null;
    const ctx = this.makeCtx ? this.makeCtx() : new AudioContext(), gain = ctx.createGain();
    gain.gain.value = this.muted ? 0 : 1; gain.connect(ctx.destination);
    this.ctx = ctx; this.gain = gain;
    return ctx;
  }

  resume(): void { if (this.ctx?.state === 'suspended') void this.ctx.resume().catch(() => {}); }

  push(audio: SimAudioChunk): void {
    const bps = audio.bits >> 3;
    if (!audio.heard || !audio.pcm.byteLength || audio.sampleRateHz <= 0 || audio.channels <= 0 || (bps !== 2 && bps !== 3 && bps !== 4)) return;
    const ctx = this.ensureCtx(); if (!ctx || !this.gain) return;
    this.resume();
    const ch = audio.channels, frames = Math.floor(audio.pcm.byteLength / (ch * bps));
    if (!frames) return;
    let buf: AudioBuffer;
    try { buf = ctx.createBuffer(ch, frames, audio.sampleRateHz); }
    catch { return; } // ponytail: skip chunk if rate is outside browser createBuffer range (8000-96000 Hz in older browsers)
    const dv = new DataView(audio.pcm.buffer, audio.pcm.byteOffset, audio.pcm.byteLength), b = audio.pcm;
    for (let c = 0; c < ch; c++) {
      const out = buf.getChannelData(c);
      for (let f = 0; f < frames; f++) {
        const o = (f * ch + c) * bps;
        out[f] = bps === 2 ? dv.getInt16(o, true) / 32768 : bps === 3 ? (((b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) << 8) >> 8) / 8388608 : dv.getInt32(o, true) / 2147483648;
      }
    }
    const underrun = this.nextTime < ctx.currentTime + 0.02;
    if (underrun) { this.underruns++; this.nextTime = ctx.currentTime + 0.2; }
    else if (this.tailGain) { this.tailGain.gain.cancelScheduledValues(this.tailAt); this.tailGain.gain.setValueAtTime(1, this.tailAt); }
    const start = this.nextTime, end = start + buf.duration, fade = Math.min(0.003, buf.duration * 0.4);
    this.nextTime = end;
    const src = ctx.createBufferSource(), env = ctx.createGain();
    src.buffer = buf;
    if (underrun) { env.gain.setValueAtTime(0, start); env.gain.linearRampToValueAtTime(1, start + fade); }
    env.gain.setValueAtTime(1, end - fade); env.gain.linearRampToValueAtTime(0, end);
    src.connect(env); env.connect(this.gain);
    this.active.set(src, env); this.tailGain = env; this.tailAt = end - fade;
    src.onended = () => { this.active.delete(src); src.disconnect(); env.disconnect(); if (this.tailGain === env) this.tailGain = null; this.framesPlayed += frames; };
    src.start(start); this.framesPushed += frames;
  }

  syncBuzzers(hzByPart: Readonly<Record<string, number>>): void {
    for (const [id, b] of this.buzzers) {
      const hz = hzByPart[id] ?? 0;
      if (!(Number.isFinite(hz) && hz > 0)) {
        try { b.osc.stop(); } catch { /* ended */ }
        b.osc.disconnect(); b.gain.disconnect(); this.buzzers.delete(id);
      }
    }
    for (const [id, rawHz] of Object.entries(hzByPart)) {
      if (!(Number.isFinite(rawHz) && rawHz > 0)) continue;
      const cur = this.buzzers.get(id);
      if (cur) { if (cur.hz !== rawHz) { cur.osc.frequency.value = rawHz; cur.hz = rawHz; } continue; }
      const ctx = this.ensureCtx(); if (!ctx || !this.gain) return;
      this.resume();
      const osc = ctx.createOscillator(), g = ctx.createGain();
      osc.type = 'square'; osc.frequency.value = rawHz; g.gain.value = 0.05;
      osc.connect(g); g.connect(this.gain); osc.start();
      this.buzzers.set(id, { osc, gain: g, hz: rawHz });
    }
  }

  setMuted(muted: boolean): void { this.muted = muted; if (this.gain) this.gain.gain.value = muted ? 0 : 1; }
  stop(): void {
    for (const [s, e] of this.active) { s.onended = null; try { s.stop(); } catch { /* ended */ } s.disconnect(); e.disconnect(); }
    this.active.clear(); this.tailGain = null; this.nextTime = 0;
    for (const b of this.buzzers.values()) { try { b.osc.stop(); } catch { /* ended */ } b.osc.disconnect(); b.gain.disconnect(); }
    this.buzzers.clear();
    if (this.ctx?.state === 'running') void this.ctx.suspend().catch(() => {});
  }
  stats(): I2sPlayerStats {
    const buzzers: Record<string, number> = {};
    for (const [id, b] of this.buzzers) buzzers[id] = b.hz;
    return { framesPushed: this.framesPushed, framesPlayed: this.framesPlayed, underruns: this.underruns, sampleRateHz: this.ctx?.sampleRate ?? 0, buzzers };
  }
}
