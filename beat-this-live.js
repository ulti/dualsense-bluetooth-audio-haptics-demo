/**
 * Beat This! Live Zero (ISMIR 2026, CPJKU) — Real-Time Causal Streaming Engine
 *
 * Implements:
 *  1. Anti-aliased, phase-continuous streaming resampler (any input SR -> 22,050 Hz)
 *  2. Exact 1-frame Slaney Log-Mel Spectrogram matching Beat This! preprocessing
 *     (n_fft=1024, hop=441 [50 fps], 128 Slaney mel bins 30..11000 Hz, /sqrt(1024), log1p(1000*x))
 *  3. Static-shape KV-cached + conv-cached causal streaming ONNX inference (T=1 frame per step)
 *  4. Shifted Causal Local Max (SCLM) post-processing (shift=3, lookahead=1) with sub-frame BPM estimation
 *     and downbeat detection.
 */

const TARGET_SR = 22050;
const N_FFT = 1024;
const HOP_LENGTH = 441; // 20.0 ms at 22,050 Hz (50 fps)
const N_FREQS = (N_FFT >> 1) + 1; // 513
const N_MELS = 128;
const F_MIN = 30.0;
const F_MAX = 11000.0;
const LOG_MULTIPLIER = 1000.0;
const INV_SQRT_NFFT = 1 / Math.sqrt(N_FFT);
const WINDOW_SIZE = 256; // sw_attention_window_size of Beat This! Live Zero

// SCLM defaults from CPJKU/beat_this_live (Live Zero: label_shift=-3, sclm_lookahead_size=1)
const DEFAULT_SHIFT = 3;
const DEFAULT_LOOKAHEAD = 1;
const DEFAULT_THRESHOLD = 1.0;
const DEFAULT_COOLDOWN = 5; // 5 frames = 100 ms

function fftInPlace(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
      tmp = im[i]; im[i] = im[j]; im[j] = tmp;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wRe = Math.cos(angle);
    const wIm = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let uRe = 1;
      let uIm = 0;
      for (let j = 0; j < half; j++) {
        const idx1 = i + j;
        const idx2 = idx1 + half;
        const tRe = uRe * re[idx2] - uIm * im[idx2];
        const tIm = uRe * im[idx2] + uIm * re[idx2];
        re[idx2] = re[idx1] - tRe;
        im[idx2] = im[idx1] - tIm;
        re[idx1] += tRe;
        im[idx1] += tIm;
        const nextURe = uRe * wRe - uIm * wIm;
        uIm = uRe * wIm + uIm * wRe;
        uRe = nextURe;
      }
    }
  }
}

function hzToMelSlaney(f) {
  const fSp = 200.0 / 3.0;
  const minLogHz = 1000.0;
  const minLogMel = minLogHz / fSp;
  const logStep = Math.log(6.4) / 27.0;
  return f >= minLogHz ? minLogMel + Math.log(f / minLogHz) / logStep : f / fSp;
}

function melToHzSlaney(m) {
  const fSp = 200.0 / 3.0;
  const minLogHz = 1000.0;
  const minLogMel = minLogHz / fSp;
  const logStep = Math.log(6.4) / 27.0;
  return m >= minLogMel ? minLogHz * Math.exp(logStep * (m - minLogMel)) : fSp * m;
}

/**
 * Builds a sparse representation of the exact torchaudio Slaney mel filterbank
 * (norm=None, 513 FFT bins -> 128 mel bins, 30 Hz..11000 Hz at 22,050 Hz).
 */
function buildSparseSlaneyFilterbank() {
  const allFreqs = new Float64Array(N_FREQS);
  const nyquist = TARGET_SR / 2.0;
  for (let k = 0; k < N_FREQS; k++) {
    allFreqs[k] = (k * nyquist) / (N_FREQS - 1);
  }

  const mMin = hzToMelSlaney(F_MIN);
  const mMax = hzToMelSlaney(F_MAX);
  const fPts = new Float64Array(N_MELS + 2);
  for (let i = 0; i < N_MELS + 2; i++) {
    const m = mMin + ((mMax - mMin) * i) / (N_MELS + 1);
    fPts[i] = melToHzSlaney(m);
  }

  const filters = new Array(N_MELS);
  for (let m = 0; m < N_MELS; m++) {
    const fL = fPts[m];
    const fC = fPts[m + 1];
    const fR = fPts[m + 2];
    let start = -1;
    let end = -1;
    const tmp = [];
    for (let k = 0; k < N_FREQS; k++) {
      const freq = allFreqs[k];
      const down = (freq - fL) / (fC - fL);
      const up = (fR - freq) / (fR - fC);
      const w = Math.max(0.0, Math.min(down, up));
      if (w > 0.0) {
        if (start < 0) start = k;
        end = k;
      }
      tmp.push(w);
    }
    if (start < 0) {
      filters[m] = { start: 0, weights: new Float32Array(0) };
    } else {
      const weights = new Float32Array(end - start + 1);
      for (let k = start; k <= end; k++) {
        weights[k - start] = tmp[k];
      }
      filters[m] = { start, weights };
    }
  }
  return filters;
}

