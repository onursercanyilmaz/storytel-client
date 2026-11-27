export type AmbienceSound = "off" | "rain" | "fireplace" | "library" | "train";

/**
 * Pure Web Audio API ambient soundscape synthesizer.
 * Zero external audio files required, works completely offline.
 */
export class AmbienceEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private activeNodes: AudioNode[] = [];
  private timers: ReturnType<typeof setInterval>[] = [];
  private currentSound: AmbienceSound = "off";
  private currentVolume = 0.35;

  private ensureContext(): AudioContext | null {
    if (typeof window === "undefined") return null;
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.currentVolume;
      this.masterGain.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended") {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private createNoiseBuffer(ctx: AudioContext, type: "pink" | "brown", seconds = 4): AudioBuffer {
    const sampleRate = ctx.sampleRate;
    const length = sampleRate * seconds;
    const buffer = ctx.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);

    if (type === "brown") {
      let lastOut = 0;
      for (let i = 0; i < length; i++) {
        const white = Math.random() * 2 - 1;
        data[i] = (lastOut + 0.02 * white) / 1.02;
        lastOut = data[i];
        data[i] *= 3.2;
      }
    } else {
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
      for (let i = 0; i < length; i++) {
        const white = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.96900 * b2 + white * 0.1538520;
        b3 = 0.86650 * b3 + white * 0.3104856;
        b4 = 0.55000 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.0168980;
        data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
        b6 = white * 0.115926;
      }
    }
    return buffer;
  }

  private stopNodes() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const node of this.activeNodes) {
      try {
        if ("stop" in node && typeof (node as AudioScheduledSourceNode).stop === "function") {
          (node as AudioScheduledSourceNode).stop();
        }
        node.disconnect();
      } catch {
        // ignore
      }
    }
    this.activeNodes = [];
  }

  public setVolume(vol: number) {
    this.currentVolume = Math.max(0, Math.min(1, vol));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.currentVolume, this.ctx.currentTime, 0.05);
    }
  }

  public setSound(sound: AmbienceSound) {
    if (sound === this.currentSound && this.activeNodes.length > 0) return;
    this.stopNodes();
    this.currentSound = sound;
    if (sound === "off") return;

    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain) return;

    this.masterGain.gain.setValueAtTime(this.currentVolume, ctx.currentTime);

    if (sound === "rain") {
      const src = ctx.createBufferSource();
      src.buffer = this.createNoiseBuffer(ctx, "pink", 5);
      src.loop = true;

      const bandpass = ctx.createBiquadFilter();
      bandpass.type = "bandpass";
      bandpass.frequency.value = 1100;
      bandpass.Q.value = 0.45;

      const highshelf = ctx.createBiquadFilter();
      highshelf.type = "lowpass";
      highshelf.frequency.value = 3400;

      const lfo = ctx.createOscillator();
      lfo.frequency.value = 0.12;
      const lfoGain = ctx.createGain();
      lfoGain.gain.value = 260;
      lfo.connect(lfoGain);
      lfoGain.connect(bandpass.frequency);

      src.connect(bandpass);
      bandpass.connect(highshelf);
      highshelf.connect(this.masterGain);

      src.start();
      lfo.start();
      this.activeNodes.push(src, bandpass, highshelf, lfo, lfoGain);
    } else if (sound === "fireplace") {
      const rumble = ctx.createBufferSource();
      rumble.buffer = this.createNoiseBuffer(ctx, "brown", 4);
      rumble.loop = true;

      const lowpass = ctx.createBiquadFilter();
      lowpass.type = "lowpass";
      lowpass.frequency.value = 320;

      const rumbleGain = ctx.createGain();
      rumbleGain.gain.value = 0.85;

      rumble.connect(lowpass);
      lowpass.connect(rumbleGain);
      rumbleGain.connect(this.masterGain);
      rumble.start();
      this.activeNodes.push(rumble, lowpass, rumbleGain);

      // Stochastic fire crackles
      const crackleTimer = setInterval(() => {
        if (!this.ctx || !this.masterGain || this.currentSound !== "fireplace") return;
        if (Math.random() > 0.55) return;
        const len = Math.floor(this.ctx.sampleRate * 0.025);
        const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
        const ch = buf.getChannelData(0);
        for (let i = 0; i < len; i++) {
          ch[i] = (Math.random() * 2 - 1) * Math.exp(-i / (len * 0.25));
        }
        const pop = this.ctx.createBufferSource();
        pop.buffer = buf;
        const hp = this.ctx.createBiquadFilter();
        hp.type = "bandpass";
        hp.frequency.value = 1800 + Math.random() * 2200;
        const g = this.ctx.createGain();
        g.gain.value = 0.12 + Math.random() * 0.22;
        pop.connect(hp);
        hp.connect(g);
        g.connect(this.masterGain);
        pop.start();
      }, 140);
      this.timers.push(crackleTimer);
    } else if (sound === "library") {
      const src = ctx.createBufferSource();
      src.buffer = this.createNoiseBuffer(ctx, "brown", 5);
      src.loop = true;

      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = 520;

      const g = ctx.createGain();
      g.gain.value = 0.65;

      src.connect(lp);
      lp.connect(g);
      g.connect(this.masterGain);
      src.start();
      this.activeNodes.push(src, lp, g);
    } else if (sound === "train") {
      const bed = ctx.createBufferSource();
      bed.buffer = this.createNoiseBuffer(ctx, "brown", 4);
      bed.loop = true;

      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = 260;

      const bedGain = ctx.createGain();
      bedGain.gain.value = 0.75;

      bed.connect(lp);
      lp.connect(bedGain);
      bedGain.connect(this.masterGain);
      bed.start();
      this.activeNodes.push(bed, lp, bedGain);

      // Rhythmic rail track "da-dum ... da-dum"
      let step = 0;
      const clackTimer = setInterval(() => {
        if (!this.ctx || !this.masterGain || this.currentSound !== "train") return;
        const beat = step % 4;
        step++;
        if (beat !== 0 && beat !== 1) return;
        const len = Math.floor(this.ctx.sampleRate * 0.04);
        const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
        const ch = buf.getChannelData(0);
        for (let i = 0; i < len; i++) {
          ch[i] = (Math.random() * 2 - 1) * Math.exp(-i / (len * 0.3));
        }
        const thump = this.ctx.createBufferSource();
        thump.buffer = buf;
        const filt = this.ctx.createBiquadFilter();
        filt.type = "lowpass";
        filt.frequency.value = 220;
        const g = this.ctx.createGain();
        g.gain.value = beat === 0 ? 0.35 : 0.25;
        thump.connect(filt);
        filt.connect(g);
        g.connect(this.masterGain);
        thump.start();
      }, 240);
      this.timers.push(clackTimer);
    }
  }

  public fadeOut(durationSec = 6) {
    if (!this.ctx || !this.masterGain || this.currentSound === "off") return;
    this.masterGain.gain.cancelScheduledValues(this.ctx.currentTime);
    this.masterGain.gain.setValueAtTime(this.masterGain.gain.value, this.ctx.currentTime);
    this.masterGain.gain.linearRampToValueAtTime(0, this.ctx.currentTime + durationSec);
  }

  public destroy() {
    this.stopNodes();
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
      this.masterGain = null;
    }
  }
}
