/**
 * @fileoverview Web Haptics-style UI feedback polyfill backed by `DualSenseClient`.
 *
 * Synthesizes crisp transient LRA haptic waveforms into `DualSenseClient.hapticInput`
 * and matching subtle UI audio cues into `DualSenseClient.audioInput` so UI interactions
 * (button clicks, slider detents, dropdown changes, toggles, hover hints) mix cleanly
 * with any active audio/haptics and work even when system audio capture is stopped.
 */

const PRESETS = {
  click: {
    haptic: { durationSec: 0.022, freqStart: 165, freqEnd: 115, gain: 0.85, decay: 10 },
    audio: { durationSec: 0.045, freqStart: 1800, freqEnd: 1450, gain: 0.55, decay: 7 },
  },
  tick: {
    haptic: { durationSec: 0.012, freqStart: 210, freqEnd: 170, gain: 0.55, decay: 12 },
    audio: { durationSec: 0.022, freqStart: 2200, freqEnd: 1950, gain: 0.35, decay: 10 },
  },
  hover: {
    haptic: { durationSec: 0.009, freqStart: 240, freqEnd: 200, gain: 0.32, decay: 14 },
    audio: { durationSec: 0.016, freqStart: 2600, freqEnd: 2400, gain: 0.18, decay: 12 },
  },
  select: {
    haptic: { durationSec: 0.024, freqStart: 135, freqEnd: 190, gain: 0.80, decay: 9 },
    audio: { durationSec: 0.048, freqStart: 1500, freqEnd: 2100, gain: 0.50, decay: 7 },
  },
  toggleOn: {
    haptic: { durationSec: 0.028, freqStart: 120, freqEnd: 195, gain: 0.85, decay: 8 },
    audio: { durationSec: 0.055, freqStart: 1400, freqEnd: 2200, gain: 0.50, decay: 6 },
  },
  toggleOff: {
    haptic: { durationSec: 0.026, freqStart: 175, freqEnd: 95, gain: 0.75, decay: 9 },
    audio: { durationSec: 0.050, freqStart: 1900, freqEnd: 1200, gain: 0.45, decay: 7 },
  },
};

/**
 * @typedef {'click' | 'tick' | 'hover' | 'select' | 'toggleOn' | 'toggleOff'} HapticPresetName
 *
 * @typedef {Object} HapticTriggerOptions
 * @property {number} [intensity=1.0] - Scalar multiplier in [0, 1].
 * @property {number} [durationMs] - Custom pulse duration (ms) when not using a named preset.
 * @property {number} [frequencyHz] - Custom pulse frequency (Hz) when not using a named preset.
 */

export class DualSenseHapticsPolyfill {
  /**
   * @param {Object} options
   * @param {import('./dualsense-client.js').DualSenseClient} options.client
   * @param {() => AudioContext} options.getAudioContext
   */
  constructor({ client, getAudioContext }) {
    this.client = client;
    this.getAudioContext = getAudioContext;
    this._bufferCache = new Map();
    this._cachedContext = null;
  }

  _buildBuffer(audioContext, { durationSec, freqStart, freqEnd, gain, decay }) {
    const sampleRate = audioContext.sampleRate;
    const length = Math.max(1, Math.round(durationSec * sampleRate));
    const buffer = audioContext.createBuffer(2, length, sampleRate);
    const chL = buffer.getChannelData(0);
    const chR = buffer.getChannelData(1);

    const attackSamples = Math.max(1, sampleRate * 0.0005);
    let maxEnv = 0;
    for (let i = 0; i < length; i++) {
      const t = i / length;
      const attack = Math.min(1, i / attackSamples);
      const env = attack * Math.exp(-decay * t);
      if (env > maxEnv) maxEnv = env;
    }
    const envNorm = maxEnv > 0 ? 1 / maxEnv : 1;

    let phase = 0;
    for (let i = 0; i < length; i++) {
      const t = i / length;
      const freq = freqStart + (freqEnd - freqStart) * t;
      phase += (2 * Math.PI * freq) / sampleRate;
      const attack = Math.min(1, i / attackSamples);
      const env = attack * Math.exp(-decay * t) * envNorm;
      const sample = Math.sin(phase) * gain * env;
      chL[i] = sample;
      chR[i] = sample;
    }
    return buffer;
  }

