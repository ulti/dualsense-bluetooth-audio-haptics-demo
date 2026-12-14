/**
 * JIT-MPE (Just-in-Time Multi-Pitch Estimation, Kobayashi 2026, Frieve-A/jit-mpe)
 * Real-Time Causal Streaming Engine (System S, seed 1)
 *
 * Implements:
 *  1. Anti-aliased, phase-continuous streaming resampler (input SR -> 44,100 Hz)
 *  2. Exact causal dual asymmetric-window log-frequency frontend (300 bands, 3 bins/semitone,
 *     short 3763-sample / 4096-FFT + long 15053-sample / 16384-FFT, hop 882 [20 ms / 50 fps])
 *  3. Exact 4-harmonic parabolic fine-pitch offset estimation (20-cent cells from long-window FFT)
 *  4. Static-shape stateful ONNX streaming inference (8 causal conv caches + 88x64 GRU state)
 *  5. Calibrated delay-head decoding (delay=2 [40 ms] for 50 ms deadline accuracy) + neural onset head
 */

const TARGET_SR = 44100;
const HOP = 882; // 20.0 ms at 44,100 Hz (50 fps)
const GAIN = 1e4;
const LOWEST_MIDI = 21;
const HIGHEST_MIDI = 120;
const BINS_PER_SEMITONE = 3;
const BANDS = (HIGHEST_MIDI - LOWEST_MIDI + 1) * BINS_PER_SEMITONE; // 300
const NOTES = 88; // MIDI 21..108
const SILENCE_VAR_FLOOR = 2.511886431509582e-10; // -96 dBFS

// Asymmetric window specs from jit_mpe/frontend.py (channels 2 and 3 used by System S)
const SHORT_LEN = Math.round((4096 / 48) * TARGET_SR / 1000); // 3763
const SHORT_FALL = Math.round(10 * TARGET_SR / 1000);          // 441
const SHORT_NFFT = 4096;

const LONG_LEN = Math.round((16384 / 48) * TARGET_SR / 1000); // 15053
const LONG_FALL = Math.round(20 * TARGET_SR / 1000);          // 882
const LONG_NFFT = 16384;

// Delays in System S: presence heads -> (0, 1, 2, 4, 8); onset heads -> (1, 2, 4)
const DELAYS = [0, 1, 2, 4, 8];
const DEFAULT_HEAD_INDEX = 2; // delay = 2 frames (40 ms, optimal 50 ms deadline head)
const ONSET_INDEX_FOR_DELAY_2 = 1; // ONSET_DELAYS[1] == 2

function midiToHz(m) {
  return 440.0 * Math.pow(2.0, (m - 69.0) / 12.0);
}

/**
 * Iterative radix-2 Cooley-Tukey FFT with precomputed bit-reversal and twiddle tables
 * for fast repeated 4096-pt and 16384-pt transforms.
 */
class FastFFT {
  constructor(n) {
    this.n = n;
    this.bitRev = new Uint32Array(n);
    const bits = Math.round(Math.log2(n));
    for (let i = 0; i < n; i++) {
      let x = i;
      let rev = 0;
      for (let b = 0; b < bits; b++) {
        rev = (rev << 1) | (x & 1);
        x >>= 1;
      }
      this.bitRev[i] = rev;
    }
    this.cosTable = new Float64Array(n >> 1);
    this.sinTable = new Float64Array(n >> 1);
    for (let k = 0; k < (n >> 1); k++) {
      const angle = (-2 * Math.PI * k) / n;
      this.cosTable[k] = Math.cos(angle);
      this.sinTable[k] = Math.sin(angle);
    }
  }

  transform(re, im) {
    const n = this.n;
    const bitRev = this.bitRev;
    for (let i = 0; i < n; i++) {
      const j = bitRev[i];
      if (i < j) {
        let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
        tmp = im[i]; im[i] = im[j]; im[j] = tmp;
      }
    }
    const cosTable = this.cosTable;
    const sinTable = this.sinTable;
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const step = n / len;
      for (let i = 0; i < n; i += len) {
        for (let j = 0, tw = 0; j < half; j++, tw += step) {
          const idx1 = i + j;
          const idx2 = idx1 + half;
          const wr = cosTable[tw];
          const wi = sinTable[tw];
          const vr = re[idx2] * wr - im[idx2] * wi;
          const vi = re[idx2] * wi + im[idx2] * wr;
          re[idx2] = re[idx1] - vr;
          im[idx2] = im[idx1] - vi;
          re[idx1] += vr;
          im[idx1] += vi;
        }
      }
    }
  }
}

