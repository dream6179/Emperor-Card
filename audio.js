/**
 * 《皇帝牌》Web Audio API 純程式合成音效與懸疑 BGM 模組 (audio.js)
 *
 * 零外部音訊檔依賴：
 * - 低頻懸疑審訊室 BGM（深沉無人聲 Drone + 微弱濾波脈衝）
 * - SFX：select、lock、tick（心跳倒數）、flip、draw、swap、win_normal、win_slave、lose
 * - 音量設定即時同步寫入 localStorage (key: emperor_card_settings)
 */

(function (global) {
  'use strict';

  const STORAGE_KEY = 'emperor_card_settings';
  const DEFAULT_SETTINGS = {
    bgmVolume: 0.45,
    sfxVolume: 0.75,
  };

  function clamp01(v, fallback) {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(1, n));
  }

  function loadSettings() {
    try {
      const raw = global.localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULT_SETTINGS };
      const parsed = JSON.parse(raw);
      return {
        bgmVolume: clamp01(parsed.bgmVolume, DEFAULT_SETTINGS.bgmVolume),
        sfxVolume: clamp01(parsed.sfxVolume, DEFAULT_SETTINGS.sfxVolume),
      };
    } catch (_) {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function saveSettings(settings) {
    try {
      const existing = JSON.parse(global.localStorage.getItem(STORAGE_KEY) || '{}');
      global.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          ...existing,
          bgmVolume: settings.bgmVolume,
          sfxVolume: settings.sfxVolume,
        })
      );
    } catch (_) {
      // Ignore storage quota / private mode errors
    }
  }

  class SoundEngine {
    constructor() {
      this.settings = loadSettings();
      this.ctx = null;
      this.masterGain = null;
      this.bgmGain = null;
      this.sfxGain = null;
      this.bgmNodes = null;
      this.bgmRunning = false;
      this.bgmPulseTimer = null;
      this.unlocked = false;
    }

    ensureContext() {
      if (this.ctx) {
        if (this.ctx.state === 'suspended') {
          this.ctx.resume().catch(() => {});
        }
        return this.ctx;
      }

      const AudioCtx = global.AudioContext || global.webkitAudioContext;
      if (!AudioCtx) return null;

      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = 1.0;
      this.masterGain.connect(this.ctx.destination);

      this.bgmGain = this.ctx.createGain();
      this.bgmGain.gain.value = this.settings.bgmVolume * 0.28;
      this.bgmGain.connect(this.masterGain);

      this.sfxGain = this.ctx.createGain();
      this.sfxGain.gain.value = this.settings.sfxVolume;
      this.sfxGain.connect(this.masterGain);

      this.unlocked = true;
      return this.ctx;
    }

    unlock() {
      const ctx = this.ensureContext();
      if (ctx && ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      if (this.bgmRunning && !this.bgmNodes) {
        this._createBgmGraph();
      }
    }

    getSettings() {
      return { ...this.settings };
    }

    setBgmVolume(vol) {
      this.settings.bgmVolume = clamp01(vol, DEFAULT_SETTINGS.bgmVolume);
      saveSettings(this.settings);
      if (this.bgmGain && this.ctx) {
        this.bgmGain.gain.setTargetAtTime(this.settings.bgmVolume * 0.28, this.ctx.currentTime, 0.06);
      }
    }

    setSfxVolume(vol) {
      this.settings.sfxVolume = clamp01(vol, DEFAULT_SETTINGS.sfxVolume);
      saveSettings(this.settings);
      if (this.sfxGain && this.ctx) {
        this.sfxGain.gain.setTargetAtTime(this.settings.sfxVolume, this.ctx.currentTime, 0.03);
      }
    }

    startBgm() {
      this.bgmRunning = true;
      const ctx = this.ensureContext();
      if (!ctx) return;
      if (!this.bgmNodes) {
        this._createBgmGraph();
      }
    }

    stopBgm() {
      this.bgmRunning = false;
      if (this.bgmPulseTimer) {
        clearInterval(this.bgmPulseTimer);
        this.bgmPulseTimer = null;
      }
      if (this.bgmNodes) {
        try {
          this.bgmNodes.osc1.stop();
          this.bgmNodes.osc2.stop();
          this.bgmNodes.lfo.stop();
        } catch (_) {}
        this.bgmNodes = null;
      }
    }

    _createBgmGraph() {
      if (!this.ctx || this.bgmNodes) return;
      const ctx = this.ctx;
      const now = ctx.currentTime;

      // Dark interrogation-room drone: low D1 (36.7Hz) + detuned fifth/tritone tension
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(165, now);
      filter.Q.setValueAtTime(3.2, now);
      filter.connect(this.bgmGain);

      const osc1 = ctx.createOscillator();
      osc1.type = 'sawtooth';
      osc1.frequency.setValueAtTime(46.25, now); // F#1

      const osc2 = ctx.createOscillator();
      osc2.type = 'triangle';
      osc2.frequency.setValueAtTime(69.3, now); // C#2

      const osc1Gain = ctx.createGain();
      osc1Gain.gain.value = 0.42;
      const osc2Gain = ctx.createGain();
      osc2Gain.gain.value = 0.34;

      // Slow filter breathing LFO
      const lfo = ctx.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.setValueAtTime(0.14, now);
      const lfoGain = ctx.createGain();
      lfoGain.gain.setValueAtTime(55, now);
      lfo.connect(lfoGain);
      lfoGain.connect(filter.frequency);

      osc1.connect(osc1Gain);
      osc2.connect(osc2Gain);
      osc1Gain.connect(filter);
      osc2Gain.connect(filter);

      osc1.start(now);
      osc2.start(now);
      lfo.start(now);

      this.bgmNodes = { osc1, osc2, lfo, filter };

      // Subtle low atmospheric pulse every 2.4s
      this.bgmPulseTimer = setInterval(() => {
        if (!this.bgmRunning || !this.ctx || this.ctx.state !== 'running' || this.settings.bgmVolume <= 0.001) {
          return;
        }
        const t = this.ctx.currentTime;
        const pulseOsc = this.ctx.createOscillator();
        const pulseGain = this.ctx.createGain();
        pulseOsc.type = 'sine';
        pulseOsc.frequency.setValueAtTime(92.5, t);
        pulseOsc.frequency.exponentialRampToValueAtTime(46.25, t + 0.55);

        pulseGain.gain.setValueAtTime(0.0001, t);
        pulseGain.gain.linearRampToValueAtTime(0.32, t + 0.04);
        pulseGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.65);

        pulseOsc.connect(pulseGain);
        pulseGain.connect(this.bgmGain);
        pulseOsc.start(t);
        pulseOsc.stop(t + 0.68);
      }, 2400);
    }

    _createNoiseBuffer(durationSec) {
      const ctx = this.ctx;
      const length = Math.max(1, Math.floor(ctx.sampleRate * durationSec));
      const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < length; i++) {
        data[i] = Math.random() * 2 - 1;
      }
      return buffer;
    }

    play(name) {
      if (this.settings.sfxVolume <= 0.001) return;
      const ctx = this.ensureContext();
      if (!ctx) return;

      const t = ctx.currentTime;
      switch (name) {
        case 'select':
          this._playSelect(t);
          break;
        case 'lock':
          this._playLock(t);
          break;
        case 'tick':
          this._playTick(t);
          break;
        case 'flip':
          this._playFlip(t);
          break;
        case 'draw':
          this._playDraw(t);
          break;
        case 'swap':
          this._playSwap(t);
          break;
        case 'win_normal':
          this._playWinNormal(t);
          break;
        case 'win_slave':
          this._playWinSlave(t);
          break;
        case 'lose':
          this._playLose(t);
          break;
        default:
          break;
      }
    }

    _playSelect(t) {
      const ctx = this.ctx;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(520, t);
      osc.frequency.exponentialRampToValueAtTime(840, t + 0.055);

      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(0.18, t + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.075);

      osc.connect(gain);
      gain.connect(this.sfxGain);
      osc.start(t);
      osc.stop(t + 0.08);
    }

    _playLock(t) {
      const ctx = this.ctx;
      // Heavy card thump
      const thump = ctx.createOscillator();
      const thumpGain = ctx.createGain();
      thump.type = 'sine';
      thump.frequency.setValueAtTime(175, t);
      thump.frequency.exponentialRampToValueAtTime(48, t + 0.14);

      thumpGain.gain.setValueAtTime(0.001, t);
      thumpGain.gain.linearRampToValueAtTime(0.45, t + 0.008);
      thumpGain.gain.exponentialRampToValueAtTime(0.001, t + 0.16);

      thump.connect(thumpGain);
      thumpGain.connect(this.sfxGain);
      thump.start(t);
      thump.stop(t + 0.17);

      // Crisp mechanical latch click
      const click = ctx.createOscillator();
      const clickGain = ctx.createGain();
      click.type = 'square';
      click.frequency.setValueAtTime(1180, t + 0.02);
      click.frequency.exponentialRampToValueAtTime(420, t + 0.06);

      clickGain.gain.setValueAtTime(0.001, t + 0.02);
      clickGain.gain.linearRampToValueAtTime(0.11, t + 0.025);
      clickGain.gain.exponentialRampToValueAtTime(0.001, t + 0.065);

      click.connect(clickGain);
      clickGain.connect(this.sfxGain);
      click.start(t + 0.02);
      click.stop(t + 0.07);
    }

    _playTick(t) {
      const ctx = this.ctx;
      // Double heartbeat lub-dub + sharp clock tick for final 5 seconds
      const beats = [
        { offset: 0, freqStart: 96, freqEnd: 42, amp: 0.44, dur: 0.14 },
        { offset: 0.16, freqStart: 82, freqEnd: 38, amp: 0.30, dur: 0.12 },
      ];
      for (const b of beats) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(b.freqStart, t + b.offset);
        osc.frequency.exponentialRampToValueAtTime(b.freqEnd, t + b.offset + b.dur);

        gain.gain.setValueAtTime(0.001, t + b.offset);
        gain.gain.linearRampToValueAtTime(b.amp, t + b.offset + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.001, t + b.offset + b.dur);

        osc.connect(gain);
        gain.connect(this.sfxGain);
        osc.start(t + b.offset);
        osc.stop(t + b.offset + b.dur + 0.02);
      }

      // Subtle metallic stopwatch tick
      const tick = ctx.createOscillator();
      const tickGain = ctx.createGain();
      tick.type = 'triangle';
      tick.frequency.setValueAtTime(1600, t);
      tickGain.gain.setValueAtTime(0.08, t);
      tickGain.gain.exponentialRampToValueAtTime(0.001, t + 0.028);
      tick.connect(tickGain);
      tickGain.connect(this.sfxGain);
      tick.start(t);
      tick.stop(t + 0.032);
    }

    _playFlip(t) {
      const ctx = this.ctx;
      // Airy filtered noise swoosh
      const noise = ctx.createBufferSource();
      noise.buffer = this._createNoiseBuffer(0.18);

      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(750, t);
      filter.frequency.exponentialRampToValueAtTime(2400, t + 0.12);
      filter.Q.value = 1.6;

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(0.28, t + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.17);

      noise.connect(filter);
      filter.connect(gain);
      gain.connect(this.sfxGain);
      noise.start(t);
      noise.stop(t + 0.18);

      // Card snap
      const snap = ctx.createOscillator();
      const snapGain = ctx.createGain();
      snap.type = 'triangle';
      snap.frequency.setValueAtTime(340, t + 0.09);
      snap.frequency.exponentialRampToValueAtTime(130, t + 0.15);
      snapGain.gain.setValueAtTime(0.2, t + 0.09);
      snapGain.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
      snap.connect(snapGain);
      snapGain.connect(this.sfxGain);
      snap.start(t + 0.09);
      snap.stop(t + 0.17);
    }

    _playDraw(t) {
      const ctx = this.ctx;
      const notes = [392, 392];
      notes.forEach((freq, i) => {
        const start = t + i * 0.11;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, start);
        gain.gain.setValueAtTime(0.001, start);
        gain.gain.linearRampToValueAtTime(0.16, start + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.001, start + 0.12);
        osc.connect(gain);
        gain.connect(this.sfxGain);
        osc.start(start);
        osc.stop(start + 0.13);
      });
    }

    _playSwap(t) {
      const ctx = this.ctx;
      const notes = [293.66, 369.99, 440, 587.33];
      notes.forEach((freq, i) => {
        const start = t + i * 0.07;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, start);
        gain.gain.setValueAtTime(0.001, start);
        gain.gain.linearRampToValueAtTime(0.18, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, start + 0.25);
        osc.connect(gain);
        gain.connect(this.sfxGain);
        osc.start(start);
        osc.stop(start + 0.27);
      });
    }

    _playWinNormal(t) {
      const ctx = this.ctx;
      // Amber crystalline victory triad (D5 - F#5 - A5)
      const freqs = [587.33, 739.99, 880];
      freqs.forEach((freq, i) => {
        const start = t + i * 0.075;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, start);
        gain.gain.setValueAtTime(0.001, start);
        gain.gain.linearRampToValueAtTime(0.24, start + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.001, start + 0.42);
        osc.connect(gain);
        gain.connect(this.sfxGain);
        osc.start(start);
        osc.stop(start + 0.45);
      });
    }

    _playWinSlave(t) {
      const ctx = this.ctx;
      // Dramatic Slave Upset ("下剋上") sub impact + rising crimson fanfare
      const sub = ctx.createOscillator();
      const subGain = ctx.createGain();
      sub.type = 'sine';
      sub.frequency.setValueAtTime(140, t);
      sub.frequency.exponentialRampToValueAtTime(36, t + 0.42);
      subGain.gain.setValueAtTime(0.55, t);
      subGain.gain.exponentialRampToValueAtTime(0.001, t + 0.48);
      sub.connect(subGain);
      subGain.connect(this.sfxGain);
      sub.start(t);
      sub.stop(t + 0.5);

      const fanfare = [440, 554.37, 659.25, 880, 1108.73];
      fanfare.forEach((freq, i) => {
        const start = t + 0.05 + i * 0.07;
        const osc = ctx.createOscillator();
        const filter = ctx.createBiquadFilter();
        const gain = ctx.createGain();

        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(freq, start);
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(2800, start);

        gain.gain.setValueAtTime(0.001, start);
        gain.gain.linearRampToValueAtTime(0.22, start + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.001, start + 0.55);

        osc.connect(filter);
        filter.connect(gain);
        gain.connect(this.sfxGain);
        osc.start(start);
        osc.stop(start + 0.58);
      });
    }

    _playLose(t) {
      const ctx = this.ctx;
      // Dark descending dissonant impact
      const freqs = [246.94, 220, 164.81];
      freqs.forEach((freq, i) => {
        const start = t + i * 0.11;
        const osc = ctx.createOscillator();
        const filter = ctx.createBiquadFilter();
        const gain = ctx.createGain();

        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(freq, start);
        osc.frequency.exponentialRampToValueAtTime(freq * 0.92, start + 0.28);

        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(620, start);

        gain.gain.setValueAtTime(0.001, start);
        gain.gain.linearRampToValueAtTime(0.24, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, start + 0.35);

        osc.connect(filter);
        filter.connect(gain);
        gain.connect(this.sfxGain);
        osc.start(start);
        osc.stop(start + 0.38);
      });
    }
  }

  global.ECardAudio = new SoundEngine();
})(typeof window !== 'undefined' ? window : globalThis);
