/**
 * @fileoverview Lightweight Web Audio acoustic-style piano synthesizer.
 *
 * Synthesizes polyphonic piano notes into a provided Web Audio destination node
 * (e.g. the demo's shared master bus for DualSense audio, haptics, and waterfall analysis).
 */

const INHARMONICITY_B = 0.00015;
const RELEASE_SEC = 0.095;

/**
 * Convert a MIDI note number to frequency in Hz (A4 = 69 -> 440 Hz).
 * @param {number} midi
 * @returns {number}
 */
export function midiToFreq(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export class PianoSynth {
  /**
   * @param {Object} options
   * @param {() => AudioContext} options.getAudioContext
   * @param {() => Promise<AudioNode | null> | AudioNode | null} [options.getOutputNode]
   */
  constructor({ getAudioContext, getOutputNode = null }) {
    this.getAudioContext = getAudioContext;
    this.getOutputNode = getOutputNode;
    /** @type {Map<number, { stop: (releaseSec?: number) => void }>} */
    this._activeVoices = new Map();
    /** @type {Map<number, number>} */
    this._noteTokens = new Map();
    this._stopEpoch = 0;
    this._hammerBuffer = null;
    this._hammerBufferContext = null;
  }

  _getHammerBuffer(audioContext) {
    if (this._hammerBuffer && this._hammerBufferContext === audioContext) {
      return this._hammerBuffer;
    }
    const sampleRate = audioContext.sampleRate;
    const length = Math.max(1, Math.round(sampleRate * 0.016));
    const buffer = audioContext.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      const env = Math.exp((-i / length) * 7);
      data[i] = (Math.random() * 2 - 1) * env;
    }
    this._hammerBuffer = buffer;
    this._hammerBufferContext = audioContext;
    return buffer;
  }

  /**
   * Play a synthesized piano note for the given MIDI key.
   * @param {number} midi - MIDI note number (e.g. 21..108).
   * @param {number} [velocity=0.85] - Normalized strike velocity in (0, 1].
   */
  async noteOn(midi, velocity = 0.85) {
    const audioContext = this.getAudioContext();
    if (!audioContext || audioContext.state === 'closed') return;
    const stopEpoch = this._stopEpoch;
    const noteToken = (this._noteTokens.get(midi) || 0) + 1;
    this._noteTokens.set(midi, noteToken);

    if (audioContext.state === 'suspended') {
      try {
        await audioContext.resume();
      } catch (e) {
        return;
      }
    }
    if (stopEpoch !== this._stopEpoch || this._noteTokens.get(midi) !== noteToken || audioContext.state === 'closed') {
      return;
    }

    const outputNode = this.getOutputNode
      ? await this.getOutputNode()
      : audioContext.destination;
    if (!outputNode) return;
    if (stopEpoch !== this._stopEpoch || this._noteTokens.get(midi) !== noteToken || audioContext.state === 'closed') {
      return;
    }

    // Damp any already-sounding voice on the same key before re-striking.
    this._stopActiveVoice(midi, 0.03);

    const v = Math.max(0.05, Math.min(1, velocity));
    const freq = midiToFreq(midi);
    const nyquist = audioContext.sampleRate * 0.45;
    const now = audioContext.currentTime;

    // Bass strings ring longer than treble strings.
    const decaySec = Math.max(0.55, Math.min(4.2, 2.7 * Math.pow(261.63 / freq, 0.45)));

    const voiceGain = audioContext.createGain();
    const peakGain = 0.55 * v;
    voiceGain.gain.setValueAtTime(0.0001, now);
    voiceGain.gain.linearRampToValueAtTime(peakGain, now + 0.0025);
    voiceGain.gain.exponentialRampToValueAtTime(0.0008, now + decaySec);
    voiceGain.connect(outputNode);

    // Dynamic brightness low-pass filter: bright on hammer strike, warmer as it decays.
    const filter = audioContext.createBiquadFilter();
    filter.type = 'lowpass';
    const brightCutoff = Math.min(14000, Math.max(900, freq * (5.5 + 4.0 * v)));
    const warmCutoff = Math.min(brightCutoff, Math.max(380, freq * 2.1));
    filter.frequency.setValueAtTime(brightCutoff, now);
    filter.frequency.exponentialRampToValueAtTime(warmCutoff, now + Math.min(1.4, decaySec * 0.65));
    filter.Q.value = 0.7;
    filter.connect(voiceGain);

    // Harmonic partials with slight unison detune and piano string inharmonicity.
    const partialSpecs = [
      { ratio: 1, detuneCents: -1.3, type: 'triangle', gain: 0.34 },
      { ratio: 1, detuneCents: 1.3, type: 'sine', gain: 0.30 },
      { ratio: 2, detuneCents: 0, type: 'sine', gain: 0.24 },
      { ratio: 3, detuneCents: 0, type: 'sine', gain: 0.11 },
      { ratio: 4, detuneCents: 0, type: 'sine', gain: 0.05 },
    ];

    const sources = [];
    for (const spec of partialSpecs) {
      const n = spec.ratio;
      const partialFreq = freq * n * Math.sqrt(1 + INHARMONICITY_B * n * n);
      if (partialFreq >= nyquist) continue;

      const osc = audioContext.createOscillator();
      osc.type = /** @type {OscillatorType} */ (spec.type);
      osc.frequency.setValueAtTime(partialFreq, now);
      if (spec.detuneCents) {
        osc.detune.setValueAtTime(spec.detuneCents, now);
      }

      const pGain = audioContext.createGain();
      const partialDecay = decaySec / Math.pow(n, 0.55);
      pGain.gain.setValueAtTime(spec.gain, now);
      if (n > 1) {
        pGain.gain.exponentialRampToValueAtTime(0.0005, now + partialDecay);
      }

      osc.connect(pGain);
      pGain.connect(filter);
      osc.start(now);
      osc.stop(now + decaySec + 0.05);
      sources.push(osc);
    }

    // Subtle felt-hammer onset thump.
    const hammerSrc = audioContext.createBufferSource();
    hammerSrc.buffer = this._getHammerBuffer(audioContext);
    const hammerBp = audioContext.createBiquadFilter();
    hammerBp.type = 'bandpass';
    hammerBp.frequency.setValueAtTime(Math.min(4500, Math.max(500, freq * 3)), now);
    hammerBp.Q.value = 1.1;
    const hammerGain = audioContext.createGain();
    hammerGain.gain.setValueAtTime(0.11 * v, now);
    hammerSrc.connect(hammerBp);
    hammerBp.connect(hammerGain);
    hammerGain.connect(voiceGain);
    hammerSrc.start(now);
    sources.push(hammerSrc);

    let released = false;
    const cleanup = () => {
      if (this._activeVoices.get(midi) === voice) {
        this._activeVoices.delete(midi);
      }
      try { voiceGain.disconnect(); } catch (e) {}
      try { filter.disconnect(); } catch (e) {}
    };

    const voice = {
      stop: (releaseSec = RELEASE_SEC) => {
        if (released) return;
        released = true;
        const t = audioContext.currentTime;
        const rel = Math.max(0.015, releaseSec);
        try {
          if (typeof voiceGain.gain.cancelAndHoldAtTime === 'function') {
            voiceGain.gain.cancelAndHoldAtTime(t);
          } else {
            const currentVal = Math.max(0.0001, voiceGain.gain.value);
            voiceGain.gain.cancelScheduledValues(t);
            voiceGain.gain.setValueAtTime(currentVal, t);
          }
          voiceGain.gain.exponentialRampToValueAtTime(0.0001, t + rel);
        } catch (e) {}
        for (const src of sources) {
          try { src.stop(t + rel + 0.01); } catch (e) {}
        }
        setTimeout(cleanup, Math.ceil((rel + 0.04) * 1000));
      },
    };

    if (sources[0]) {
      sources[0].onended = cleanup;
    }

    this._activeVoices.set(midi, voice);
  }

  _stopActiveVoice(midi, releaseSec = RELEASE_SEC) {
    const voice = this._activeVoices.get(midi);
    if (voice) {
      this._activeVoices.delete(midi);
      voice.stop(releaseSec);
    }
  }

  /**
   * Release an active note (simulating the piano key damper).
   * @param {number} midi
   * @param {number} [releaseSec=RELEASE_SEC]
   */
  noteOff(midi, releaseSec = RELEASE_SEC) {
    this._noteTokens.set(midi, (this._noteTokens.get(midi) || 0) + 1);
    this._stopActiveVoice(midi, releaseSec);
  }

  /**
   * Release all currently sounding notes.
   */
  stopAll() {
    this._stopEpoch++;
    this._noteTokens.clear();
    for (const voice of this._activeVoices.values()) {
      voice.stop(0.05);
    }
    this._activeVoices.clear();
  }
}