/**
 * 2-section cascaded Butterworth biquad lowpass (4th order) for anti-aliased downsampling.
 */
class LowpassBiquadCascade {
  constructor(sampleRate, cutoffHz = 9600) {
    this.bypass = sampleRate <= TARGET_SR * 1.01;
    // 4th-order Butterworth Q values: 0.54119610 and 1.30656296
    this.sections = [0.54119610, 1.30656296].map((Q) => {
      const w0 = (2 * Math.PI * Math.min(cutoffHz, sampleRate * 0.45)) / sampleRate;
      const cosw0 = Math.cos(w0);
      const sinw0 = Math.sin(w0);
      const alpha = sinw0 / (2 * Q);
      const a0 = 1 + alpha;
      return {
        b0: ((1 - cosw0) * 0.5) / a0,
        b1: (1 - cosw0) / a0,
        b2: ((1 - cosw0) * 0.5) / a0,
        a1: (-2 * cosw0) / a0,
        a2: (1 - alpha) / a0,
        x1: 0, x2: 0, y1: 0, y2: 0,
      };
    });
  }

  reset() {
    for (const s of this.sections) {
      s.x1 = 0; s.x2 = 0; s.y1 = 0; s.y2 = 0;
    }
  }

  processSample(x) {
    if (this.bypass) return x;
    let v = x;
    for (let i = 0; i < this.sections.length; i++) {
      const s = this.sections[i];
      const y = s.b0 * v + s.b1 * s.x1 + s.b2 * s.x2 - s.a1 * s.y1 - s.a2 * s.y2;
      s.x2 = s.x1;
      s.x1 = v;
      s.y2 = s.y1;
      s.y1 = y;
      v = y;
    }
    return v;
  }
}

const STATE_SPECS = [
  { inName: 'conv0_in', outName: 'conv0_out', dims: [1, 1, 128, 2] },
  { inName: 'conv1_in', outName: 'conv1_out', dims: [1, 32, 32, 2] },
  { inName: 'conv2_in', outName: 'conv2_out', dims: [1, 64, 16, 2] },
  { inName: 'conv3_in', outName: 'conv3_out', dims: [1, 128, 8, 2] },
  { inName: 'k0_in', outName: 'k0_out', dims: [32, 1, WINDOW_SIZE, 32] },
  { inName: 'v0_in', outName: 'v0_out', dims: [32, 1, WINDOW_SIZE, 32] },
  { inName: 'k1_in', outName: 'k1_out', dims: [16, 2, WINDOW_SIZE, 32] },
  { inName: 'v1_in', outName: 'v1_out', dims: [16, 2, WINDOW_SIZE, 32] },
  { inName: 'k2_in', outName: 'k2_out', dims: [8, 4, WINDOW_SIZE, 32] },
  { inName: 'v2_in', outName: 'v2_out', dims: [8, 4, WINDOW_SIZE, 32] },
  ...Array.from({ length: 6 }, (_, idx) => {
    const layer = idx + 3;
    return [
      { inName: `k${layer}_in`, outName: `k${layer}_out`, dims: [1, 4, WINDOW_SIZE, 32] },
      { inName: `v${layer}_in`, outName: `v${layer}_out`, dims: [1, 4, WINDOW_SIZE, 32] },
    ];
  }).flat(),
];

