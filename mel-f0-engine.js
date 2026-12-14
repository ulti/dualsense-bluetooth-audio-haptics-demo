import { hzToMidi } from './pitch-utils.js';

const TARGET_SR = 16000;
const N_FFT = 1024;
const N_BINS = N_FFT / 2 + 1; // 513
const HOP_LENGTH = 160; // 10 ms at 16 kHz
const N_MELS = 128;
const N_CLASS = 360;

/**
 * Pure-JS in-place radix-2 Cooley-Tukey FFT (N must be power of 2).
 */
function buildFft1024() {
  const n = N_FFT;
  const rev = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < 10; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = r;
  }
  const cosTable = new Float32Array(n / 2);
  const sinTable = new Float32Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    const angle = (-2 * Math.PI * i) / n;
    cosTable[i] = Math.cos(angle);
    sinTable[i] = Math.sin(angle);
  }
  return function fftInPlace(re, im) {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        const tr = re[i];
        re[i] = re[j];
        re[j] = tr;
        const ti = im[i];
        im[i] = im[j];
        im[j] = ti;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0; j < half; j++) {
          const idx = j * step;
          const wr = cosTable[idx];
          const wi = sinTable[idx];
          const u = i + j;
          const v = u + half;
          const tr = wr * re[v] - wi * im[v];
          const ti = wr * im[v] + wi * re[v];
          re[v] = re[u] - tr;
          im[v] = im[u] - ti;
          re[u] += tr;
          im[u] += ti;
        }
      }
    }
  };
}

/**
 * Build exact librosa.filters.mel filterbank (norm='slaney') for either
 * Slaney mel scale (htk=false, FCPE) or HTK mel scale (htk=true, RMVPE).
 */
function buildLibrosaMelBasis({ sr = TARGET_SR, nFft = N_FFT, nMels = N_MELS, fmin = 0, fmax = 8000, htk = false }) {
  const nBins = nFft / 2 + 1;

  const hzToMel = (f) => {
    if (htk) {
      return 2595.0 * Math.log10(1.0 + f / 700.0);
    }
    const fMin = 0.0;
    const fSp = 200.0 / 3.0;
    const minLogHz = 1000.0;
    const minLogMel = (minLogHz - fMin) / fSp;
    const logStep = Math.log(6.4) / 27.0;
    return f >= minLogHz ? minLogMel + Math.log(f / minLogHz) / logStep : (f - fMin) / fSp;
  };

  const melToHz = (m) => {
    if (htk) {
      return 700.0 * (Math.pow(10.0, m / 2595.0) - 1.0);
    }
    const fMin = 0.0;
    const fSp = 200.0 / 3.0;
    const minLogHz = 1000.0;
    const minLogMel = (minLogHz - fMin) / fSp;
    const logStep = Math.log(6.4) / 27.0;
    return m >= minLogMel ? minLogHz * Math.exp(logStep * (m - minLogMel)) : fMin + fSp * m;
  };

  const minMel = hzToMel(fmin);
  const maxMel = hzToMel(fmax);
  const melPoints = new Float64Array(nMels + 2);
  for (let i = 0; i < nMels + 2; i++) {
    melPoints[i] = melToHz(minMel + ((maxMel - minMel) * i) / (nMels + 1));
  }

  const fftFreqs = new Float64Array(nBins);
  for (let k = 0; k < nBins; k++) {
    fftFreqs[k] = (k * sr) / nFft;
  }

  // Sparse row representation for fast dot-product per frame
  const rows = new Array(nMels);
  for (let m = 0; m < nMels; m++) {
    const fLeft = melPoints[m];
    const fCenter = melPoints[m + 1];
    const fRight = melPoints[m + 2];
    const enorm = 2.0 / (fRight - fLeft); // Slaney area normalization
    const indices = [];
    const weights = [];
    for (let k = 0; k < nBins; k++) {
      const f = fftFreqs[k];
      const lower = (f - fLeft) / (fCenter - fLeft);
      const upper = (fRight - f) / (fRight - fCenter);
      const w = Math.max(0, Math.min(lower, upper)) * enorm;
      if (w > 0) {
        indices.push(k);
        weights.push(w);
      }
    }
    rows[m] = {
      indices: Uint16Array.from(indices),
      weights: Float32Array.from(weights),
    };
  }
  return rows;
}

