import { NoteVisual, FREQ_MIN, FREQ_MAX, LOG_DENOM, freqToX, midiToHz, hzToMidi, midiToXBounds } from './pitch-utils.js';
import { JitMpeEngine } from './jit-mpe.js';
import { MelF0Engine } from './mel-f0-engine.js';

export { NoteVisual, FREQ_MIN, FREQ_MAX, LOG_DENOM, freqToX, midiToHz, hzToMidi, midiToXBounds };

/**
 * Multi-mode Pitch & Note Detector integrating JIT-MPE, BasicPitch, Harmonic Salience, and SwiftF0
 */
export class PitchDetector {
  constructor(options = {}) {
    this.sampleRate = options.sampleRate || 48000;
    this.modelUrl = options.modelUrl || '/model/model.json';
    this.swiftF0ModelUrl = options.swiftF0ModelUrl || './model/swift-f0.onnx';
    this.jitMpeModelUrl = options.jitMpeModelUrl || './model/jit-mpe.onnx';

    // Algorithm enable flags
    this.enableBasicPitch = options.enableBasicPitch ?? false;
    this.enableHarmonicSalience = options.enableHarmonicSalience ?? false;
    this.enableSwiftF0 = options.enableSwiftF0 ?? false;
    this.enableFcpe = options.enableFcpe ?? false;
    this.enableRmvpe = options.enableRmvpe ?? false;
    this.enableJitMpe = options.enableJitMpe ?? false;

    // Thresholds & parameters
    this.basicPitchFrameThreshold = options.basicPitchFrameThreshold || 0.26;
    this.basicPitchOnsetThreshold = options.basicPitchOnsetThreshold || 0.34;
    this.swiftF0ConfidenceThreshold = options.swiftF0ConfidenceThreshold || 0.70;

    // Callbacks
    this.onBasicPitchFrame = options.onBasicPitchFrame || null;
    this.onBasicPitchOnset = options.onBasicPitchOnset || null;
    this.onHarmonicSalienceFrame = options.onHarmonicSalienceFrame || null;
    this.onSwiftF0Frame = options.onSwiftF0Frame || null;
    this.onFcpeFrame = options.onFcpeFrame || null;
    this.onRmvpeFrame = options.onRmvpeFrame || null;
    this.onJitMpeFrame = options.onJitMpeFrame || null;

    // BasicPitch state
    this.basicPitch = null;
    this.basicPitchReady = false;
    this.basicPitchEvaluating = false;
    this._basicPitchEpoch = 0;
    this.resampleRatio = 22050 / this.sampleRate;
    this.bpResampleStep = this.sampleRate / 22050;
    this.bpResamplePhase = 0;
    this.bpPrevSample = 0;
    this.bpHasPrevSample = false;
    // BasicPitch requires 22.05 kHz audio chunks.
    // 43844 samples = ~2 seconds window (AUDIO_N_SAMPLES in basic-pitch)
    this.basicPitchBufferSize = 43844;
    this.basicPitchBuffer = new Float32Array(this.basicPitchBufferSize);
    this.basicPitchBufferedSamples = 0;
    this.lastBasicPitchEvalTime = 0;
    this.basicPitchEvalInterval = 120; // run inference every ~120ms

    // Harmonic Salience (CPU Polyphonic) state
    this.salienceFftSize = 4096;
    this.salienceHopSize = 1024;
    this.salienceSamplesSinceEval = 0;
    this.salienceRingBuffer = new Float32Array(this.salienceFftSize);
    this.salienceHann = new Float32Array(this.salienceFftSize);
    for (let i = 0; i < this.salienceFftSize; i++) {
      this.salienceHann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (this.salienceFftSize - 1)));
    }
    this.salienceRe = new Float32Array(this.salienceFftSize);
    this.salienceIm = new Float32Array(this.salienceFftSize);
    this.salienceMag = new Float32Array(this.salienceFftSize >> 1);
    this.saliencePeak = new Float32Array(this.salienceFftSize >> 1);
    this.saliencePrefix = new Float32Array((this.salienceFftSize >> 1) + 1);
    this.salienceScores = new Float32Array(97);
    this.salienceCandMap = new Map();
    this.prevSalienceMidis = new Set();
    this.basicPitchResampleScratch = new Float32Array(512);
    this.swiftResampleScratch = new Float32Array(512);

    // SwiftF0 (ONNX Runtime Web WASM) state
    this.ort = null;
    this._ortInitPromise = null;
    this._fullOrt = null;
    this._fullOrtInitPromise = null;
    this.swiftF0Session = null;
    this._swiftFminTensor = null;
    this._swiftFmaxTensor = null;
    this.swiftF0Ready = false;
    this.swiftF0Evaluating = false;
    this._swiftEpoch = 0;
    this.swiftResampleRatio = 16000 / this.sampleRate;
    this.swiftResampleStep = this.sampleRate / 16000;
    this.swiftResamplePhase = 0;
    this.swiftPrevSample = 0;
    this.swiftHasPrevSample = false;
    this.swiftBufferSize = 8000; // 0.5s at 16 kHz
    this.swiftBuffer = new Float32Array(this.swiftBufferSize);
    this.swiftBufferedSamples = 0;
    this.lastSwiftEvalTime = 0;
    this.swiftEvalInterval = 32; // ~31 fps
    this.swiftIsVoiced = false;
    this.swiftLastMidi = 0;
    this.swiftLastVoicedTime = 0;

    // JIT-MPE (causal polyphonic multi-pitch ONNX Runtime Web WASM) state
    this.jitMpe = null;
    this.jitMpeReady = false;
    this._jitMpeInitPromise = null;

    // Optional downloadable F0 engines (FCPE & RMVPE)
    this.fcpe = null;
    this.fcpeReady = false;
    this.rmvpe = null;
    this.rmvpeReady = false;
    this._melF0InitPromises = new Map();
    this.epoch = 0;

    this.init();
  }

  resetBasicPitch() {
    this._basicPitchEpoch++;
    this.basicPitchBuffer.fill(0);
    this.basicPitchBufferedSamples = 0;
    this.lastBasicPitchEvalTime = 0;
    this.bpResamplePhase = 0;
    this.bpPrevSample = 0;
    this.bpHasPrevSample = false;
  }

  resetHarmonicSalience() {
    this.salienceRingBuffer.fill(0);
    this.salienceSamplesSinceEval = 0;
    this.prevSalienceMidis.clear();
  }

  resetSwiftF0() {
    this._swiftEpoch++;
    this.swiftBuffer.fill(0);
    this.swiftBufferedSamples = 0;
    this.lastSwiftEvalTime = 0;
    this.swiftResamplePhase = 0;
    this.swiftPrevSample = 0;
    this.swiftHasPrevSample = false;
    this.swiftIsVoiced = false;
    this.swiftLastMidi = 0;
    this.swiftLastVoicedTime = 0;
  }

  reset() {
    this.epoch++;
    this.resetBasicPitch();
    this.resetHarmonicSalience();
    this.resetSwiftF0();

    if (this.jitMpe) {
      this.jitMpe.reset();
    }
    if (this.fcpe) {
      this.fcpe.reset();
    }
    if (this.rmvpe) {
      this.rmvpe.reset();
    }
  }

  async init() {
    if (this.enableBasicPitch) {
      await this.initBasicPitch();
    }
    if (this.enableSwiftF0) {
      await this.initSwiftF0();
    }
    if (this.enableJitMpe) {
      await this.initJitMpe();
    }
  }

  async initBasicPitch() {
    if (this.basicPitchReady || this._basicPitchInitPromise) return this._basicPitchInitPromise;
    this._basicPitchInitPromise = (async () => {
      try {
        const { BasicPitch } = await import('@spotify/basic-pitch');
        try {
          this.basicPitch = new BasicPitch(this.modelUrl);
          await this.basicPitch.model;
          this.basicPitchReady = true;
          console.log('[PitchDetector] Spotify BasicPitch model loaded successfully from:', this.modelUrl);
        } catch (err) {
          console.warn('[PitchDetector] Could not load BasicPitch from:', this.modelUrl, err.message);
          this.basicPitch = new BasicPitch('./model/model.json');
          await this.basicPitch.model;
          this.basicPitchReady = true;
          console.log('[PitchDetector] Spotify BasicPitch model loaded from fallback ./model/model.json');
        }
      } catch (e) {
        this._basicPitchInitPromise = null;
        console.error('[PitchDetector] BasicPitch model initialization failed:', e);
      }
    })();
    return this._basicPitchInitPromise;
  }

  /**
   * Feed raw mono audio PCM samples (at this.sampleRate, e.g. 48000 Hz)
   * @param {Float32Array} samples - Audio PCM chunk
   * @param {number} currentTime - AudioContext current timestamp in seconds
   */
  processAudio(samples, currentTime) {
    if (!samples || samples.length === 0) return;

    if (this.enableHarmonicSalience) {
      this.processHarmonicSalience(samples, currentTime);
    }

    if (this.enableBasicPitch && this.basicPitchReady) {
      this.accumulateBasicPitch(samples, currentTime);
    }

    if (this.enableSwiftF0 && this.swiftF0Ready) {
      this.accumulateSwiftF0(samples, currentTime);
    }

    if (this.enableFcpe && this.fcpeReady && this.fcpe) {
      this.fcpe.processAudio(samples, currentTime);
    }

    if (this.enableRmvpe && this.rmvpeReady && this.rmvpe) {
      this.rmvpe.processAudio(samples, currentTime);
    }

    if (this.enableJitMpe && this.jitMpeReady && this.jitMpe) {
      this.jitMpe.pushAudio(samples, currentTime);
    }
  }

  /**
   * Phase-continuous linear resampler (this.sampleRate -> 22.05 kHz) into BasicPitch buffer
   */
  accumulateBasicPitch(samples, currentTime) {
    const n = samples.length;
    if (n === 0) return;

    if (!this.bpHasPrevSample) {
      this.bpPrevSample = samples[0];
      this.bpHasPrevSample = true;
      this.bpResamplePhase = 0;
    }

    const step = this.bpResampleStep;
    let phase = this.bpResamplePhase;
    const limit = n - 1;
    const maxOut = Math.ceil((limit - phase) / step) + 2;
    if (maxOut > 0 && this.basicPitchResampleScratch.length < maxOut) {
      this.basicPitchResampleScratch = new Float32Array(maxOut);
    }

    const scratch = this.basicPitchResampleScratch;
    let outLength = 0;
    while (phase < limit) {
      const idx = Math.floor(phase);
      const frac = phase - idx;
      const s0 = idx < 0 ? this.bpPrevSample : samples[idx];
      const s1 = samples[idx + 1];
      scratch[outLength++] = s0 + frac * (s1 - s0);
      phase += step;
    }
    this.bpPrevSample = samples[n - 1];
    this.bpResamplePhase = phase - n;
    if (outLength === 0) return;

    const resampled = scratch.subarray(0, outLength);
    // Shift basicPitchBuffer left and append resampled samples
    const num = Math.min(resampled.length, this.basicPitchBufferSize);
    this.basicPitchBuffer.set(this.basicPitchBuffer.subarray(num));
    this.basicPitchBuffer.set(resampled.subarray(resampled.length - num), this.basicPitchBufferSize - num);
    this.basicPitchBufferedSamples = Math.min(this.basicPitchBufferSize, this.basicPitchBufferedSamples + num);

    // Periodically trigger inference
    const nowMs = performance.now();
    if (
      !this.basicPitchEvaluating &&
      this.basicPitchBufferedSamples >= 22050 &&
      nowMs - this.lastBasicPitchEvalTime >= this.basicPitchEvalInterval
    ) {
      this.lastBasicPitchEvalTime = nowMs;
      this.evaluateBasicPitch(currentTime);
    }
  }

  /**
   * Runs BasicPitch neural network inference on current sliding audio window
   */
  async evaluateBasicPitch(currentTime) {
    this.basicPitchEvaluating = true;
    const epochAtStart = this.epoch;
    const bpEpochAtStart = this._basicPitchEpoch;

    try {
      // Clone current buffer slice
      const pcmChunk = this.basicPitchBuffer.slice(0);

      let latestFrames = null;
      let latestOnsets = null;

      await this.basicPitch.evaluateModel(
        pcmChunk,
        (frames, onsets) => {
          if (frames && frames.length > 0) {
            latestFrames = frames;
            latestOnsets = onsets;
          }
        },
        () => {} // progress callback
      );

      if (epochAtStart !== this.epoch || bpEpochAtStart !== this._basicPitchEpoch || !this.enableBasicPitch) {
        return;
      }

      if (latestFrames && latestFrames.length > 0) {
        // Pool over the recent ~120ms of frames using 2nd-highest frame probability
        // to reject single-frame transient noise/drum blips while keeping real notes.
        const totalFrames = latestFrames.length;
        const lookback = Math.min(totalFrames, 10);
        const startFrameIdx = Math.max(0, totalFrames - lookback);

        const candidatesByMidi = new Map();

        // Basic Pitch outputs 88 bins for MIDI 21 (A0) to 108 (C8)
        for (let bin = 0; bin < 88; bin++) {
          let top1 = 0;
          let top2 = 0;
          let maxOnsetProb = 0;
          for (let fIdx = startFrameIdx; fIdx < totalFrames; fIdx++) {
            const fp = latestFrames[fIdx][bin] || 0;
            if (fp > top1) {
              top2 = top1;
              top1 = fp;
            } else if (fp > top2) {
              top2 = fp;
            }
            if (latestOnsets && latestOnsets[fIdx]) {
              const op = latestOnsets[fIdx][bin] || 0;
              if (op > maxOnsetProb) maxOnsetProb = op;
            }
          }

          const midi = 21 + bin;
          // Require at least 2 frames >= threshold (top2) unless a clear onset occurred
          const isOnset = maxOnsetProb >= this.basicPitchOnsetThreshold;
          const consensusProb = lookback >= 2 ? top2 : top1;
          const isActive = consensusProb >= this.basicPitchFrameThreshold;

          if (isActive || (isOnset && top1 >= this.basicPitchFrameThreshold * 0.85)) {
            candidatesByMidi.set(midi, {
              midi,
              pitchHz: midiToHz(midi),
              confidence: Math.max(consensusProb, isOnset ? top1 : 0),
              onsetProb: maxOnsetProb,
              isOnset
            });
          }
        }

        // Harmonic suppression: drop upper overtone ghosts (+12 octave, +19 oct+5th, +24 2-oct)
        // when a stronger fundamental is active and the upper note lacks its own onset.
        const activeNotes = [];
        for (const note of candidatesByMidi.values()) {
          let isHarmonicGhost = false;
          if (!note.isOnset) {
            for (const interval of [12, 19, 24]) {
              const lower = candidatesByMidi.get(note.midi - interval);
              if (lower && lower.confidence >= 0.30 && lower.confidence > note.confidence * 1.15) {
                isHarmonicGhost = true;
                break;
              }
            }
          }
          if (!isHarmonicGhost) {
            activeNotes.push(note);
          }
        }

        const resultData = {
          notes: activeNotes,
          time: currentTime
        };

        if (this.onBasicPitchFrame) {
          this.onBasicPitchFrame(resultData);
        }

        const onsetsList = activeNotes.filter((n) => n.isOnset);
        if (onsetsList.length > 0 && this.onBasicPitchOnset) {
          this.onBasicPitchOnset({ notes: onsetsList, time: currentTime });
        }
      }
    } catch (err) {
      console.warn('[PitchDetector] BasicPitch inference error:', err);
    } finally {
      this.basicPitchEvaluating = false;
    }
  }

  /**
   * Fast CPU Polyphonic Harmonic Salience detector (4096-pt Hann FFT + spectral whitening + 5-harmonic sum)
   */
  processHarmonicSalience(newSamples, currentTime) {
    const N = this.salienceFftSize;
    const num = Math.min(newSamples.length, N);
    this.salienceRingBuffer.set(this.salienceRingBuffer.subarray(num));
    this.salienceRingBuffer.set(newSamples.subarray(newSamples.length - num), N - num);
    this.salienceSamplesSinceEval += newSamples.length;

    if (this.salienceSamplesSinceEval < this.salienceHopSize) return;
    this.salienceSamplesSinceEval = 0;

    // 1. Apply Hann window & check RMS silence gate
    const re = this.salienceRe;
    const im = this.salienceIm;
    let sumSq = 0;
    for (let i = 0; i < N; i++) {
      const s = this.salienceRingBuffer[i];
      sumSq += s * s;
      re[i] = s * this.salienceHann[i];
      im[i] = 0;
    }
    const rms = Math.sqrt(sumSq / N);
    if (rms < 0.004) {
      this.prevSalienceMidis.clear();
      if (this.onHarmonicSalienceFrame) {
        this.onHarmonicSalienceFrame({ notes: [], time: currentTime });
      }
      return;
    }

    // 2. In-place iterative radix-2 Cooley-Tukey FFT
    for (let i = 1, j = 0; i < N; i++) {
      let bit = N >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        const tr = re[i]; re[i] = re[j]; re[j] = tr;
      }
    }
    for (let len = 2; len <= N; len <<= 1) {
      const half = len >> 1;
      const angle = (-2 * Math.PI) / len;
      const wStepR = Math.cos(angle);
      const wStepI = Math.sin(angle);
      for (let i = 0; i < N; i += len) {
        let wr = 1, wi = 0;
        for (let k = 0; k < half; k++) {
          const uIdx = i + k;
          const vIdx = uIdx + half;
          const vr = re[vIdx] * wr - im[vIdx] * wi;
          const vi = re[vIdx] * wi + im[vIdx] * wr;
          re[vIdx] = re[uIdx] - vr;
          im[vIdx] = im[uIdx] - vi;
          re[uIdx] += vr;
          im[uIdx] += vi;
          const nextWr = wr * wStepR - wi * wStepI;
          wi = wr * wStepI + wi * wStepR;
          wr = nextWr;
        }
      }
    }

    // 3. Magnitude spectrum + local spectral floor subtraction (suppresses broadband drum transients)
    const halfN = N >> 1;
    const mag = this.salienceMag;
    const peak = this.saliencePeak;
    let maxMag = 1e-8;
    for (let k = 0; k < halfN; k++) {
      const m = Math.hypot(re[k], im[k]);
      mag[k] = m;
      if (m > maxMag) maxMag = m;
    }

    // Prefix sum for O(N) moving-average floor
    const winHalf = 16;
    const prefix = this.saliencePrefix;
    prefix[0] = 0;
    for (let k = 0; k < halfN; k++) {
      prefix[k + 1] = prefix[k] + mag[k];
    }
    for (let k = 0; k < halfN; k++) {
      const lo = Math.max(0, k - winHalf);
      const hi = Math.min(halfN - 1, k + winHalf);
      const floor = (prefix[hi + 1] - prefix[lo]) / (hi - lo + 1);
      const val = mag[k] - floor * 1.35;
      peak[k] = val > 0 ? val / maxMag : 0;
    }

    // 4. 5-harmonic salience per MIDI note (E1=28 to C7=96)
    const binHz = this.sampleRate / N;
    const weights = [1.0, 0.72, 0.50, 0.36, 0.25];
    const minMidi = 28;
    const maxMidi = 96;
    const salience = this.salienceScores;
    salience.fill(0);

    for (let midi = minMidi; midi <= maxMidi; midi++) {
      const f0 = midiToHz(midi);
      let sum = 0;
      let f0Energy = 0;
      for (let h = 0; h < weights.length; h++) {
        const fh = f0 * (h + 1);
        if (fh >= this.sampleRate * 0.45) break;
        const centerBin = fh / binHz;
        const tol = Math.max(1, Math.round(centerBin * 0.022));
        const bStart = Math.max(1, Math.floor(centerBin) - tol);
        const bEnd = Math.min(halfN - 1, Math.ceil(centerBin) + tol);
        let best = 0;
        for (let b = bStart; b <= bEnd; b++) {
          if (peak[b] > best) best = peak[b];
        }
        if (h === 0) f0Energy = best;
        sum += weights[h] * best;
      }
      // Require fundamental presence to avoid phantom sub-harmonics
      salience[midi] = f0Energy > 0.02 ? sum / 2.83 : 0;
    }

    // 5. Semitone local peak picking + octave/fifth ghost suppression
    let maxSal = 0;
    for (let m = minMidi; m <= maxMidi; m++) {
      if (salience[m] > maxSal) maxSal = salience[m];
    }

    const candidates = [];
    const absFloor = 0.06;
    const relFloor = maxSal * 0.32;
    const thresh = Math.max(absFloor, relFloor);

    for (let m = minMidi; m <= maxMidi; m++) {
      const s = salience[m];
      if (s < thresh) continue;
      if (s >= salience[m - 1] && s >= (salience[m + 1] || 0)) {
        candidates.push({ midi: m, salience: s });
      }
    }

    const candMap = this.salienceCandMap;
    candMap.clear();
    for (let i = 0; i < candidates.length; i++) {
      candMap.set(candidates[i].midi, candidates[i].salience);
    }
    const filtered = candidates.filter((c) => {
      for (const interval of [12, 19, 24]) {
        const lower = candMap.get(c.midi - interval);
        if (lower && lower > c.salience * 1.1) return false;
      }
      return true;
    });

    filtered.sort((a, b) => b.salience - a.salience);
    const topNotes = filtered.slice(0, 6);

    const nextMidis = new Set();
    const activeNotes = topNotes.map((n) => {
      nextMidis.add(n.midi);
      return {
        midi: n.midi,
        pitchHz: midiToHz(n.midi),
        confidence: Math.min(1.0, n.salience * 1.8),
        isOnset: !this.prevSalienceMidis.has(n.midi),
      };
    });
    this.prevSalienceMidis = nextMidis;

    if (this.onHarmonicSalienceFrame) {
      this.onHarmonicSalienceFrame({ notes: activeNotes, time: currentTime });
    }
  }

  async _configureOrtWasmPaths(ort, probeFile = 'ort-wasm-simd-threaded.wasm') {
    ort.env.wasm.numThreads = 1;
    if (typeof self !== 'undefined' && self.location) {
      const wasmCandidates = ['../ort/', './ort/', '/ort/', './node_modules/onnxruntime-web/dist/'];
      for (const base of wasmCandidates) {
        try {
          const absBase = new URL(base, self.location.href).href;
          const probe = await fetch(`${absBase}${probeFile}`, { method: 'HEAD' });
          const contentType = probe.headers.get('content-type') || '';
          if (probe.ok && !contentType.includes('text/html')) {
            ort.env.wasm.wasmPaths = absBase;
            return;
          }
        } catch (_) {}
      }
    }
  }

  async _ensureOrt() {
    if (this.ort) return this.ort;
    if (this._ortInitPromise) return this._ortInitPromise;
    this._ortInitPromise = (async () => {
      try {
        const ort = await import('onnxruntime-web/wasm');
        await this._configureOrtWasmPaths(ort, 'ort-wasm-simd-threaded.wasm');
        this.ort = ort;
        return ort;
      } catch (err) {
        this._ortInitPromise = null;
        throw err;
      }
    })();
    return this._ortInitPromise;
  }

  async _ensureFullOrt() {
    if (this._fullOrt) return this._fullOrt;
    if (this._fullOrtInitPromise) return this._fullOrtInitPromise;
    this._fullOrtInitPromise = (async () => {
      try {
        const ort = await import('onnxruntime-web');
        ort.env.wasm.proxy = false;
        await this._configureOrtWasmPaths(ort, 'ort-wasm-simd-threaded.jsep.wasm');
        if (!ort.env.wasm.wasmPaths) {
          await this._configureOrtWasmPaths(ort, 'ort-wasm-simd-threaded.wasm');
        }
        this._fullOrt = ort;
        return ort;
      } catch (err) {
        this._fullOrtInitPromise = null;
        throw err;
      }
    })();
    return this._fullOrtInitPromise;
  }

  async _fetchFirstModel(urls) {
    for (const url of urls) {
      if (!url) continue;
      try {
        const resp = await fetch(url);
        const contentType = resp.headers.get('content-type') || '';
        if (resp.ok && !contentType.includes('text/html')) {
          return new Uint8Array(await resp.arrayBuffer());
        }
      } catch (_) {}
    }
    return null;
  }

  async initJitMpe() {
    if (this.jitMpeReady || this._jitMpeInitPromise) return this._jitMpeInitPromise;
    this._jitMpeInitPromise = (async () => {
      try {
        const ort = await this._ensureOrt();
        const modelBytes = await this._fetchFirstModel([
          this.jitMpeModelUrl,
          './model/jit-mpe.onnx',
          '/model/jit-mpe.onnx',
        ]);
        if (!modelBytes) {
          throw new Error(`Could not fetch JIT-MPE ONNX model from ${this.jitMpeModelUrl}`);
        }
        const engine = new JitMpeEngine({
          sampleRate: this.sampleRate,
          onFrame: (frame) => {
            if (!this.enableJitMpe) return;
            if (this.onJitMpeFrame) {
              this.onJitMpeFrame(frame);
            }
          },
        });
        await engine.init(ort, modelBytes);
        this.jitMpe = engine;
        this.jitMpeReady = true;
        console.log('[PitchDetector] JIT-MPE ONNX model initialized.');
      } catch (err) {
        this._jitMpeInitPromise = null;
        console.error('[PitchDetector] Failed to initialize JIT-MPE:', err);
      }
    })();
    return this._jitMpeInitPromise;
  }

  async initSwiftF0() {
    if (this.swiftF0Ready || this._swiftF0InitPromise) return this._swiftF0InitPromise;
    this._swiftF0InitPromise = (async () => {
      try {
        const ort = await this._ensureOrt();
        const modelBytes = await this._fetchFirstModel([
          this.swiftF0ModelUrl,
          './model/swift-f0.onnx',
          '/model/swift-f0.onnx',
        ]);
        if (!modelBytes) {
          throw new Error(`Could not fetch SwiftF0 ONNX model from ${this.swiftF0ModelUrl}`);
        }

        this.swiftF0Session = await ort.InferenceSession.create(modelBytes, {
          executionProviders: ['wasm'],
        });
        this._swiftFminTensor = new ort.Tensor('float32', Float32Array.from([46.875]), []);
        this._swiftFmaxTensor = new ort.Tensor('float32', Float32Array.from([2093.75]), []);
        this.swiftF0Ready = true;
        console.log('[PitchDetector] SwiftF0 ONNX model initialized.');
      } catch (err) {
        this._swiftF0InitPromise = null;
        console.error('[PitchDetector] Failed to initialize SwiftF0:', err);
      }
    })();
    return this._swiftF0InitPromise;
  }

  /**
   * Initialize an optional downloadable F0 engine ('fcpe' or 'rmvpe') from pre-downloaded ONNX bytes.
   * Deduplicates concurrent loads for the same mode.
   * @param {'fcpe' | 'rmvpe'} mode
   * @param {ArrayBuffer | Uint8Array} modelBytes
   */
  async initMelF0Model(mode, modelBytes) {
    const isRmvpe = mode === 'rmvpe';
    if (isRmvpe && this.rmvpeReady) return this.rmvpe.provider;
    if (!isRmvpe && this.fcpeReady) return this.fcpe.provider;

    const existing = this._melF0InitPromises.get(mode);
    if (existing) return existing;

    const loadPromise = (async () => {
      // Load full onnxruntime-web (WebGPU + WASM) for heavy optional F0 models when WebGPU is available
      const ort =
        typeof navigator !== 'undefined' && navigator.gpu
          ? await this._ensureFullOrt()
          : await this._ensureOrt();

      const engine = new MelF0Engine({
        mode,
        sampleRate: this.sampleRate,
        onFrame: (frame) => {
          if (isRmvpe) {
            if (this.enableRmvpe && this.onRmvpeFrame) this.onRmvpeFrame(frame);
          } else {
            if (this.enableFcpe && this.onFcpeFrame) this.onFcpeFrame(frame);
          }
        },
      });
      await engine.init(ort, modelBytes);
      if (isRmvpe) {
        this.rmvpe = engine;
        this.rmvpeReady = true;
      } else {
        this.fcpe = engine;
        this.fcpeReady = true;
      }
      return engine.provider;
    })();

    this._melF0InitPromises.set(mode, loadPromise);
    try {
      return await loadPromise;
    } finally {
      this._melF0InitPromises.delete(mode);
    }
  }

  accumulateSwiftF0(samples, currentTime) {
    const n = samples.length;
    if (n === 0) return;

    if (!this.swiftHasPrevSample) {
      this.swiftPrevSample = samples[0];
      this.swiftHasPrevSample = true;
      this.swiftResamplePhase = 0;
    }

    const step = this.swiftResampleStep;
    let phase = this.swiftResamplePhase;
    const limit = n - 1;
    const maxOut = Math.ceil((limit - phase) / step) + 2;
    if (maxOut > 0 && this.swiftResampleScratch.length < maxOut) {
      this.swiftResampleScratch = new Float32Array(maxOut);
    }

    const scratch = this.swiftResampleScratch;
    let outLength = 0;
    while (phase < limit) {
      const idx = Math.floor(phase);
      const frac = phase - idx;
      const s0 = idx < 0 ? this.swiftPrevSample : samples[idx];
      const s1 = samples[idx + 1];
      scratch[outLength++] = s0 + frac * (s1 - s0);
      phase += step;
    }
    this.swiftPrevSample = samples[n - 1];
    this.swiftResamplePhase = phase - n;
    if (outLength === 0) return;

    const resampled = scratch.subarray(0, outLength);
    const num = Math.min(resampled.length, this.swiftBufferSize);
    this.swiftBuffer.set(this.swiftBuffer.subarray(num));
    this.swiftBuffer.set(resampled.subarray(resampled.length - num), this.swiftBufferSize - num);
    this.swiftBufferedSamples = Math.min(this.swiftBufferSize, this.swiftBufferedSamples + num);

    const nowMs = performance.now();
    if (
      !this.swiftF0Evaluating &&
      this.swiftBufferedSamples >= 4000 &&
      nowMs - this.lastSwiftEvalTime >= this.swiftEvalInterval
    ) {
      this.lastSwiftEvalTime = nowMs;
      this.evaluateSwiftF0(currentTime);
    }
  }

  async evaluateSwiftF0(currentTime) {
    if (!this.swiftF0Session || !this.ort) return;
    this.swiftF0Evaluating = true;
    const epochAtStart = this.epoch;
    const swiftEpochAtStart = this._swiftEpoch;
    let audioTensor = null;
    let res = null;
    try {
      const ort = this.ort;
      const audioCopy = this.swiftBuffer.slice(0);
      audioTensor = new ort.Tensor('float32', audioCopy, [1, audioCopy.length]);
      const feeds = {
        audio: audioTensor,
        fmin: this._swiftFminTensor || (this._swiftFminTensor = new ort.Tensor('float32', Float32Array.from([46.875]), [])),
        fmax: this._swiftFmaxTensor || (this._swiftFmaxTensor = new ort.Tensor('float32', Float32Array.from([2093.75]), [])),
      };
      res = await this.swiftF0Session.run(feeds);
      if (epochAtStart !== this.epoch || swiftEpochAtStart !== this._swiftEpoch || !this.enableSwiftF0) {
        return;
      }
      const pitches = res.pitch.data;
      const confidences = res.confidence.data;
      const len = pitches.length;
      if (len === 0) return;

      // Read interior frame (len - 4) to avoid right-edge zero-padding confidence dropoff
      const idx = Math.max(0, len - 4);
      const pitchHz = Number(pitches[idx]);
      const confidence = Number(confidences[idx]);

      if (
        Number.isFinite(pitchHz) &&
        pitchHz >= 46.875 &&
        pitchHz <= 2093.75 &&
        confidence >= this.swiftF0ConfidenceThreshold
      ) {
        const midi = hzToMidi(pitchHz);
        const timeSinceVoiced = currentTime - this.swiftLastVoicedTime;
        const isOnset = !this.swiftIsVoiced || timeSinceVoiced > 0.05 || Math.abs(midi - this.swiftLastMidi) >= 0.75;

        this.swiftIsVoiced = true;
        this.swiftLastMidi = midi;
        this.swiftLastVoicedTime = currentTime;

        if (this.onSwiftF0Frame) {
          this.onSwiftF0Frame({
            pitchHz,
            midi,
            confidence,
            isOnset,
            time: currentTime,
          });
        }
      } else if (this.swiftIsVoiced && currentTime - this.swiftLastVoicedTime > 0.04) {
        this.swiftIsVoiced = false;
        if (this.onSwiftF0Frame) {
          this.onSwiftF0Frame({
            pitchHz: 0,
            midi: 0,
            confidence: 0,
            isOnset: false,
            time: currentTime,
            isSilent: true,
          });
        }
      }
    } catch (err) {
      console.warn('[PitchDetector] SwiftF0 inference error:', err);
    } finally {
      try { audioTensor?.dispose?.(); } catch (_) {}
      if (res) {
        try { res.pitch?.dispose?.(); } catch (_) {}
        try { res.confidence?.dispose?.(); } catch (_) {}
      }
      this.swiftF0Evaluating = false;
    }
  }
}
