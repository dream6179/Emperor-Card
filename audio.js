/**
 * 《皇帝牌》Web Audio API 音訊引擎模組 (audio.js)
 *
 * BGM 外部音檔播放架構：
 * - 透過 fetch + decodeAudioData + AudioBufferSourceNode 搭配獨立 bgmGainNode
 *   播放 assets/bgm_lobby.mp3（首頁／等待室）與 assets/bgm_battle.mp3（對戰中），
 *   確保 iOS Safari 上的 BGM 音量滑桿可即時控制音量。
 * - 曲目切換時以 linearRampToValueAtTime 執行 0.6 秒平滑淡出／淡入，避免爆音。
 * - 決勝局（第 10～12 局）將 bgm_battle 的 playbackRate 平滑拉高至 1.06，結束或回首頁恢復 1.0。
 * - 首次使用者互動後才非同步載入音檔；若載入／解碼失敗則自動無痛降級為純程式合成低音脈動。
 *
 * SFX 合成音效（完整保留）：
 * - select、lock、tick（心跳倒數）、flip、draw、swap、win_normal、win_slave、lose
 * - 音量設定即時同步寫入 localStorage (key: emperor_card_settings)
 */

(function (global) {
  'use strict';

  const STORAGE_KEY = 'emperor_card_settings';
  const DEFAULT_SETTINGS = {
    bgmVolume: 0.45,
    sfxVolume: 0.75,
  };

  const BGM_TRACKS = {
    lobby: './assets/bgm_lobby.mp3',
    battle: './assets/bgm_battle.mp3',
  };

  const BGM_FADE_SEC = 0.6;
  const BGM_NORMAL_RATE = 1.0;
  const BGM_URGENT_RATE = 1.06;
  const RATE_RAMP_SEC = 0.6;
  const FALLBACK_SYNTH_ATTENUATION = 0.28;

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

  /**
   * 同時相容新版 Promise 與舊版 iOS Safari Callback 介面的 decodeAudioData
   */
  function decodeAudioDataCompat(ctx, arrayBuffer) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        fn(arg);
      };
      try {
        const ret = ctx.decodeAudioData(
          arrayBuffer,
          (decoded) => done(resolve, decoded),
          (err) => done(reject, err || new Error('decodeAudioData failed'))
        );
        if (ret && typeof ret.then === 'function') {
          ret.then(
            (decoded) => done(resolve, decoded),
            (err) => done(reject, err)
          );
        }
      } catch (err) {
        done(reject, err);
      }
    });
  }

  /**
   * 自動偵測解碼後 AudioBuffer 的首尾靜音邊界，
   * 移除 MP3 編碼開頭空白與結尾靜音，實現無縫循環播放。
   */
  function detectLoopBounds(audioBuffer, threshold = 0.002) {
    if (
      !audioBuffer ||
      typeof audioBuffer.getChannelData !== 'function' ||
      !audioBuffer.sampleRate ||
      !audioBuffer.length
    ) {
      return null;
    }

    const channels = Math.max(1, audioBuffer.numberOfChannels || 1);
    const channelData = [];
    for (let c = 0; c < channels; c++) {
      channelData.push(audioBuffer.getChannelData(c));
    }

    const len = audioBuffer.length;
    const sr = audioBuffer.sampleRate;

    let first = 0;
    while (first < len) {
      let peak = 0;
      for (let c = 0; c < channels; c++) {
        const v = Math.abs(channelData[c][first]);
        if (v > peak) peak = v;
      }
      if (peak >= threshold) break;
      first++;
    }

    let last = len - 1;
    while (last > first) {
      let peak = 0;
      for (let c = 0; c < channels; c++) {
        const v = Math.abs(channelData[c][last]);
        if (v > peak) peak = v;
      }
      if (peak >= threshold) break;
      last--;
    }

    const start = first / sr;
    const end = Math.min(audioBuffer.duration, (last + 1) / sr);
    if (end - start < 1.0) {
      return { start: 0, end: audioBuffer.duration };
    }
    return { start, end };
  }

  class SoundEngine {
    constructor() {
      this.settings = loadSettings();
      this.ctx = null;
      this.masterGain = null;
      this.bgmGainNode = null;
      this.sfxGain = null;

      // BGM state
      this.unlocked = false;
      this.hasUserInteracted = false;
      this.bgmRunning = false;
      this.desiredTrack = null; // 'lobby' | 'battle' | null
      this.urgentMode = false;
      this.switchSeq = 0;

      // Active BGM voice: { type: 'buffer'|'synth', trackName, fadeGain, source?, cleanup }
      this.activeBgm = null;

      // Lazy-loaded decoded AudioBuffer cache & silence-trimmed loop bounds
      this.buffers = Object.create(null);
      this.loopBounds = Object.create(null);
      this.loadingPromises = Object.create(null);
      this.failedTracks = new Set();
      this._iosHardwareUnlocked = false;
    }

    _configureIosAudioSession() {
      // iOS 17+ Safari：將 audioSession 設為 playback，避免實體靜音鍵把 Web Audio BGM 靜音
      try {
        if (global.navigator && global.navigator.audioSession) {
          global.navigator.audioSession.type = 'playback';
        }
      } catch (_) {}
    }

    ensureContext() {
      this._configureIosAudioSession();

      if (this.ctx) {
        if (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted') {
          this.ctx.resume().catch(() => {});
        }
        return this.ctx;
      }

      const AudioCtx = global.AudioContext || global.webkitAudioContext;
      if (!AudioCtx) return null;

      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.setValueAtTime(1.0, this.ctx.currentTime);
      this.masterGain.connect(this.ctx.destination);

      // 獨立 bgmGainNode：確保 iOS Safari 上的音量滑桿完全受 Web Audio 控制
      this.bgmGainNode = this.ctx.createGain();
      this.bgmGainNode.gain.setValueAtTime(this.settings.bgmVolume, this.ctx.currentTime);
      this.bgmGainNode.connect(this.masterGain);

      this.sfxGain = this.ctx.createGain();
      this.sfxGain.gain.setValueAtTime(this.settings.sfxVolume, this.ctx.currentTime);
      this.sfxGain.connect(this.masterGain);

      this.unlocked = true;
      return this.ctx;
    }

    /**
     * 專為 iOS Safari 設計的同步硬體音訊解鎖（不主動開始播放任何 BGM）：
     * 必須於使用者手勢同步呼叫堆疊內播放 1-sample 靜音緩衝並啟動 playback 音訊會話，
     * 否則後續非同步 fetch + decodeAudioData 完成時 iOS 會維持靜音。
     */
    prepareIosAudio() {
      this._configureIosAudioSession();
      const ctx = this.ensureContext();
      if (!ctx) return;

      if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
        ctx.resume().catch(() => {});
      }

      // 同步觸發 1-sample 靜音 AudioBufferSourceNode，立即喚醒 WebKit 音訊管線
      try {
        const silentBuf = ctx.createBuffer(1, 1, 22050);
        const src = ctx.createBufferSource();
        src.buffer = silentBuf;
        src.connect(ctx.destination);
        src.start(0);
      } catch (_) {}

      // 舊版 iOS Safari (<17) 靜音鍵相容：首次手勢時播放極短靜音 WAV 切換硬體播放通道
      if (!this._iosHardwareUnlocked) {
        this._iosHardwareUnlocked = true;
        try {
          if (typeof global.Audio === 'function') {
            const silentWav =
              'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
            const tag = new global.Audio(silentWav);
            tag.playsInline = true;
            tag.setAttribute?.('playsinline', '');
            tag.volume = 0.001;
            const p = tag.play();
            if (p && typeof p.catch === 'function') p.catch(() => {});
          }
        } catch (_) {}
      }
    }

    /**
     * 於首次使用者互動時呼叫：解鎖 AudioContext 並開始非同步背景載入音檔
     */
    unlock() {
      this.hasUserInteracted = true;
      this.prepareIosAudio();

      // 若已預定要播某首 BGM 但先前尚未解鎖，現在立即啟動
      if (this.bgmRunning && this.desiredTrack && !this.activeBgm && !this.loadingPromises[this.desiredTrack]) {
        this._transitionToTrack(this.desiredTrack);
      }
    }

    getSettings() {
      return { ...this.settings };
    }

    setBgmVolume(vol) {
      this.settings.bgmVolume = clamp01(vol, DEFAULT_SETTINGS.bgmVolume);
      saveSettings(this.settings);
      if (this.bgmGainNode && this.ctx) {
        const now = this.ctx.currentTime;
        this.bgmGainNode.gain.cancelScheduledValues(now);
        this.bgmGainNode.gain.setValueAtTime(this.bgmGainNode.gain.value, now);
        this.bgmGainNode.gain.linearRampToValueAtTime(this.settings.bgmVolume, now + 0.04);
      }
    }

    setSfxVolume(vol) {
      this.settings.sfxVolume = clamp01(vol, DEFAULT_SETTINGS.sfxVolume);
      saveSettings(this.settings);
      if (this.sfxGain && this.ctx) {
        const now = this.ctx.currentTime;
        this.sfxGain.gain.cancelScheduledValues(now);
        this.sfxGain.gain.setValueAtTime(this.sfxGain.gain.value, now);
        this.sfxGain.gain.linearRampToValueAtTime(this.settings.sfxVolume, now + 0.03);
      }
    }

    /**
     * 播放或平滑切換 BGM 曲目 ('lobby' | 'battle')
     */
    playBgm(trackName = 'lobby') {
      const normalized = BGM_TRACKS[trackName] ? trackName : 'lobby';
      this.bgmRunning = true;

      // 離開對戰曲時自動重置加速旗標
      if (normalized !== 'battle') {
        this.urgentMode = false;
      }

      // 若同一首曲目已在播放中或載入切換中，不重複觸發
      if (
        this.desiredTrack === normalized &&
        ((this.activeBgm && this.activeBgm.trackName === normalized) || this.loadingPromises[normalized])
      ) {
        return;
      }

      this.desiredTrack = normalized;

      if (!this.hasUserInteracted) {
        // 等待首次使用者互動後再解鎖並載入音檔
        return;
      }

      const ctx = this.ensureContext();
      if (!ctx) return;

      this._transitionToTrack(normalized);
    }

    /**
     * 向下相容別名（預設進入對戰時呼叫 startBgm）
     */
    startBgm(trackName = 'battle') {
      this.playBgm(trackName);
    }

    /**
     * 停止 BGM（以 0.6 秒淡出並重置播放速率為 1.0）
     */
    stopBgm() {
      this.bgmRunning = false;
      this.desiredTrack = null;
      this.urgentMode = false;
      this.switchSeq += 1;

      if (this.activeBgm) {
        const outgoing = this.activeBgm;
        this.activeBgm = null;
        this._fadeOutVoice(outgoing, BGM_FADE_SEC);
      }
    }

    /**
     * 決勝局動態加速控制：
     * - 第 10～12 局傳入 true -> 平滑拉高 bgm_battle playbackRate 至 1.06
     * - 結束、回首頁或非決勝局傳入 false -> 平滑恢復 1.0
     */
    setBgmUrgent(isUrgent) {
      const nextUrgent = Boolean(isUrgent);
      this.urgentMode = nextUrgent;

      if (!this.ctx || !this.activeBgm) return;

      const targetRate =
        this.activeBgm.trackName === 'battle' && nextUrgent
          ? BGM_URGENT_RATE
          : BGM_NORMAL_RATE;

      if (this.activeBgm.type === 'buffer' && this.activeBgm.source) {
        const now = this.ctx.currentTime;
        const rateParam = this.activeBgm.source.playbackRate;
        rateParam.cancelScheduledValues(now);
        rateParam.setValueAtTime(rateParam.value, now);
        rateParam.linearRampToValueAtTime(targetRate, now + RATE_RAMP_SEC);
      } else if (this.activeBgm.type === 'synth' && typeof this.activeBgm.setUrgent === 'function') {
        this.activeBgm.setUrgent(this.activeBgm.trackName === 'battle' && nextUrgent);
      }
    }

    /**
     * 首次互動後非同步載入並解碼音檔；失敗時回傳 null 觸發靜默降級
     */
    async _loadTrackBuffer(trackName) {
      if (this.buffers[trackName]) {
        return this.buffers[trackName];
      }
      if (this.failedTracks.has(trackName)) {
        return null;
      }
      if (this.loadingPromises[trackName]) {
        return this.loadingPromises[trackName];
      }

      const url = BGM_TRACKS[trackName];
      if (!url || typeof fetch !== 'function') {
        this.failedTracks.add(trackName);
        return null;
      }

      const loadPromise = (async () => {
        try {
          const resp = await fetch(url, { cache: 'default' });
          if (!resp.ok) {
            throw new Error(`HTTP ${resp.status}`);
          }
          const arrayBuffer = await resp.arrayBuffer();
          const ctx = this.ensureContext();
          if (!ctx) return null;
          const audioBuffer = await decodeAudioDataCompat(ctx, arrayBuffer);
          this.buffers[trackName] = audioBuffer;
          this.loopBounds[trackName] = detectLoopBounds(audioBuffer);
          return audioBuffer;
        } catch (_) {
          // 網路異常、檔案不存在或解碼失敗：靜默標記並降級為合成低音脈動
          this.failedTracks.add(trackName);
          return null;
        } finally {
          delete this.loadingPromises[trackName];
        }
      })();

      this.loadingPromises[trackName] = loadPromise;
      return loadPromise;
    }

    async _transitionToTrack(trackName) {
      const seq = ++this.switchSeq;
      const buffer = await this._loadTrackBuffer(trackName);

      // 若載入期間玩家已切換畫面或停止 BGM，忽略過期回調
      if (seq !== this.switchSeq || !this.bgmRunning || this.desiredTrack !== trackName) {
        return;
      }

      const ctx = this.ensureContext();
      if (!ctx) return;

      if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
        try {
          await ctx.resume();
        } catch (_) {}
      }

      // 再次確認等待 resume 期間並未切換曲目或停止
      if (seq !== this.switchSeq || !this.bgmRunning || this.desiredTrack !== trackName) {
        return;
      }

      const outgoing = this.activeBgm;
      let incoming;

      if (buffer) {
        incoming = this._createBufferVoice(trackName, buffer);
      } else {
        // 無痛降級：若目前已經是合成低音脈動，平滑交叉淡入
        incoming = this._createFallbackSynthVoice(trackName);
      }

      this.activeBgm = incoming;

      if (outgoing) {
        this._fadeOutVoice(outgoing, BGM_FADE_SEC);
      }

      // 預先於背景非同步預載另一首曲目（首次使用者互動後才發生）
      const otherTrack = trackName === 'lobby' ? 'battle' : 'lobby';
      if (!this.buffers[otherTrack] && !this.failedTracks.has(otherTrack) && !this.loadingPromises[otherTrack]) {
        this._loadTrackBuffer(otherTrack).catch(() => {});
      }
    }

    _createBufferVoice(trackName, buffer) {
      const ctx = this.ctx;
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      const now = ctx.currentTime;

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;

      const bounds = this.loopBounds[trackName];
      if (bounds) {
        source.loopStart = bounds.start;
        source.loopEnd = bounds.end;
      }

      const initialRate =
        trackName === 'battle' && this.urgentMode ? BGM_URGENT_RATE : BGM_NORMAL_RATE;
      source.playbackRate.setValueAtTime(initialRate, now);

      const fadeGain = ctx.createGain();
      fadeGain.gain.setValueAtTime(0.0, now);
      fadeGain.gain.linearRampToValueAtTime(1.0, now + BGM_FADE_SEC);

      source.connect(fadeGain);
      fadeGain.connect(this.bgmGainNode);
      source.start(now, bounds ? bounds.start : 0);

      return {
        type: 'buffer',
        trackName,
        source,
        fadeGain,
        loopBounds: bounds || null,
        cleanup() {
          try {
            source.stop();
          } catch (_) {}
          try {
            source.disconnect();
            fadeGain.disconnect();
          } catch (_) {}
        },
      };
    }

    /**
     * 降級方案：保留原本的程式合成低音懸疑 Drone + 濾波脈動
     */
    _createFallbackSynthVoice(trackName) {
      const ctx = this.ctx;
      const now = ctx.currentTime;
      let urgent = trackName === 'battle' && this.urgentMode;
      let active = true;

      const fadeGain = ctx.createGain();
      fadeGain.gain.setValueAtTime(0.0, now);
      fadeGain.gain.linearRampToValueAtTime(1.0, now + BGM_FADE_SEC);
      fadeGain.connect(this.bgmGainNode);

      const synthBus = ctx.createGain();
      synthBus.gain.setValueAtTime(FALLBACK_SYNTH_ATTENUATION, now);
      synthBus.connect(fadeGain);

      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(trackName === 'battle' ? 175 : 135, now);
      filter.Q.setValueAtTime(3.2, now);
      filter.connect(synthBus);

      const osc1 = ctx.createOscillator();
      osc1.type = 'sawtooth';
      osc1.frequency.setValueAtTime(trackName === 'battle' ? 46.25 : 41.2, now); // F#1 / E1

      const osc2 = ctx.createOscillator();
      osc2.type = 'triangle';
      osc2.frequency.setValueAtTime(trackName === 'battle' ? 69.3 : 61.74, now); // C#2 / B1

      const osc1Gain = ctx.createGain();
      osc1Gain.gain.setValueAtTime(0.42, now);
      const osc2Gain = ctx.createGain();
      osc2Gain.gain.setValueAtTime(0.34, now);

      const lfo = ctx.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.setValueAtTime(trackName === 'battle' ? 0.16 : 0.1, now);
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

      let pulseTimer = null;
      const schedulePulse = () => {
        if (!active) return;
        const intervalMs = trackName === 'battle' ? (urgent ? 1850 : 2200) : 2800;
        pulseTimer = setTimeout(() => {
          if (!active) return;
          if (this.ctx && this.ctx.state === 'running' && this.settings.bgmVolume > 0.001) {
            const t = this.ctx.currentTime;
            const pulseOsc = this.ctx.createOscillator();
            const pulseGain = this.ctx.createGain();
            pulseOsc.type = 'sine';
            pulseOsc.frequency.setValueAtTime(trackName === 'battle' ? 92.5 : 82.4, t);
            pulseOsc.frequency.exponentialRampToValueAtTime(46.25, t + 0.55);

            pulseGain.gain.setValueAtTime(0.0001, t);
            pulseGain.gain.linearRampToValueAtTime(0.32, t + 0.04);
            pulseGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.65);

            pulseOsc.connect(pulseGain);
            pulseGain.connect(synthBus);
            pulseOsc.start(t);
            pulseOsc.stop(t + 0.68);
          }
          schedulePulse();
        }, intervalMs);
      };
      schedulePulse();

      return {
        type: 'synth',
        trackName,
        fadeGain,
        setUrgent(flag) {
          urgent = Boolean(flag);
          if (active && ctx) {
            const t = ctx.currentTime;
            lfo.frequency.setTargetAtTime(urgent ? 0.24 : 0.16, t, 0.2);
          }
        },
        cleanup() {
          active = false;
          if (pulseTimer) {
            clearTimeout(pulseTimer);
            pulseTimer = null;
          }
          try {
            osc1.stop();
            osc2.stop();
            lfo.stop();
          } catch (_) {}
          try {
            osc1.disconnect();
            osc2.disconnect();
            lfo.disconnect();
            filter.disconnect();
            synthBus.disconnect();
            fadeGain.disconnect();
          } catch (_) {}
        },
      };
    }

    _fadeOutVoice(voice, fadeSec) {
      if (!voice) return;
      if (this.ctx && voice.fadeGain) {
        const now = this.ctx.currentTime;
        const g = voice.fadeGain.gain;
        g.cancelScheduledValues(now);
        g.setValueAtTime(g.value, now);
        g.linearRampToValueAtTime(0.0, now + fadeSec);
        setTimeout(() => voice.cleanup(), Math.ceil((fadeSec + 0.08) * 1000));
      } else {
        voice.cleanup();
      }
    }

    // ==================== SFX 合成音效（完整保留） ====================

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