/**
 * Anti-aliased phase-continuous resampler from `inRate` -> 16000 Hz using a windowed-sinc FIR kernel.
 */
class AntiAliasedResampler16k {
  constructor(inRate = 48000, targetRate = TARGET_SR) {
    this.inRate = inRate;
    this.targetRate = targetRate;
    this.step = inRate / targetRate;
    this.halfTaps = 16; // 33-tap kernel
    this.cutoffRatio = Math.min(0.45, (targetRate * 0.45) / inRate);
    this.tail = new Float32Array(this.halfTaps * 2 + 2);
    this.tailLen = 0;
    this.phase = 0;
  }

  reset() {
    this.tailLen = 0;
    this.phase = 0;
  }

  process(input) {
    if (this.inRate === this.targetRate) {
      return input;
    }
    const half = this.halfTaps;
    const totalLen = this.tailLen + input.length;
    const buf = new Float32Array(totalLen);
    if (this.tailLen > 0) {
      buf.set(this.tail.subarray(0, this.tailLen), 0);
    }
    buf.set(input, this.tailLen);

    const usableEnd = totalLen - half - 1;
    if (usableEnd <= half) {
      this.tail = buf.slice(0);
      this.tailLen = buf.length;
      return new Float32Array(0);
    }

    const startPos = Math.max(half, this.phase);
    const estOut = Math.max(0, Math.floor((usableEnd - startPos) / this.step) + 1);
    const out = new Float32Array(estOut);
    const fc = this.cutoffRatio;
    const twoPiFc = 2 * Math.PI * fc;
    let pos = startPos;
    let outIdx = 0;

    while (pos < usableEnd && outIdx < estOut) {
      const center = Math.floor(pos);
      const frac = pos - center;
      let acc = 0;
      let wSum = 0;
      for (let k = -half; k <= half; k++) {
        const x = k - frac;
        const win = 0.54 + 0.46 * Math.cos((Math.PI * x) / (half + 1));
        const sinc = Math.abs(x) < 1e-6 ? 2 * fc : Math.sin(twoPiFc * x) / (Math.PI * x);
        const w = sinc * win;
        acc += buf[center + k] * w;
        wSum += w;
      }
      out[outIdx++] = wSum > 0 ? acc / wSum : 0;
      pos += this.step;
    }

    const keepFrom = Math.max(0, Math.floor(pos) - half);
    this.tailLen = totalLen - keepFrom;
    if (this.tail.length < this.tailLen) {
      this.tail = new Float32Array(this.tailLen);
    }
    this.tail.set(buf.subarray(keepFrom), 0);
    this.phase = pos - keepFrom;

    return outIdx === out.length ? out : out.subarray(0, outIdx);
  }
}

/**
 * Shared live streaming ONNX engine for FCPE (MIT) and RMVPE (Apache-2.0 / MIT weights).
 * Computes incremental 16 kHz / 10 ms log-mel frames, runs sliding-window ONNX inference
 * (preferring WebGPU with automatic WASM fallback), and emits every newly decoded 10 ms
 * pitch frame with its exact audio timestamp so vibrato and glides render at full 100 Hz resolution.
 */