function buildAsymWindow(n, fallSamples) {
  const nr = n - fallSamples;
  const w = new Float32Array(n);
  let sum = 0;
  for (let i = 0; i < nr; i++) {
    const v = 0.5 * (1 - Math.cos((Math.PI * (i + 0.5)) / nr));
    w[i] = v;
    sum += v;
  }
  for (let i = 0; i < fallSamples; i++) {
    const v = 0.5 * (1 + Math.cos((Math.PI * (i + 0.5)) / fallSamples));
    w[nr + i] = v;
    sum += v;
  }
  const invSum = 1 / sum;
  for (let i = 0; i < n; i++) {
    w[i] *= invSum;
  }
  return w;
}

/**
 * Exact sparse log-frequency projection matrix matching jit_mpe/frontend.py::logfreq_matrix.
 */
function buildSparseLogFreqMatrix(nfft) {
  const nBins = (nfft >> 1) + 1;
  const df = TARGET_SR / nfft;
  const filters = new Array(BANDS);

  for (let k = 0; k < BANDS; k++) {
    const centre = LOWEST_MIDI + (k - (BINS_PER_SEMITONE - 1) / 2) / BINS_PER_SEMITONE;
    const fc = midiToHz(centre);
    const fl = midiToHz(centre - 1.0 / BINS_PER_SEMITONE);
    const fh = midiToHz(centre + 1.0 / BINS_PER_SEMITONE);

    if ((fh - fl) * 0.5 > df) {
      const start = Math.max(0, Math.floor(fl / df));
      const end = Math.min(nBins - 1, Math.ceil(fh / df));
      const tmp = [];
      let triSum = 0;
      let firstNz = -1;
      let lastNz = -1;
      for (let b = start; b <= end; b++) {
        const fb = b * df;
        const tri = Math.max(0, Math.min((fb - fl) / (fc - fl), (fh - fb) / (fh - fc)));
        tmp.push(tri);
        if (tri > 0) {
          triSum += tri;
          if (firstNz < 0) firstNz = b;
          lastNz = b;
        }
      }
      if (triSum > 0 && firstNz >= 0) {
        const weights = new Float32Array(lastNz - firstNz + 1);
        for (let b = firstNz; b <= lastNz; b++) {
          weights[b - firstNz] = tmp[b - start] / triSum;
        }
        filters[k] = { start: firstNz, weights };
        continue;
      }
    }

    const j = fc / df;
    const j0 = Math.floor(j);
    const frac = j - j0;
    if (j0 >= 0 && j0 + 1 < nBins) {
      filters[k] = { start: j0, weights: Float32Array.from([1 - frac, frac]) };
    } else if (j0 >= 0 && j0 < nBins) {
      filters[k] = { start: j0, weights: Float32Array.from([1]) };
    } else {
      filters[k] = { start: 0, weights: new Float32Array(0) };
    }
  }
  return filters;
}

/**
 * 4th-order Butterworth lowpass cascade for anti-aliased downsampling (e.g. 48 kHz -> 44.1 kHz).
 */
