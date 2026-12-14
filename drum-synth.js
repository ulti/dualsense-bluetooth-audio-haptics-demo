/**
 * @fileoverview Velocity-sensitive Web Audio drum synthesizer (Kick & Snare).
 *
 * Synthesizes punchy kick and snare hits into a provided Web Audio destination node
 * (the demo's shared master bus for DualSense audio, HD haptics, lights, and waterfall).
 */

export class DrumSynth {
  /**
   * @param {Object} options
   * @param {() => AudioContext} options.getAudioContext
   * @param {() => Promise<AudioNode | null> | AudioNode | null} [options.getOutputNode]
   */
  constructor({ getAudioContext, getOutputNode = null }) {
    this.getAudioContext = getAudioContext;
    this.getOutputNode = getOutputNode;
    /** @type {Set<AudioNode>} */
    this._activeNodes = new Set();
    this._stopEpoch = 0;
    this._noiseBuffer = null;
    this._noiseBufferContext = null;
    this._warmDriveCurve = this._createSoftClipCurve(2.2);
  }

  _createSoftClipCurve(amount) {
    const n = 256;
    const curve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i * 2) / (n - 1) - 1;
      curve[i] = Math.tanh(x * amount) / Math.tanh(amount);
    }
    return curve;
  }

  _getNoiseBuffer(audioContext) {
    if (this._noiseBuffer && this._noiseBufferContext === audioContext) {
      return this._noiseBuffer;
    }
    const sampleRate = audioContext.sampleRate;
    const length = Math.max(1, Math.round(sampleRate * 0.6));
    const buffer = audioContext.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    this._noiseBuffer = buffer;
    this._noiseBufferContext = audioContext;
    return buffer;
  }

  async _prepareContextAndOutput() {
    const audioContext = this.getAudioContext();
    if (!audioContext || audioContext.state === 'closed') return null;

    // Avoid queuing autoplay-blocked WebHID drum transients before the first user gesture
    if (
      audioContext.state === 'suspended' &&
      typeof navigator !== 'undefined' &&
      navigator.userActivation &&
      !navigator.userActivation.hasBeenActive
    ) {
      return null;
    }

    const stopEpoch = this._stopEpoch;
    const requestedAt = performance.now();

    if (audioContext.state === 'suspended') {
      try {
        await audioContext.resume();
      } catch (e) {
        return null;
      }
    }
    if (stopEpoch !== this._stopEpoch || audioContext.state !== 'running') return null;
    if (performance.now() - requestedAt > 150) return null;

    const outputNode = this.getOutputNode
      ? await this.getOutputNode()
      : audioContext.destination;
    if (!outputNode) return null;
    if (stopEpoch !== this._stopEpoch || audioContext.state !== 'running') return null;
    if (performance.now() - requestedAt > 150) return null;

    return { audioContext, outputNode };
  }

  /**
   * Trigger a punchy synthesized kick drum hit.
   * @param {number} [velocity=0.9] - Normalized hit velocity in (0, 1].
   */
  async triggerKick(velocity = 0.9) {
    try {
      const ready = await this._prepareContextAndOutput();
      if (!ready) return;
      const { audioContext, outputNode } = ready;

      const v = Math.max(0.15, Math.min(1, velocity));
      const now = audioContext.currentTime;
      const dur = 0.34;

      const masterGain = audioContext.createGain();
      masterGain.gain.setValueAtTime(0.95 * v, now);
      masterGain.connect(outputNode);
      this._activeNodes.add(masterGain);

      // Warm soft-clipper gives punchy harmonics for both DualSense speaker and HD haptics
      const shaper = audioContext.createWaveShaper();
      shaper.curve = this._warmDriveCurve;
      shaper.oversample = '2x';
      shaper.connect(masterGain);

      // 1. Sub-bass pitch-drop body
      const bodyOsc = audioContext.createOscillator();
      bodyOsc.type = 'sine';
      const startFreq = 148 + 42 * v;
      bodyOsc.frequency.setValueAtTime(startFreq, now);
      bodyOsc.frequency.exponentialRampToValueAtTime(56, now + 0.028);
      bodyOsc.frequency.exponentialRampToValueAtTime(42, now + 0.24);

      const bodyGain = audioContext.createGain();
      bodyGain.gain.setValueAtTime(0.0001, now);
      bodyGain.gain.linearRampToValueAtTime(1.0, now + 0.002);
      bodyGain.gain.exponentialRampToValueAtTime(0.32, now + 0.085);
      bodyGain.gain.exponentialRampToValueAtTime(0.0008, now + dur);

      bodyOsc.connect(bodyGain);
      bodyGain.connect(shaper);
      bodyOsc.start(now);
      bodyOsc.stop(now + dur + 0.01);

      // 2. Crisp beater click transient
      const clickOsc = audioContext.createOscillator();
      clickOsc.type = 'triangle';
      clickOsc.frequency.setValueAtTime(240 + 80 * v, now);
      clickOsc.frequency.exponentialRampToValueAtTime(75, now + 0.018);

      const clickGain = audioContext.createGain();
      clickGain.gain.setValueAtTime(0.45 * v, now);
      clickGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.02);

      clickOsc.connect(clickGain);
      clickGain.connect(masterGain);
      clickOsc.start(now);
      clickOsc.stop(now + 0.024);

      const noiseSrc = audioContext.createBufferSource();
      noiseSrc.buffer = this._getNoiseBuffer(audioContext);

      const clickFilter = audioContext.createBiquadFilter();
      clickFilter.type = 'bandpass';
      clickFilter.frequency.setValueAtTime(2400 + 800 * v, now);
      clickFilter.Q.setValueAtTime(1.4, now);

      const noiseGain = audioContext.createGain();
      noiseGain.gain.setValueAtTime(0.28 * v, now);
      noiseGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.014);

      noiseSrc.connect(clickFilter);
      clickFilter.connect(noiseGain);
      noiseGain.connect(masterGain);
      noiseSrc.start(now);
      noiseSrc.stop(now + 0.018);

      bodyOsc.onended = () => {
        this._activeNodes.delete(masterGain);
        try {
          masterGain.disconnect();
        } catch (e) {}
      };
    } catch {}
  }

  /**
   * Trigger a snappy synthesized acoustic/electronic snare drum hit.
   * @param {number} [velocity=0.9] - Normalized hit velocity in (0, 1].
   * @param {{ isRoll?: boolean, hand?: number }} [options]
   */
  async triggerSnare(velocity = 0.9, { isRoll = false, hand = 0 } = {}) {
    try {
      const ready = await this._prepareContextAndOutput();
      if (!ready) return;
      const { audioContext, outputNode } = ready;

      const v = Math.max(0.15, Math.min(1, velocity));
      const now = audioContext.currentTime;
      const wireDur = isRoll ? (0.085 + 0.045 * v) : (0.165 + 0.055 * v);
      const shellDur = isRoll ? 0.072 : 0.115;
      const handShift = isRoll ? (hand % 2 === 0 ? 1.0 : 0.965) : 1.0;

      const masterGain = audioContext.createGain();
      masterGain.gain.setValueAtTime((isRoll ? 0.72 : 0.85) * v, now);
      masterGain.connect(outputNode);
      this._activeNodes.add(masterGain);

      // 1. Snare wire rattle (high-passed & presence-shaped white noise)
      const wireNoise = audioContext.createBufferSource();
      const noiseBuf = this._getNoiseBuffer(audioContext);
      wireNoise.buffer = noiseBuf;
      const maxOffset = Math.max(0, noiseBuf.duration - wireDur - 0.02);
      const noiseOffset = maxOffset > 0 ? Math.random() * maxOffset : 0;

      const hp = audioContext.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.setValueAtTime(isRoll ? 1250 : 1050, now);

      const presence = audioContext.createBiquadFilter();
      presence.type = 'peaking';
      presence.frequency.setValueAtTime((3200 + 700 * v) * handShift, now);
      presence.Q.setValueAtTime(1.1, now);
      presence.gain.setValueAtTime(4.5, now);

      const wireGain = audioContext.createGain();
      wireGain.gain.setValueAtTime(0.0001, now);
      wireGain.gain.linearRampToValueAtTime(0.82, now + 0.0015);
      wireGain.gain.exponentialRampToValueAtTime(0.24, now + (isRoll ? 0.032 : 0.05));
      wireGain.gain.exponentialRampToValueAtTime(0.0008, now + wireDur);

      wireNoise.connect(hp);
      hp.connect(presence);
      presence.connect(wireGain);
      wireGain.connect(masterGain);
      wireNoise.start(now, noiseOffset, wireDur + 0.01);

      // 2. Drum shell body crack (pitched triangle + overtone sine)
      const shellOsc = audioContext.createOscillator();
      shellOsc.type = 'triangle';
      shellOsc.frequency.setValueAtTime((295 + 35 * v) * handShift, now);
      shellOsc.frequency.exponentialRampToValueAtTime(178 * handShift, now + 0.042);

      const shellGain = audioContext.createGain();
      shellGain.gain.setValueAtTime(0.0001, now);
      shellGain.gain.linearRampToValueAtTime(isRoll ? 0.58 : 0.72, now + 0.0015);
      shellGain.gain.exponentialRampToValueAtTime(0.0008, now + shellDur);

      shellOsc.connect(shellGain);
      shellGain.connect(masterGain);
      shellOsc.start(now);
      shellOsc.stop(now + shellDur + 0.01);

      const ringOsc = audioContext.createOscillator();
      ringOsc.type = 'sine';
      ringOsc.frequency.setValueAtTime(340 * handShift, now);
      ringOsc.frequency.exponentialRampToValueAtTime(252 * handShift, now + 0.035);

      const ringGain = audioContext.createGain();
      ringGain.gain.setValueAtTime((isRoll ? 0.18 : 0.26) * v, now);
      ringGain.gain.exponentialRampToValueAtTime(0.0008, now + (isRoll ? 0.055 : 0.08));

      ringOsc.connect(ringGain);
      ringGain.connect(masterGain);
      ringOsc.start(now);
      ringOsc.stop(now + (isRoll ? 0.065 : 0.09));

      wireNoise.onended = () => {
        this._activeNodes.delete(masterGain);
        try {
          masterGain.disconnect();
        } catch (e) {}
      };
    } catch {}
  }

  stopAll() {
    this._stopEpoch++;
    for (const node of this._activeNodes) {
      try {
        node.disconnect();
      } catch (e) {}
    }
    this._activeNodes.clear();
  }
}