export class MelF0Engine {
  constructor({
    mode = 'fcpe', // 'fcpe' | 'rmvpe'
    sampleRate = 48000,
    onFrame = null,
  }) {
    this.mode = mode;
    this.sampleRate = sampleRate;
    this.onFrame = onFrame;

    this.isRmvpe = mode === 'rmvpe';
    // RMVPE requires T to be a multiple of 32 (64 frames = 640 ms); FCPE runs well at 48 frames (480 ms)
    this.windowFrames = this.isRmvpe ? 64 : 48;
    // Right-edge lookahead margin (30 ms) to avoid frame-edge confidence dropoff
    this.edgeMargin = this.isRmvpe ? 3 : 2;
    this.minNewFrames = 4; // evaluate at most every 40 ms (or immediately after slower WASM eval finishes)
    this.voicingThreshold = this.isRmvpe ? 0.03 : 0.015;

    this.fft = buildFft1024();
    this.hann = new Float32Array(N_FFT);
    for (let i = 0; i < N_FFT; i++) {
      this.hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / N_FFT));
    }
    this.fftRe = new Float32Array(N_FFT);
    this.fftIm = new Float32Array(N_FFT);
    this.mag = new Float32Array(N_BINS);

    this.melRows = buildLibrosaMelBasis({
      sr: TARGET_SR,
      nFft: N_FFT,
      nMels: N_MELS,
      fmin: this.isRmvpe ? 30 : 0,
      fmax: 8000,
      htk: this.isRmvpe,
    });

    // Exact 360-bin cent tables matching torchfcpe and RVC RMVPE
    this.centTable = new Float64Array(N_CLASS);
    if (this.isRmvpe) {
      for (let i = 0; i < N_CLASS; i++) {
        this.centTable[i] = 20.0 * i + 1997.3794084376191;
      }
    } else {
      const cMin = 1200.0 * Math.log2(32.70 / 10.0);
      const cMax = 1200.0 * Math.log2(1975.5 / 10.0);
      for (let i = 0; i < N_CLASS; i++) {
        this.centTable[i] = cMin + ((cMax - cMin) * i) / (N_CLASS - 1);
      }
    }

    this.resampler = new AntiAliasedResampler16k(sampleRate, TARGET_SR);

    // 16 kHz PCM ring buffer for 1024-pt STFT frames with 160-sample hop
    this.pcmQueue = new Float32Array(N_FFT * 4);
    this.pcmLen = 0;
    this.pcmEndTime = 0;

    // Rolling ring of computed 128-bin log-mel frames + their audio timestamps
    this.melHistory = new Float32Array(this.windowFrames * N_MELS);
    this.melTimes = new Float64Array(this.windowFrames);
    this.melFrameCount = 0; // total mel frames produced since reset
    this.lastEvalFrameCount = 0;
    this.lastEmittedFrameIndex = -1;

    // ONNX session state
    this.ort = null;
    this.session = null;
    this._cachedModelBytes = null;
    this._verifiedFirstRun = false;
    this.provider = 'wasm';
    this.ready = false;
    this.evaluating = false;
    this.epoch = 0;

    // Voicing / onset tracking
    this.isVoiced = false;
    this.lastVoicedTime = -1;
    this.lastMidi = -1;
  }

  async init(ort, modelBytes) {
    this.ort = ort;
    const bytes = modelBytes instanceof Uint8Array ? modelBytes : new Uint8Array(modelBytes);
    this._cachedModelBytes = bytes;
    this._verifiedFirstRun = false;

    // Prefer WebGPU when available (especially beneficial for 87 MB RMVPE), else clean WASM fallback
    const canTryWebGpu = typeof navigator !== 'undefined' && Boolean(navigator.gpu);
    if (canTryWebGpu) {
      try {
        this.session = await ort.InferenceSession.create(bytes, {
          executionProviders: ['webgpu', 'wasm'],
        });
        this.provider = 'webgpu';
        this.ready = true;
        console.log(`[MelF0Engine:${this.mode}] Initialized with WebGPU/WASM execution provider.`);
        return;
      } catch (err) {
        console.warn(`[MelF0Engine:${this.mode}] WebGPU session creation failed, falling back to WASM:`, err);
      }
    }

    this.session = await ort.InferenceSession.create(bytes, {
      executionProviders: ['wasm'],
    });
    this.provider = 'wasm';
    this.ready = true;
    console.log(`[MelF0Engine:${this.mode}] Initialized with WASM execution provider.`);
  }

  reset() {
    this.epoch++;
    this.resampler.reset();
    this.pcmLen = 0;
    this.pcmEndTime = 0;
    this.melHistory.fill(-11.5129); // ln(1e-5)
    this.melTimes.fill(0);
    this.melFrameCount = 0;
    this.lastEvalFrameCount = 0;
    this.lastEmittedFrameIndex = -1;
    this.isVoiced = false;
    this.lastVoicedTime = -1;
    this.lastMidi = -1;
  }

  /**
   * Feed a chunk of mono float32 audio at `this.sampleRate`.
   * @param {Float32Array} samples
   * @param {number} currentTime - AudioContext.currentTime at the end of `samples`
   */
  processAudio(samples, currentTime) {
    if (!this.ready || !samples || samples.length === 0) return;

    const resampled = this.resampler.process(samples);
    if (resampled.length === 0) return;

    if (this.pcmLen + resampled.length > this.pcmQueue.length) {
      const next = new Float32Array(Math.max(this.pcmQueue.length * 2, this.pcmLen + resampled.length));
      next.set(this.pcmQueue.subarray(0, this.pcmLen), 0);
      this.pcmQueue = next;
    }
    this.pcmQueue.set(resampled, this.pcmLen);
    this.pcmLen += resampled.length;
    this.pcmEndTime = currentTime;

    // Extract as many 1024-sample STFT frames (hop 160 = 10 ms) as available
    let consumed = 0;
    while (this.pcmLen - consumed >= N_FFT) {
      const frameCenterOffsetSamples = this.pcmLen - (consumed + N_FFT / 2);
      const frameTime = this.pcmEndTime - frameCenterOffsetSamples / TARGET_SR;
      this._pushMelFrame(this.pcmQueue, consumed, frameTime);
      consumed += HOP_LENGTH;
    }
    if (consumed > 0) {
      this.pcmQueue.copyWithin(0, consumed, this.pcmLen);
      this.pcmLen -= consumed;
    }

    const newFrames = this.melFrameCount - this.lastEvalFrameCount;
    if (!this.evaluating && this.melFrameCount >= this.windowFrames && newFrames >= this.minNewFrames) {
      this.lastEvalFrameCount = this.melFrameCount;
      this._evaluateWindow();
    }
  }

  _pushMelFrame(buf, offset, frameTime) {
    const re = this.fftRe;
    const im = this.fftIm;
    const hann = this.hann;
    for (let i = 0; i < N_FFT; i++) {
      re[i] = buf[offset + i] * hann[i];
      im[i] = 0;
    }
    this.fft(re, im);

    const eps = this.isRmvpe ? 0 : 1e-9;
    const mag = this.mag;
    for (let k = 0; k < N_BINS; k++) {
      mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k] + eps);
    }

    // Shift melHistory left by 1 frame (tiny: 64*128 floats = 32 KB)
    const W = this.windowFrames;
    this.melHistory.copyWithin(0, N_MELS, W * N_MELS);
    this.melTimes.copyWithin(0, 1, W);

    const dstOffset = (W - 1) * N_MELS;
    for (let m = 0; m < N_MELS; m++) {
      const { indices, weights } = this.melRows[m];
      let sum = 0;
      for (let j = 0; j < indices.length; j++) {
        sum += mag[indices[j]] * weights[j];
      }
      this.melHistory[dstOffset + m] = Math.log(sum > 1e-5 ? sum : 1e-5);
    }
    this.melTimes[W - 1] = frameTime;
    this.melFrameCount++;
  }

  async _evaluateWindow() {
    if (!this.session || !this.ort) return;
    this.evaluating = true;

    const epochAtStart = this.epoch;
    const W = this.windowFrames;
    const snapshotEndCount = this.melFrameCount;
    const snapshotTimes = this.melTimes.slice(0);
    let inputTensor = null;
    let res = null;

    if (this.isRmvpe) {
      // RMVPE expects [1, 128, W] (channels-first)
      const melCF = new Float32Array(N_MELS * W);
      for (let t = 0; t < W; t++) {
        const srcBase = t * N_MELS;
        for (let m = 0; m < N_MELS; m++) {
          melCF[m * W + t] = this.melHistory[srcBase + m];
        }
      }
      inputTensor = new this.ort.Tensor('float32', melCF, [1, N_MELS, W]);
    } else {
      // FCPE expects [1, W, 128] (time-first)
      const melTF = this.melHistory.slice(0);
      inputTensor = new this.ort.Tensor('float32', melTF, [1, W, N_MELS]);
    }

    try {
      try {
        res = await this.session.run({ mel: inputTensor });
      } catch (runErr) {
        if (this.provider === 'webgpu' && this._cachedModelBytes) {
          console.warn(`[MelF0Engine:${this.mode}] WebGPU run failed, falling back to WASM:`, runErr);
          const oldSession = this.session;
          this.session = null;
          try { await oldSession?.release?.(); } catch (_) {}
          this.session = await this.ort.InferenceSession.create(this._cachedModelBytes, {
            executionProviders: ['wasm'],
          });
          this.provider = 'wasm';
          res = await this.session.run({ mel: inputTensor });
        } else {
          throw runErr;
        }
      }
      const probsTensor = res.probs;
      const probs = typeof probsTensor.getData === 'function' ? await probsTensor.getData() : probsTensor.data;
      if (!this._verifiedFirstRun) {
        this._verifiedFirstRun = true;
        this._cachedModelBytes = null;
      }

      // Discard stale window outputs if reset() occurred while inference was pending
      if (epochAtStart !== this.epoch) return;

      // Emit every newly decoded interior frame from lastEmittedFrameIndex+1 .. (snapshotEndCount - 1 - edgeMargin)
      const windowStartGlobal = snapshotEndCount - W;
      const latestSafeGlobal = snapshotEndCount - 1 - this.edgeMargin;
      const firstGlobal = Math.max(windowStartGlobal + this.edgeMargin, this.lastEmittedFrameIndex + 1);

      for (let gIdx = firstGlobal; gIdx <= latestSafeGlobal; gIdx++) {
        if (epochAtStart !== this.epoch) return;
        const localT = gIdx - windowStartGlobal;
        if (localT < 0 || localT >= W) continue;
        this._decodeAndEmitFrame(probs, localT * N_CLASS, snapshotTimes[localT]);
        this.lastEmittedFrameIndex = gIdx;
      }
    } catch (err) {
      console.warn(`[MelF0Engine:${this.mode}] Inference error:`, err);
    } finally {
      try { inputTensor?.dispose?.(); } catch (_) {}
      if (res) {
        for (const key of Object.keys(res)) {
          try { res[key]?.dispose?.(); } catch (_) {}
        }
      }
      this.evaluating = false;
    }
  }

  _decodeAndEmitFrame(probs, baseOffset, frameTime) {
    let maxIdx = 0;
    let maxProb = -1;
    for (let i = 0; i < N_CLASS; i++) {
      const p = probs[baseOffset + i];
      if (p > maxProb) {
        maxProb = p;
        maxIdx = i;
      }
    }

    if (maxProb > this.voicingThreshold) {
      const c0 = Math.max(0, maxIdx - 4);
      const c1 = Math.min(N_CLASS - 1, maxIdx + 4);
      let prodSum = 0;
      let wSum = 0;
      for (let i = c0; i <= c1; i++) {
        const w = probs[baseOffset + i];
        prodSum += w * this.centTable[i];
        wSum += w;
      }
      const cents = wSum > 1e-9 ? prodSum / wSum : this.centTable[maxIdx];
      const pitchHz = 10.0 * Math.pow(2.0, cents / 1200.0);

      if (Number.isFinite(pitchHz) && pitchHz >= 32 && pitchHz <= 2093.75) {
        const midi = hzToMidi(pitchHz);
        const timeSinceVoiced = frameTime - this.lastVoicedTime;
        const isOnset =
          !this.isVoiced ||
          timeSinceVoiced > 0.06 ||
          Math.abs(midi - this.lastMidi) >= 0.75;

        this.isVoiced = true;
        this.lastVoicedTime = frameTime;
        this.lastMidi = midi;

        // Normalize sigmoid peak confidence smoothly into [0.45, 1.0] for visualizer strength scaling
        const normConf = Math.max(0, Math.min(1, Math.pow(maxProb, 0.45)));

        if (this.onFrame) {
          this.onFrame({
            pitchHz,
            midi,
            confidence: normConf,
            isOnset,
            time: frameTime,
          });
        }
        return;
      }
    }

    if (this.isVoiced && frameTime - this.lastVoicedTime > 0.04) {
      this.isVoiced = false;
      if (this.onFrame) {
        this.onFrame({
          pitchHz: 0,
          midi: 0,
          confidence: 0,
          isOnset: false,
          time: frameTime,
          isSilent: true,
        });
      }
    }
  }
}