class LowpassBiquadCascade {
  constructor(sampleRate, cutoffHz = 19500) {
    this.bypass = sampleRate <= TARGET_SR * 1.01;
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
  { inName: 'conv0_in', outName: 'conv0_out', dims: [1, 2, 2, BANDS] },
  ...Array.from({ length: 7 }, (_, idx) => ({
    inName: `conv${idx + 1}_in`,
    outName: `conv${idx + 1}_out`,
    dims: [1, 24, 2, BANDS],
  })),
  { inName: 'gru_h_in', outName: 'gru_h_out', dims: [NOTES, 64] },
];

export class JitMpeEngine {
  constructor(options = {}) {
    this.sampleRate = options.sampleRate || 48000;
    this.headIndex = options.headIndex ?? DEFAULT_HEAD_INDEX;
    this.delayFrames = DELAYS[this.headIndex] ?? 2;
    this.logitThreshold = options.logitThreshold ?? 0.0; // calibrated: logit >= 0.0
    this.onFrame = options.onFrame || null;

    this.ort = null;
    this.session = null;
    this.ready = false;

    // Continuous resampler (sampleRate -> 44,100 Hz)
    this.lowpass = new LowpassBiquadCascade(this.sampleRate, 19500);
    this.resampleStep = this.sampleRate / TARGET_SR;
    this.resamplePhase = 0;
    this.prevFilteredSample = 0;
    this.hasPrevSample = false;
    this.filteredScratch = new Float32Array(1024);

    // Circular PCM history at 44,100 Hz (LONG_LEN = 15053 samples)
    this.pcmRing = new Float32Array(LONG_LEN);
    this.pcmWritePos = 0;
    this.samplesSinceHop = 0;

    // Asymmetric windows & FFT scratch buffers
    this.shortWin = buildAsymWindow(SHORT_LEN, SHORT_FALL);
    this.longWin = buildAsymWindow(LONG_LEN, LONG_FALL);
    this.shortFft = new FastFFT(SHORT_NFFT);
    this.longFft = new FastFFT(LONG_NFFT);
    this.shortRe = new Float32Array(SHORT_NFFT);
    this.shortIm = new Float32Array(SHORT_NFFT);
    this.shortMag = new Float32Array((SHORT_NFFT >> 1) + 1);
    this.longRe = new Float32Array(LONG_NFFT);
    this.longIm = new Float32Array(LONG_NFFT);
    this.longMag = new Float32Array((LONG_NFFT >> 1) + 1);

    this.shortFilters = buildSparseLogFreqMatrix(SHORT_NFFT);
    this.longFilters = buildSparseLogFreqMatrix(LONG_NFFT);

    // Precompute harmonic search bin ranges for fine_offsets (long window)
    const longDf = TARGET_SR / LONG_NFFT;
    const longMaxBin = (LONG_NFFT >> 1) - 1;
    const centFactor = Math.pow(2, 60 / 1200) - 1;
    this.fineHarmonics = Array.from({ length: NOTES }, (_, p) => {
      const f0 = midiToHz(LOWEST_MIDI + p);
      const specs = [];
      for (let h = 1; h <= 4; h++) {
        const center = f0 * h;
        if (center >= TARGET_SR * 0.45) break;
        const width = Math.max(center * centFactor, longDf);
        const first = Math.max(1, Math.floor((center - width) / longDf + 0.5));
        const last = Math.min(longMaxBin, Math.floor((center + width) / longDf + 0.5));
        if (first <= last) {
          specs.push({ center, first, last });
        }
      }
      return specs;
    });

    // Streaming ONNX state & frame queue
    this.state = null;
    this._inFlightState = null;
    this.frameQueue = [];
    this.maxQueueFrames = 16;
    this.draining = false;
    this.epoch = 0;

    // Delay-aligned history buffers (for delayFrames lookback of fine offsets, silence, timestamp)
    this.metaHistory = [];
    this.prevActiveMidis = new Set();
    this.prevOnsetMidis = new Set();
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
    if (this.state && this.state !== this._inFlightState) {
      this._disposeState(this.state);
    }
    this.state = null;
    this.metaHistory = [];
    this.prevActiveMidis.clear();
    this.prevOnsetMidis.clear();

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
    this.pcmRing.fill(0);
    this.pcmWritePos = 0;
    this.samplesSinceHop = 0;
    this.frameQueue = [];
    this._resetModelState();
  }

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
      const s44k = s0 + (s1 - s0) * frac;

      this.pcmRing[this.pcmWritePos] = s44k;
      this.pcmWritePos = (this.pcmWritePos + 1) % LONG_LEN;
      this.samplesSinceHop++;

      if (this.samplesSinceHop >= HOP) {
        this.samplesSinceHop = 0;
        const frameEndTime = startTime + ((phase + 1) / this.sampleRate);
        const framePack = this._computeFrontendFrame(frameEndTime);
        this._enqueueFrame(framePack);
      }

      phase += step;
    }