  _getPresetBuffers(audioContext, presetName) {
    if (this._cachedContext !== audioContext) {
      this._bufferCache.clear();
      this._cachedContext = audioContext;
    }
    if (this._bufferCache.has(presetName)) {
      return this._bufferCache.get(presetName);
    }
    const spec = PRESETS[presetName] || PRESETS.click;
    const buffers = {
      hapticBuffer: this._buildBuffer(audioContext, spec.haptic),
      audioBuffer: this._buildBuffer(audioContext, spec.audio),
    };
    this._bufferCache.set(presetName, buffers);
    return buffers;
  }

  _playBuffer(audioContext, buffer, destination, intensity) {
    if (!buffer || !destination) return;
    const src = audioContext.createBufferSource();
    src.buffer = buffer;
    let gainNode = null;
    if (intensity !== 1.0) {
      gainNode = audioContext.createGain();
      gainNode.gain.value = intensity;
      src.connect(gainNode);
      gainNode.connect(destination);
    } else {
      src.connect(destination);
    }
    src.onended = () => {
      try { src.disconnect(); } catch {}
      if (gainNode) {
        try { gainNode.disconnect(); } catch {}
      }
    };
    src.start();
  }

  /**
   * Trigger a named UI haptic preset (with companion audio cue) or custom pulse on the connected DualSense.
   * @param {HapticPresetName | HapticTriggerOptions} [effect='click']
   * @param {HapticTriggerOptions} [options]
   * @returns {Promise<boolean>}
   */
  async trigger(effect = 'click', options = {}) {
    try {
      if (!this.client || !this.client.isConnected) return false;
      if (effect == null) return false;

      const audioContext = this.getAudioContext();
      if (!audioContext || audioContext.state === 'closed') return false;

      // Avoid queuing autoplay-blocked hover/UI haptics before the first user gesture
      if (
        audioContext.state === 'suspended' &&
        typeof navigator !== 'undefined' &&
        navigator.userActivation &&
        !navigator.userActivation.hasBeenActive
      ) {
        return false;
      }

      const opts = options && typeof options === 'object' ? options : {};
      let intensity = 1.0;
      if (typeof effect === 'string') {
        if (typeof opts.intensity === 'number' && Number.isFinite(opts.intensity)) {
          intensity = Math.max(0, Math.min(1, opts.intensity));
        }
      } else if (typeof effect === 'object') {
        if (typeof effect.intensity === 'number' && Number.isFinite(effect.intensity)) {
          intensity = Math.max(0, Math.min(1, effect.intensity));
        }
      } else {
        return false;
      }
      if (intensity <= 0) return false;

      const requestedAt = performance.now();
      const { audioInput, hapticInput } = await this.client.attachAudioContext(audioContext);
      if (!hapticInput || !this.client.isConnected) return false;
      if (audioContext.state !== 'running') return false;
      // Drop stale UI transient if resume/attach stalled (prevents delayed burst on unlock)
      if (performance.now() - requestedAt > 150) return false;

      let hapticBuffer;
      let audioBuffer = null;

      if (typeof effect === 'string') {
        const preset = this._getPresetBuffers(audioContext, effect);
        hapticBuffer = preset.hapticBuffer;
        audioBuffer = preset.audioBuffer;
      } else {
        const rawDurMs = typeof effect.durationMs === 'number' && Number.isFinite(effect.durationMs)
          ? effect.durationMs
          : 20;
        const durationSec = Math.max(0.005, Math.min(0.25, rawDurMs / 1000));
        const rawFreq = typeof effect.frequencyHz === 'number' && Number.isFinite(effect.frequencyHz)
          ? effect.frequencyHz
          : 160;
        const freq = Math.max(20, Math.min(2000, rawFreq));
        hapticBuffer = this._buildBuffer(audioContext, {
          durationSec,
          freqStart: freq,
          freqEnd: freq * 0.85,
          gain: 0.5,
          decay: 16,
        });
        audioBuffer = this._buildBuffer(audioContext, {
          durationSec: Math.min(0.02, durationSec),
          freqStart: 1100,
          freqEnd: 800,
          gain: 0.12,
          decay: 24,
        });
      }

      this._playBuffer(audioContext, hapticBuffer, hapticInput, intensity);
      if (audioBuffer && audioInput) {
        this._playBuffer(audioContext, audioBuffer, audioInput, intensity);
      }

      return true;
    } catch {
      return false;
    }
  }
}