export class BeatThisLiveZero {
  constructor(options = {}) {
    this.sampleRate = options.sampleRate || 48000;
    this.threshold = options.threshold ?? DEFAULT_THRESHOLD;
    this.shift = options.shift ?? DEFAULT_SHIFT;
    this.lookahead = options.lookahead ?? DEFAULT_LOOKAHEAD;
    this.cooldown = options.cooldown ?? DEFAULT_COOLDOWN;
    this.dbCooldown = 2 * this.cooldown;
    this.onBeat = options.onBeat || null;

    this.ort = null;
    this.session = null;
    this.ready = false;

    // Continuous anti-aliased resampler (sampleRate -> 22,050 Hz)
    this.lowpass = new LowpassBiquadCascade(this.sampleRate, 9600);
    this.resampleStep = this.sampleRate / TARGET_SR;
    this.resamplePhase = 0;
    this.prevFilteredSample = 0;
    this.hasPrevSample = false;
    this.filteredScratch = new Float32Array(1024);

    // 22,050 Hz STFT circular ring buffer (causal 1024-sample window, 441-sample hop)
    this.pcmWindow = new Float32Array(N_FFT);
    this.pcmWritePos = 0;
    this.pcmFilled = 0;
    this.samplesSinceHop = 0;

    // Periodic Hann window matching torch.hann_window(1024, periodic=True)
    this.hann = new Float32Array(N_FFT);
    for (let i = 0; i < N_FFT; i++) {
      this.hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / N_FFT));
    }
    this.re = new Float32Array(N_FFT);
    this.im = new Float32Array(N_FFT);
    this.mag = new Float32Array(N_FREQS);
    this.melFilters = buildSparseSlaneyFilterbank();

    // Streaming ONNX state & frame queue
    this.state = null;
    this._inFlightState = null;
    this.frameIdx = 0;
    this.frameQueue = [];
    this.maxQueueFrames = 16;
    this.draining = false;
    this.epoch = 0;

    // SCLM sliding window state
    this.winLen = 2 * this.lookahead + 1;
    this.winB = [];
    this.winD = [];
    this.lastBeatFrame = -1e9;
    this.lastDownbeatFrame = -1e9;

    // Sub-frame BPM tracker
    this.recentBeatTimes = [];
    this.bpm = 0;
    this.bpmConfidence = 0;
  }

  async init(ort, modelBytes) {
    this.ort = ort;
    this.session = await ort.InferenceSession.create(modelBytes, {
      executionProviders: ['wasm'],
    });
    this._resetModelState();
    this.ready = true;
  }

  _disposeState(stateObj) {
    if (!stateObj) return;
    for (const key of Object.keys(stateObj)) {
      try {
        stateObj[key]?.dispose?.();
      } catch (_) {}
    }
  }

  _resetModelState() {
    // Do not dispose state tensors currently being read by an in-flight session.run();
    // _drainQueue() will dispose them once session.run() settles.
    if (this.state && this.state !== this._inFlightState) {
      this._disposeState(this.state);
    }
    this.state = null;
    this.frameIdx = 0;
    this.winB = [];
    this.winD = [];
    this.lastBeatFrame = -1e9;
    this.lastDownbeatFrame = -1e9;
    this.recentBeatTimes = [];
    this.bpm = 0;
    this.bpmConfidence = 0;

    if (!this.ort) return;
    const nextState = {};
    for (const spec of STATE_SPECS) {
      let len = 1;
      for (const d of spec.dims) len *= d;
      nextState[spec.inName] = new this.ort.Tensor('float32', new Float32Array(len), spec.dims);
    }
    this.state = nextState;
  }

  reset() {
    this.epoch++;
    this.lowpass.reset();
    this.resamplePhase = 0;
    this.prevFilteredSample = 0;
    this.hasPrevSample = false;
    this.pcmWindow.fill(0);
    this.pcmWritePos = 0;
    this.pcmFilled = 0;
    this.samplesSinceHop = 0;
    this.frameQueue = [];
    this._resetModelState();
  }

  /**
   * Feeds raw mono PCM samples at this.sampleRate with chunk end timestamp `currentTime` (seconds).
   */
  pushAudio(samples, currentTime) {
    if (!this.ready || !samples || samples.length === 0) return;

    const n = samples.length;
    if (this.filteredScratch.length < n) {
      this.filteredScratch = new Float32Array(n);
    }
    const filtered = this.filteredScratch;
    for (let i = 0; i < n; i++) {
      filtered[i] = this.lowpass.processSample(samples[i]);
    }

    const startTime = currentTime - n / this.sampleRate;
    if (!this.hasPrevSample) {
      this.prevFilteredSample = filtered[0];
      this.hasPrevSample = true;
      this.resamplePhase = 0;
    }

    const step = this.resampleStep;
    let phase = this.resamplePhase;
    const limit = n - 1;

    while (phase < limit) {
      const idx = Math.floor(phase);
      const frac = phase - idx;
      const s0 = idx < 0 ? this.prevFilteredSample : filtered[idx];
      const s1 = filtered[idx + 1];
      const sample22k = s0 + (s1 - s0) * frac;

      // O(1) circular push into causal 1024-sample window
      this.pcmWindow[this.pcmWritePos] = sample22k;
      this.pcmWritePos = (this.pcmWritePos + 1) & (N_FFT - 1);
      if (this.pcmFilled < N_FFT) this.pcmFilled++;
      this.samplesSinceHop++;

      if (this.pcmFilled >= N_FFT && this.samplesSinceHop >= HOP_LENGTH) {
        this.samplesSinceHop = 0;
        const sampleTime = startTime + ((phase + 1) / this.sampleRate);
        const melFrame = this._computeLogMelFrame();
        this._enqueueFrame(melFrame, sampleTime);
      }

      phase += step;
    }

    this.prevFilteredSample = filtered[n - 1];
    this.resamplePhase = phase - n;
  }

  _computeLogMelFrame() {
    const re = this.re;
    const im = this.im;
    const win = this.pcmWindow;
    const hann = this.hann;
    const startPos = this.pcmWritePos;
    const mask = N_FFT - 1;
    for (let i = 0; i < N_FFT; i++) {
      re[i] = win[(startPos + i) & mask] * hann[i];
      im[i] = 0;
    }
    fftInPlace(re, im);

    const mag = this.mag;
    for (let k = 0; k < N_FREQS; k++) {
      mag[k] = Math.hypot(re[k], im[k]) * INV_SQRT_NFFT;
    }

    const mel = new Float32Array(N_MELS);
    const filters = this.melFilters;
    for (let m = 0; m < N_MELS; m++) {
      const { start, weights } = filters[m];
      let acc = 0;
      for (let j = 0; j < weights.length; j++) {
        acc += mag[start + j] * weights[j];
      }
      mel[m] = Math.log1p(LOG_MULTIPLIER * acc);
    }
    return mel;
  }

  _enqueueFrame(melFrame, frameEndTime) {
    if (this.frameQueue.length >= this.maxQueueFrames) {
      // Backpressure overflow (e.g. tab was throttled): drop oldest frames and resync
      this.frameQueue.splice(0, this.frameQueue.length - 4);
    }
    this.frameQueue.push({ melFrame, frameEndTime });
    if (!this.draining) {
      this._drainQueue();
    }
  }

  async _drainQueue() {
    if (this.draining || !this.session || !this.ort) return;
    this.draining = true;
    try {
      while (this.frameQueue.length > 0 && this.ready) {
        const epochAtStart = this.epoch;
        const item = this.frameQueue.shift();
        const inFlightState = this.state;
        if (!item || !inFlightState) break;

        let frameTensor = null;
        let idxTensor = null;
        let outMap = null;
        let stateConsumed = false;
        this._inFlightState = inFlightState;
        try {
          frameTensor = new this.ort.Tensor('float32', item.melFrame, [1, 1, N_MELS]);
          idxTensor = new this.ort.Tensor('int64', BigInt64Array.from([BigInt(this.frameIdx)]), [1]);
          const feeds = {
            ...inFlightState,
            frame: frameTensor,
            frame_idx: idxTensor,
          };

          outMap = await this.session.run(feeds);

          // If reset() happened mid-inference, discard stale outputs and dispose detached in-flight state
          if (epochAtStart !== this.epoch || this.state !== inFlightState) {
            this._disposeState(outMap);
            outMap = null;
            continue;
          }

          const beatTensor = outMap.beat;
          const dbTensor = outMap.downbeat;
          const beatLogit = beatTensor.data[0];
          const downbeatLogit = dbTensor.data[0];
          try { beatTensor.dispose?.(); } catch (_) {}
          try { dbTensor.dispose?.(); } catch (_) {}

          const nextState = {};
          for (const spec of STATE_SPECS) {
            nextState[spec.inName] = outMap[spec.outName];
          }
          this.state = nextState;
          stateConsumed = true;
          outMap = null;
          this._disposeState(inFlightState);

          this._processSclm(beatLogit, downbeatLogit, this.frameIdx, item.frameEndTime);
          this.frameIdx++;
        } finally {
          if (this._inFlightState === inFlightState) {
            this._inFlightState = null;
          }
          try { frameTensor?.dispose?.(); } catch (_) {}
          try { idxTensor?.dispose?.(); } catch (_) {}
          if (outMap) {
            this._disposeState(outMap);
          }
          if (!stateConsumed && this.state !== inFlightState) {
            this._disposeState(inFlightState);
          }
        }
      }
    } catch (err) {
      console.warn('[BeatThisLiveZero] Inference error:', err);
    } finally {
      this.draining = false;
    }
  }

  /**
   * Shifted Causal Local Max (SCLM) matching CPJKU/beat_this_live Postprocessor.shifted_causal_local_max
   * with shift=3, lookahead=1 (window length 3, center_idx=1).
   */
  _processSclm(beatLogit, downbeatLogit, t, frameEndTime) {
    this.winB.push(beatLogit);
    this.winD.push(downbeatLogit);
    if (this.winB.length > this.winLen) {
      this.winB.shift();
      this.winD.shift();
    }
    if (this.winB.length < this.winLen) return;

    const cIdx = this.lookahead;
    const cB = this.winB[cIdx];

    let neighMaxB = -Infinity;
    for (let i = 0; i < this.winLen; i++) {
      if (i !== cIdx && this.winB[i] > neighMaxB) {
        neighMaxB = this.winB[i];
      }
    }

    if (cB >= this.threshold && cB >= neighMaxB && (t - this.lastBeatFrame) >= this.cooldown) {
      this.lastBeatFrame = t;

      // Sub-frame parabolic interpolation on 3-point peak for accurate BPM readout
      let subDelta = 0;
      if (this.lookahead >= 1) {
        const bPrev = this.winB[cIdx - 1];
        const bNext = this.winB[cIdx + 1];
        const denom = bPrev - 2 * cB + bNext;
        if (Math.abs(denom) > 1e-6) {
          subDelta = Math.max(-0.5, Math.min(0.5, (0.5 * (bPrev - bNext)) / denom));
        }
      }
      const refinedBeatTime = frameEndTime + subDelta * 0.02;
      this._updateBpm(refinedBeatTime, cB);

      // Downbeat detection (db_anywhere=True in CPJKU/beat_this_live)
      let maxD = -Infinity;
      for (let i = 0; i < this.winLen; i++) {
        if (this.winD[i] > maxD) maxD = this.winD[i];
      }
      let isDownbeat = false;
      if (maxD >= this.threshold && (t - this.lastDownbeatFrame) >= this.dbCooldown) {
        isDownbeat = true;
        this.lastDownbeatFrame = t;
      }

      if (this.onBeat) {
        this.onBeat({
          time: frameEndTime,
          bpm: this.bpm > 0 ? Math.round(this.bpm * 10) / 10 : 0,
          confidence: 1 / (1 + Math.exp(-cB)),
          isDownbeat,
          beatLogit: cB,
          downbeatLogit: maxD,
          mode: 'live-zero',
        });
      }
    }
  }

  _updateBpm(beatTime, beatLogit) {
    const hist = this.recentBeatTimes;
    if (hist.length > 0 && (beatTime - hist[hist.length - 1]) > 2.2) {
      // Silence / track change: restart BPM estimate cleanly
      hist.length = 0;
      this.bpm = 0;
    }
    hist.push(beatTime);
    if (hist.length > 10) hist.shift();

    this.bpmConfidence = 1 / (1 + Math.exp(-beatLogit));

    if (hist.length < 2) return;
    const intervals = [];
    for (let i = 1; i < hist.length; i++) {
      const dt = hist[i] - hist[i - 1];
      if (dt >= 0.25 && dt <= 1.5) intervals.push(dt);
    }
    if (intervals.length === 0) return;

    intervals.sort((a, b) => a - b);
    const mid = intervals.length >> 1;
    const medIbi = intervals.length % 2 === 1
      ? intervals[mid]
      : 0.5 * (intervals[mid - 1] + intervals[mid]);
    const rawBpm = 60 / medIbi;

    if (this.bpm <= 0) {
      this.bpm = rawBpm;
    } else {
      const relDiff = Math.abs(rawBpm - this.bpm) / this.bpm;
      if (relDiff < 0.08) {
        this.bpm = this.bpm * 0.7 + rawBpm * 0.3;
      } else {
        // Tempo change or initial octave lock: adapt rapidly
        this.bpm = this.bpm * 0.35 + rawBpm * 0.65;
      }
    }
  }

  /**
   * Returns a promise that resolves once all currently queued frames have been evaluated.
   * Useful for deterministic testing.
   */
  async flush() {
    while (this.draining || this.frameQueue.length > 0) {
      await new Promise((r) => setTimeout(r, 2));
    }
  }
}