    this.prevFilteredSample = filtered[n - 1];
    this.resamplePhase = phase - n;
  }

  _computeFrontendFrame(frameEndTime) {
    const ring = this.pcmRing;
    const writePos = this.pcmWritePos;

    // 1. Short asymmetric window (last SHORT_LEN samples) + short-window variance silence gate
    const sRe = this.shortRe;
    const sIm = this.shortIm;
    const sWin = this.shortWin;
    let shortStart = writePos - SHORT_LEN;
    if (shortStart < 0) shortStart += LONG_LEN;

    let sum = 0;
    let sumSq = 0;
    for (let i = 0; i < SHORT_LEN; i++) {
      const sample = ring[(shortStart + i) % LONG_LEN];
      sum += sample;
      sumSq += sample * sample;
      sRe[i] = sample * sWin[i];
      sIm[i] = 0;
    }
    for (let i = SHORT_LEN; i < SHORT_NFFT; i++) {
      sRe[i] = 0;
      sIm[i] = 0;
    }
    const mean = sum / SHORT_LEN;
    const variance = sumSq / SHORT_LEN - mean * mean;
    const isSilent = variance < SILENCE_VAR_FLOOR;

    this.shortFft.transform(sRe, sIm);
    const sMag = this.shortMag;
    const sBins = (SHORT_NFFT >> 1) + 1;
    for (let k = 0; k < sBins; k++) {
      sMag[k] = Math.hypot(sRe[k], sIm[k]);
    }

    // 2. Long asymmetric window (all LONG_LEN samples starting at writePos = oldest)
    const lRe = this.longRe;
    const lIm = this.longIm;
    const lWin = this.longWin;
    let idx = writePos;
    for (let i = 0; i < LONG_LEN; i++) {
      lRe[i] = ring[idx] * lWin[i];
      lIm[i] = 0;
      idx++;
      if (idx === LONG_LEN) idx = 0;
    }
    for (let i = LONG_LEN; i < LONG_NFFT; i++) {
      lRe[i] = 0;
      lIm[i] = 0;
    }
    this.longFft.transform(lRe, lIm);
    const lMag = this.longMag;
    const lBins = (LONG_NFFT >> 1) + 1;
    for (let k = 0; k < lBins; k++) {
      lMag[k] = Math.hypot(lRe[k], lIm[k]);
    }

    // 3. Project both spectra onto 300 log-frequency bands -> Float32Array(2 * 300)
    const features = new Float32Array(2 * BANDS);
    const sFilters = this.shortFilters;
    const lFilters = this.longFilters;
    for (let b = 0; b < BANDS; b++) {
      const sf = sFilters[b];
      let sAcc = 0;
      for (let j = 0; j < sf.weights.length; j++) {
        sAcc += sMag[sf.start + j] * sf.weights[j];
      }
      features[b] = Math.log1p(GAIN * sAcc);

      const lf = lFilters[b];
      let lAcc = 0;
      for (let j = 0; j < lf.weights.length; j++) {
        lAcc += lMag[lf.start + j] * lf.weights[j];
      }
      features[BANDS + b] = Math.log1p(GAIN * lAcc);
    }

    // 4. Fine pitch offsets (-2..+2 cells of 20 cents) from long-window spectrum
    const fine = isSilent ? null : this._computeFineOffsets(lMag);

    return { features, fine, isSilent, frameEndTime };
  }

  _computeFineOffsets(mag) {
    const df = TARGET_SR / LONG_NFFT;
    const out = new Int8Array(NOTES);
    const fineSpecs = this.fineHarmonics;

    for (let p = 0; p < NOTES; p++) {
      const specs = fineSpecs[p];
      let weight = 0;
      let weighted = 0;
      for (let s = 0; s < specs.length; s++) {
        const { center, first, last } = specs[s];
        let best = first;
        let bestVal = mag[first];
        for (let b = first + 1; b <= last; b++) {
          if (mag[b] > bestVal) {
            bestVal = mag[b];
            best = b;
          }
        }
        const left = mag[best - 1];
        const right = mag[best + 1];
        if (bestVal < left || bestVal < right) continue;

        const a = Math.log(left * left + 1e-30);
        const b = Math.log(bestVal * bestVal + 1e-30);
        const c = Math.log(right * right + 1e-30);
        const curv = a - 2 * b + c;
        const delta = curv < 0 ? (0.5 * (a - c)) / curv : 0;
        const peak = Math.exp(0.5 * (b - 0.25 * (a - c) * delta));
        if (peak >= 1.12e-5 && Number.isFinite(peak)) {
          const freqEst = (best + delta) * df;
          if (freqEst > 0) {
            const cents = 1200 * Math.log2(freqEst / center);
            weighted += cents * peak;
            weight += peak;
          }
        }
      }
      const cents = weight > 0 ? weighted / weight : 0;
      let cell = Math.floor((cents + 50) / 20);
      if (cell < 0) cell = 0;
      else if (cell > 4) cell = 4;
      out[p] = cell - 2;
    }
    return out;
  }

  _enqueueFrame(framePack) {
    if (this.frameQueue.length >= this.maxQueueFrames) {
      this.frameQueue.splice(0, this.frameQueue.length - 4);
    }
    this.frameQueue.push(framePack);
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
        let outMap = null;
        let presTensor = null;
        let onsetTensor = null;
        let stateConsumed = false;
        this._inFlightState = inFlightState;
        try {
          frameTensor = new this.ort.Tensor('float32', item.features, [1, 1, 2, BANDS]);
          const feeds = {
            ...inFlightState,
            frame: frameTensor,
          };

          outMap = await this.session.run(feeds);

          if (epochAtStart !== this.epoch || this.state !== inFlightState) {
            this._disposeState(outMap);
            outMap = null;
            continue;
          }

          presTensor = outMap.presence;
          onsetTensor = outMap.onset;
          const presData = presTensor.data;   // [88 * 5]
          const onsetData = onsetTensor.data; // [88 * 3]

          const nextState = {};
          for (const spec of STATE_SPECS) {
            nextState[spec.inName] = outMap[spec.outName];
          }
          this.state = nextState;
          stateConsumed = true;
          outMap = null;
          this._disposeState(inFlightState);

          this._emitDecodedFrame(presData, onsetData, item);
        } finally {
          if (this._inFlightState === inFlightState) {
            this._inFlightState = null;
          }
          try { frameTensor?.dispose?.(); } catch (_) {}
          try { presTensor?.dispose?.(); } catch (_) {}
          try { onsetTensor?.dispose?.(); } catch (_) {}
          if (outMap) {
            this._disposeState(outMap);
          }
          if (!stateConsumed && this.state !== inFlightState) {
            this._disposeState(inFlightState);
          }
        }
      }
    } catch (err) {
      console.warn('[JitMpeEngine] Inference error:', err);
    } finally {
      this.draining = false;
    }
  }

  _emitDecodedFrame(presData, onsetData, item) {
    this.metaHistory.push({
      fine: item.fine,
      isSilent: item.isSilent,
      frameEndTime: item.frameEndTime,
    });
    const needed = this.delayFrames + 1;
    if (this.metaHistory.length > needed) {
      this.metaHistory.shift();
    }

    // Use the target delay head once we have delayFrames of history, otherwise head 0 for zero startup wait
    const hasDelay = this.metaHistory.length >= needed;
    const headIdx = hasDelay ? this.headIndex : 0;
    const targetMeta = hasDelay ? this.metaHistory[0] : item;

    const notes = [];
    const nextActive = new Set();
    const nextOnset = new Set();

    if (!targetMeta.isSilent) {
      const fine = targetMeta.fine;
      const thresh = this.logitThreshold;
      for (let p = 0; p < NOTES; p++) {
        const logit = presData[p * 5 + headIdx];
        if (logit >= thresh) {
          const midi = LOWEST_MIDI + p;
          const fineCell = fine ? fine[p] : 0;
          const fineMidi = midi + fineCell / 5;
          const pitchHz = midiToHz(fineMidi);
          const confidence = 1 / (1 + Math.exp(-logit));

          // Combine new-note activation with System S onset head (delay 2 -> index 1) for re-articulations
          const onsetLogit = hasDelay && this.delayFrames === 2 ? onsetData[p * 3 + ONSET_INDEX_FOR_DELAY_2] : -10;
          const rawOnset = onsetLogit >= 0.0;
          if (rawOnset) nextOnset.add(midi);
          const isOnset = !this.prevActiveMidis.has(midi) || (rawOnset && !this.prevOnsetMidis.has(midi));

          nextActive.add(midi);
          notes.push({
            midi,
            fineMidi,
            pitchHz,
            confidence,
            isOnset,
          });
        }
      }
    }

    this.prevActiveMidis = nextActive;
    this.prevOnsetMidis = nextOnset;

    if (this.onFrame) {
      this.onFrame({
        notes,
        time: targetMeta.frameEndTime,
      });
    }
  }

  async flush() {
    while (this.draining || this.frameQueue.length > 0) {
      await new Promise((r) => setTimeout(r, 2));
    }
  }
}
