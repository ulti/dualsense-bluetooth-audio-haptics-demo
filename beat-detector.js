/**
 * Real-time Causal Drum Onset & BPM Beat Detector
 *
 * Modes:
 *  - 'superflux': 3-band SuperFlux + weighted autocorrelation + PLL beat grid (pure JS, ~5ms hop)
 *  - 'essentia':  Essentia.js WASM RhythmExtractor2013 (44.1 kHz sliding buffer) + SuperFlux drum onsets
 *  - 'tcn':       TCN / BeatNet ONNX Runtime Web WASM inference (./model/beatnet.onnx) + SuperFlux drum onsets
 */

const DRUM_BANDS = [
  { name: 'kick', minHz: 40, maxHz: 150, centerHz: 80, refractorySec: 0.11, floor: 0.8, threshMult: 1.55 },
  { name: 'snare', minHz: 150, maxHz: 450, secMinHz: 2000, secMaxHz: 5500, centerHz: 260, refractorySec: 0.10, floor: 0.7, threshMult: 1.5 },
  { name: 'hat', minHz: 6000, maxHz: 14000, centerHz: 9000, refractorySec: 0.065, floor: 0.5, threshMult: 1.45 },
];

function resolveEssentiaWasm(raw) {
  if (!raw) {
    if (typeof window !== 'undefined') {
      if (window.EssentiaWASM && typeof window.EssentiaWASM.EssentiaJS === 'function') return window.EssentiaWASM;
      if (window.Module && typeof window.Module.EssentiaJS === 'function') return window.Module;
    }
    return null;
  }
  if (typeof raw.EssentiaJS === 'function') return raw;
  if (raw.EssentiaWASM && typeof raw.EssentiaWASM.EssentiaJS === 'function') return raw.EssentiaWASM;
  if (raw.default) {
    const fromDef = resolveEssentiaWasm(raw.default);
    if (fromDef && typeof fromDef.EssentiaJS === 'function') return fromDef;
  }
  return raw;
}

async function waitForEssentiaWASM(wasm) {
  const backend = resolveEssentiaWasm(wasm);
  if (backend && typeof backend.EssentiaJS === 'function') return backend;
  return new Promise((resolve) => {
    let tries = 0;
    const interval = setInterval(() => {
      tries++;
      const candidate = resolveEssentiaWasm(backend || wasm);
      if (candidate && typeof candidate.EssentiaJS === 'function') {
        clearInterval(interval);
        resolve(candidate);
      } else if (tries > 60) {
        clearInterval(interval);
        resolve(candidate);
      }
    }, 50);
  });
}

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

export class BeatDetector {
  constructor(options = {}) {
    this.sampleRate = options.sampleRate || 48000;
    this.enabled = options.enabled ?? true;
    this.mode = options.mode || 'superflux'; // 'superflux' | 'essentia' | 'tcn'
    this.tcnModelUrl = options.tcnModelUrl || './model/beat_this_small0.onnx';
    this.logmelModelUrl = options.logmelModelUrl || './model/logmel.onnx';
    this.onDrumOnset = options.onDrumOnset || null;
    this.onBeatTick = options.onBeatTick || null;
    this.onStatus = options.onStatus || null;

    // STFT parameters (fast drum onset path)
    this.fftSize = 1024;
    this.hopSize = 256; // 5.33 ms at 48 kHz
    this.binCount = this.fftSize >> 1;
    this.binHz = this.sampleRate / this.fftSize;

    this.hann = new Float32Array(this.fftSize);
    for (let i = 0; i < this.fftSize; i++) {
      this.hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (this.fftSize - 1)));
    }

    this.ringBuffer = new Float32Array(this.fftSize);
    this.samplesSinceHop = 0;
    this.re = new Float32Array(this.fftSize);
    this.im = new Float32Array(this.fftSize);
    this.mag = new Float32Array(this.binCount);
    this.prevMag = new Float32Array(this.binCount);
    this.hasPrevMag = false;

    const historyLen = Math.round(0.6 * (this.sampleRate / this.hopSize));
    this.bands = DRUM_BANDS.map((b) => ({
      ...b,
      minBin: Math.max(1, Math.floor(b.minHz / this.binHz)),
      maxBin: Math.min(this.binCount - 1, Math.ceil(b.maxHz / this.binHz)),
      secMinBin: b.secMinHz ? Math.max(1, Math.floor(b.secMinHz / this.binHz)) : 0,
      secMaxBin: b.secMaxHz ? Math.min(this.binCount - 1, Math.ceil(b.secMaxHz / this.binHz)) : -1,
      history: new Float32Array(historyLen),
      scratch: new Float32Array(historyLen),
      histPos: 0,
      histFilled: 0,
      lastOnsetTime: -10,
    }));

    // ODF ring buffer for SuperFlux BPM estimation (~93.75 Hz at 48 kHz)
    this.odfHopAccum = 0;
    this.odfHopCount = 0;
    this.odfSampleRate = this.sampleRate / (this.hopSize * 2);
    this.odfLen = Math.round(6.0 * this.odfSampleRate);
    this.odfBuffer = new Float32Array(this.odfLen);
    this.odfPos = 0;
    this.odfFilled = 0;
    this.lastBpmEvalTime = -10;
    this.bpmEvalIntervalSec = 0.4;

    // Essentia.js RhythmExtractor2013 state (44.1 kHz sliding 6s buffer)
    this.essentia = null;
    this._essentiaInitPromise = null;
    this.essentiaRate = 44100;
    this.essentiaRatio = this.essentiaRate / this.sampleRate;
    this.essentiaLen = this.essentiaRate * 6;
    this.essentiaBuffer = new Float32Array(this.essentiaLen);
    this.essentiaFilled = 0;
    this.lastEssentiaEvalTime = -10;
    this.essentiaEvalIntervalSec = 0.6;
    this.essentiaScratch = new Float32Array(512);

    // TCN / Beat This! ONNX state (22.05 kHz sliding 4s buffer, 50 fps features via logmel.onnx)
    this.ort = null;
    this.logmelSession = null;
    this.tcnSession = null;
    this.tcnReady = false;
    this.tcnMissing = false;
    this.tcnEvaluating = false;
    this._tcnInitPromise = null;
    this.tcnRate = 22050;
    this.tcnRatio = this.tcnRate / this.sampleRate;
    this.tcnLen = this.tcnRate * 4;
    this.tcnBuffer = new Float32Array(this.tcnLen);
    this.tcnFilled = 0;
    this.lastTcnEvalTime = -10;
    this.tcnEvalIntervalSec = 0.12;
    this.tcnScratch = new Float32Array(512);
    this.tcnLastBeatEmitTime = -10;

    // Shared tempo & PLL state
    this.bpm = 0;
    this.bpmConfidence = 0;
    this.nextBeatTime = 0;
    this.lastAudioTime = 0;

    if (this.mode === 'essentia') this.initEssentia();
    if (this.mode === 'tcn') this.initTcn();
  }

  async setMode(mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.reset();
    if (mode === 'essentia') {
      await this.initEssentia();
    } else if (mode === 'tcn') {
      await this.initTcn();
    } else {
      this._emitStatus('ready');
    }
  }

  _emitStatus(status, detail = '') {
    if (this.onStatus) {
      this.onStatus({ mode: this.mode, status, detail });
    }
  }

  async initEssentia() {
    if (this.essentia) {
      this._emitStatus('ready');
      return;
    }
    if (this._essentiaInitPromise) return this._essentiaInitPromise;
    this._emitStatus('loading');
    this._essentiaInitPromise = (async () => {
      try {
        const essentiaMod = await import('essentia.js');
        const essentiaPkg = essentiaMod.default || essentiaMod;
        const Essentia = essentiaPkg.Essentia || (essentiaPkg.default && essentiaPkg.default.Essentia);
        const rawEssentiaWASM = essentiaPkg.EssentiaWASM || (essentiaPkg.default && essentiaPkg.default.EssentiaWASM);
        const wasmBackend = await waitForEssentiaWASM(rawEssentiaWASM);
        if (Essentia && wasmBackend && typeof wasmBackend.EssentiaJS === 'function') {
          this.essentia = new Essentia(wasmBackend);
          this._emitStatus('ready');
        } else {
          this._essentiaInitPromise = null;
          this._emitStatus('error', 'Essentia WASM unavailable');
        }
      } catch (err) {
        this._essentiaInitPromise = null;
        this._emitStatus('error', err.message || String(err));
      }
    })();
    return this._essentiaInitPromise;
  }

  async initTcn() {
    if (this.tcnReady) {
      this._emitStatus('ready');
      return;
    }
    if (this.tcnMissing) {
      this._emitStatus('model-missing', 'Place beatnet.onnx in public/model/');
      return;
    }
    if (this._tcnInitPromise) return this._tcnInitPromise;
    this._emitStatus('loading');
    this._tcnInitPromise = (async () => {
      try {
        const ort = await import('onnxruntime-web/wasm');
        ort.env.wasm.numThreads = 1;

        const wasmCandidates = ['../ort/', './ort/', '/ort/', './node_modules/onnxruntime-web/dist/'];
        for (const base of wasmCandidates) {
          try {
            const absBase = new URL(base, self.location.href).href;
            const probe = await fetch(`${absBase}ort-wasm-simd-threaded.wasm`, { method: 'HEAD' });
            const contentType = probe.headers.get('content-type') || '';
            if (probe.ok && !contentType.includes('text/html')) {
              ort.env.wasm.wasmPaths = absBase;
              break;
            }
          } catch (_) {}
        }
        this.ort = ort;

        const fetchModel = async (urls) => {
          for (const url of urls) {
            try {
              const resp = await fetch(url);
              const contentType = resp.headers.get('content-type') || '';
              if (resp.ok && !contentType.includes('text/html')) {
                return new Uint8Array(await resp.arrayBuffer());
              }
            } catch (_) {}
          }
          return null;
        };

        const modelBytes = await fetchModel([
          this.tcnModelUrl,
          './model/beat_this_small0.onnx',
          './model/beatnet.onnx',
          '/model/beat_this_small0.onnx',
        ]);

        if (!modelBytes) {
          this.tcnMissing = true;
          this._tcnInitPromise = null;
          this._emitStatus('model-missing', 'Place beat_this_small0.onnx in public/model/');
          return;
        }

        const logmelBytes = await fetchModel([
          this.logmelModelUrl,
          './model/logmel.onnx',
          '/model/logmel.onnx',
        ]);
        if (logmelBytes) {
          this.logmelSession = await ort.InferenceSession.create(logmelBytes, {
            executionProviders: ['wasm'],
          });
        }

        this.tcnSession = await ort.InferenceSession.create(modelBytes, {
          executionProviders: ['wasm'],
        });
        this.tcnReady = true;
        this._emitStatus('ready');
      } catch (err) {
        this._tcnInitPromise = null;
        this._emitStatus('error', err.message || String(err));
      }
    })();
    return this._tcnInitPromise;
  }

  reset() {
    this.ringBuffer.fill(0);
    this.samplesSinceHop = 0;
    this.prevMag.fill(0);
    this.hasPrevMag = false;
    for (const b of this.bands) {
      b.history.fill(0);
      b.histPos = 0;
      b.histFilled = 0;
      b.lastOnsetTime = -10;
    }
    this.odfBuffer.fill(0);
    this.odfHopAccum = 0;
    this.odfHopCount = 0;
    this.odfPos = 0;
    this.odfFilled = 0;
    this.lastBpmEvalTime = -10;

    this.essentiaBuffer.fill(0);
    this.essentiaFilled = 0;
    this.lastEssentiaEvalTime = -10;

    this.tcnBuffer.fill(0);
    this.tcnFilled = 0;
    this.lastTcnEvalTime = -10;
    this.tcnLastBeatEmitTime = -10;

    this.bpm = 0;
    this.bpmConfidence = 0;
    this.nextBeatTime = 0;
    this.lastAudioTime = 0;
  }

  _appendResampled(samples, ratio, targetBuf, targetLen, scratch, currentFilled) {
    const outCount = Math.floor(samples.length * ratio);
    if (outCount <= 0) return currentFilled;
    if (scratch.length < outCount) {
      scratch = new Float32Array(outCount);
    }
    for (let i = 0; i < outCount; i++) {
      const srcIdx = i / ratio;
      const idx0 = Math.floor(srcIdx);
      const idx1 = Math.min(samples.length - 1, idx0 + 1);
      const frac = srcIdx - idx0;
      scratch[i] = samples[idx0] * (1 - frac) + samples[idx1] * frac;
    }
    const count = Math.min(outCount, targetLen);
    targetBuf.copyWithin(0, count);
    targetBuf.set(scratch.subarray(outCount - count, outCount), targetLen - count);
    return Math.min(targetLen, currentFilled + count);
  }

  processAudio(samples, currentTime) {
    if (!this.enabled || !samples || samples.length === 0) return;

    const n = samples.length;
    const frameDur = n / this.sampleRate;
    const startTime = currentTime - frameDur;

    if (this.mode === 'essentia') {
      this.essentiaFilled = this._appendResampled(
        samples, this.essentiaRatio, this.essentiaBuffer, this.essentiaLen, this.essentiaScratch, this.essentiaFilled
      );
    } else if (this.mode === 'tcn') {
      this.tcnFilled = this._appendResampled(
        samples, this.tcnRatio, this.tcnBuffer, this.tcnLen, this.tcnScratch, this.tcnFilled
      );
    }

    for (let i = 0; i < n; i++) {
      this.ringBuffer.copyWithin(0, 1);
      this.ringBuffer[this.fftSize - 1] = samples[i];
      this.samplesSinceHop++;

      if (this.samplesSinceHop >= this.hopSize) {
        this.samplesSinceHop = 0;
        const hopTime = startTime + ((i + 1) / this.sampleRate);
        this._processHop(hopTime);
      }
    }
    this.lastAudioTime = currentTime;
  }

  _processHop(hopTime) {
    const N = this.fftSize;
    for (let i = 0; i < N; i++) {
      this.re[i] = this.ringBuffer[i] * this.hann[i];
      this.im[i] = 0;
    }
    fftInPlace(this.re, this.im);

    const invN = 1 / N;
    for (let k = 0; k < this.binCount; k++) {
      const m = Math.hypot(this.re[k], this.im[k]) * invN;
      this.mag[k] = Math.log1p(100 * m);
    }

    if (!this.hasPrevMag) {
      this.prevMag.set(this.mag);
      this.hasPrevMag = true;
      return;
    }

    let kickFlux = 0;
    let snareFlux = 0;
    let hatFlux = 0;

    for (const band of this.bands) {
      let flux = 0;
      const maxK = this.binCount - 1;

      for (let k = band.minBin; k <= band.maxBin; k++) {
        const prevMax = Math.max(
          this.prevMag[Math.max(0, k - 1)],
          this.prevMag[k],
          this.prevMag[Math.min(maxK, k + 1)]
        );
        const diff = this.mag[k] - prevMax;
        if (diff > 0) flux += diff;
      }

      if (band.secMaxBin >= band.secMinBin) {
        let secFlux = 0;
        for (let k = band.secMinBin; k <= band.secMaxBin; k++) {
          const prevMax = Math.max(
            this.prevMag[Math.max(0, k - 1)],
            this.prevMag[k],
            this.prevMag[Math.min(maxK, k + 1)]
          );
          const diff = this.mag[k] - prevMax;
          if (diff > 0) secFlux += diff;
        }
        flux += secFlux * 0.4;
      }

      const binSpan = (band.maxBin - band.minBin + 1) + (band.secMaxBin >= band.secMinBin ? (band.secMaxBin - band.secMinBin + 1) * 0.4 : 0);
      flux = (flux / Math.max(1, binSpan)) * 10;

      if (band.name === 'kick') kickFlux = flux;
      else if (band.name === 'snare') snareFlux = flux;
      else if (band.name === 'hat') hatFlux = flux;

      band.history[band.histPos] = flux;
      band.histPos = (band.histPos + 1) % band.history.length;
      if (band.histFilled < band.history.length) band.histFilled++;

      if (band.histFilled >= 8) {
        let sum = 0;
        for (let i = 0; i < band.histFilled; i++) {
          const v = band.history[i];
          band.scratch[i] = v;
          sum += v;
        }
        const mean = sum / band.histFilled;
        const sub = band.scratch.subarray(0, band.histFilled);
        sub.sort();
        const median = sub[band.histFilled >> 1];
        const threshold = median + band.threshMult * mean + band.floor;

        if (flux > threshold && (hopTime - band.lastOnsetTime) >= band.refractorySec) {
          band.lastOnsetTime = hopTime;
          const strength = Math.min(1.0, (flux - threshold) / Math.max(1.0, threshold));

          if (this.onDrumOnset) {
            this.onDrumOnset({
              band: band.name,
              centerHz: band.centerHz,
              minHz: band.minHz,
              maxHz: band.maxHz,
              strength,
              time: hopTime,
            });
          }

          if ((band.name === 'kick' || band.name === 'snare') && this.bpm > 0 && this.nextBeatTime > 0) {
            const period = 60 / this.bpm;
            const err = hopTime - this.nextBeatTime;
            const wrapped = err - Math.round(err / period) * period;
            if (Math.abs(wrapped) < period * 0.22) {
              this.nextBeatTime += wrapped * (band.name === 'kick' ? 0.28 : 0.16);
            }
          }
        }
      }
    }

    this.prevMag.set(this.mag);

    if (this.mode === 'superflux') {
      const combinedOdf = 1.6 * kickFlux + 1.1 * snareFlux + 0.45 * hatFlux;
      this.odfHopAccum += combinedOdf;
      this.odfHopCount++;
      if (this.odfHopCount >= 2) {
        this.odfBuffer[this.odfPos] = this.odfHopAccum * 0.5;
        this.odfPos = (this.odfPos + 1) % this.odfLen;
        if (this.odfFilled < this.odfLen) this.odfFilled++;
        this.odfHopAccum = 0;
        this.odfHopCount = 0;
      }

      if (this.odfFilled >= Math.round(2.5 * this.odfSampleRate) && (hopTime - this.lastBpmEvalTime) >= this.bpmEvalIntervalSec) {
        this.lastBpmEvalTime = hopTime;
        this._estimateBpmSuperFlux(hopTime);
      }
    } else if (this.mode === 'essentia') {
      if (this.essentia && this.essentiaFilled >= this.essentiaRate * 3 && (hopTime - this.lastEssentiaEvalTime) >= this.essentiaEvalIntervalSec) {
        this.lastEssentiaEvalTime = hopTime;
        this._estimateBpmEssentia(hopTime);
      }
    } else if (this.mode === 'tcn') {
      if (this.tcnReady && !this.tcnEvaluating && this.tcnFilled >= this.tcnRate * 2 && (hopTime - this.lastTcnEvalTime) >= this.tcnEvalIntervalSec) {
        this.lastTcnEvalTime = hopTime;
        this._evaluateTcn(hopTime);
      }
    }

    // Emit PLL beat ticks (for superflux & essentia; tcn can also use PLL when BPM is locked)
    if (this.bpm > 0 && this.bpmConfidence > 0.12) {
      const period = 60 / this.bpm;
      if (this.nextBeatTime <= 0 || (hopTime - this.nextBeatTime) > period * 2) {
        this.nextBeatTime = hopTime + period * 0.5;
      }
      while (this.nextBeatTime <= hopTime) {
        if (this.onBeatTick) {
          this.onBeatTick({
            time: this.nextBeatTime,
            bpm: Math.round(this.bpm * 10) / 10,
            confidence: this.bpmConfidence,
            mode: this.mode,
          });
        }
        this.nextBeatTime += period;
      }
    }
  }

  _estimateBpmEssentia(hopTime) {
    const len = this.essentiaFilled;
    const slice = len < this.essentiaLen
      ? this.essentiaBuffer.subarray(this.essentiaLen - len)
      : this.essentiaBuffer;

    let audioVec = null;
    let res = null;
    try {
      audioVec = this.essentia.arrayToVector(slice);
      res = this.essentia.RhythmExtractor2013(audioVec, 208, 'multifeature', 40);
      const rawBpm = res.bpm || 0;
      const conf = Math.min(1.0, Math.max(0.15, (res.confidence || 0) / 5.32));

      if (rawBpm >= 45 && rawBpm <= 210) {
        this.bpmConfidence = conf;
        this.bpm = this.bpm <= 0 ? rawBpm : this.bpm * 0.7 + rawBpm * 0.3;

        // Align PLL phase to latest detected Essentia beat tick
        if (res.ticks) {
          const ticks = this.essentia.vectorToArray(res.ticks);
          if (ticks.length > 0) {
            const bufDuration = len / this.essentiaRate;
            const lastTickTime = (hopTime - bufDuration) + ticks[ticks.length - 1];
            const period = 60 / this.bpm;
            let projected = lastTickTime;
            while (projected <= hopTime - period * 0.25) projected += period;
            this.nextBeatTime = projected;
          }
        }
      }
    } catch (err) {
      console.warn('[BeatDetector] Essentia RhythmExtractor2013 error:', err);
    } finally {
      try { if (audioVec) audioVec.delete(); } catch (_) {}
      try {
        if (res) {
          if (res.ticks) res.ticks.delete();
          if (res.estimates) res.estimates.delete();
          if (res.bpmIntervals) res.bpmIntervals.delete();
        }
      } catch (_) {}
    }
  }

  async _evaluateTcn(hopTime) {
    if (!this.tcnSession || !this.ort) return;
    this.tcnEvaluating = true;
    try {
      const len = this.tcnFilled;
      const audioSlice = len < this.tcnLen
        ? this.tcnBuffer.subarray(this.tcnLen - len)
        : this.tcnBuffer;

      let modelInputTensor;
      if (this.logmelSession) {
        const audioCopy = new Float32Array(audioSlice);
        const lmIn = new this.ort.Tensor('float32', audioCopy, [1, audioCopy.length]);
        const lmOut = await this.logmelSession.run({ [this.logmelSession.inputNames[0]]: lmIn });
        modelInputTensor = lmOut[this.logmelSession.outputNames[0]];
      } else {
        const inputName = this.tcnSession.inputNames[0];
        const meta = this.tcnSession.inputMetadata?.[inputName];
        const dims = meta?.dimensions || [1, len];
        if (dims.length === 2) {
          const audioCopy = new Float32Array(audioSlice);
          modelInputTensor = new this.ort.Tensor('float32', audioCopy, [1, audioCopy.length]);
        } else {
          const featBins = typeof dims[2] === 'number' && dims[2] > 0 ? dims[2] : 128;
          const hop = 441;
          const nFrames = Math.floor((audioSlice.length - this.fftSize) / hop);
          const features = new Float32Array(nFrames * featBins);
          const re = new Float32Array(this.fftSize);
          const im = new Float32Array(this.fftSize);
          for (let f = 0; f < nFrames; f++) {
            const offset = f * hop;
            for (let i = 0; i < this.fftSize; i++) {
              re[i] = audioSlice[offset + i] * this.hann[i];
              im[i] = 0;
            }
            fftInPlace(re, im);
            const rowBase = f * featBins;
            for (let b = 0; b < featBins; b++) {
              features[rowBase + b] = Math.log1p(Math.hypot(re[b + 1], im[b + 1]));
            }
          }
          modelInputTensor = new this.ort.Tensor('float32', features, [1, nFrames, featBins]);
        }
      }

      const outMap = await this.tcnSession.run({ [this.tcnSession.inputNames[0]]: modelInputTensor });
      const outTensor = outMap[this.tcnSession.outputNames[0]];
      const data = outTensor.data;
      const outDims = outTensor.dims;
      const stride = outDims.length === 3 ? outDims[2] : 1;
      const nOut = Math.floor(data.length / stride);

      // Beat This! outputs logits (0.0 logit == 0.5 probability); pick local maxima > 0.0
      const beatTimes = [];
      const bufDur = len / this.tcnRate;
      const startT = hopTime - bufDur;
      for (let i = 1; i < nOut - 1; i++) {
        const val = data[i * stride];
        if (val > 0.0 && val >= data[(i - 1) * stride] && val >= data[(i + 1) * stride]) {
          beatTimes.push(startT + (i / nOut) * bufDur);
        }
      }
      if (beatTimes.length >= 2) {
        const intervals = [];
        for (let i = 1; i < beatTimes.length; i++) {
          const dt = beatTimes[i] - beatTimes[i - 1];
          if (dt >= 0.3 && dt <= 1.2) intervals.push(dt);
        }
        if (intervals.length > 0) {
          intervals.sort((a, b) => a - b);
          const medPeriod = intervals[intervals.length >> 1];
          const rawBpm = 60 / medPeriod;
          this.bpm = this.bpm <= 0 ? rawBpm : this.bpm * 0.6 + rawBpm * 0.4;
          this.bpmConfidence = 0.85;
          let projected = beatTimes[beatTimes.length - 1];
          while (projected <= hopTime - medPeriod * 0.25) projected += medPeriod;
          this.nextBeatTime = projected;
        }
      }
    } catch (err) {
      console.warn('[BeatDetector] Beat This! / TCN inference error:', err);
    } finally {
      this.tcnEvaluating = false;
    }
  }

  _estimateBpmSuperFlux(hopTime) {
    const N = this.odfFilled;
    const odf = new Float32Array(N);
    const startIdx = (this.odfPos - N + this.odfLen) % this.odfLen;
    let sum = 0;
    for (let i = 0; i < N; i++) {
      const v = this.odfBuffer[(startIdx + i) % this.odfLen];
      odf[i] = v;
      sum += v;
    }
    const mean = sum / N;
    let energy = 0;
    for (let i = 0; i < N; i++) {
      odf[i] -= mean;
      energy += odf[i] * odf[i];
    }
    if (energy < 1e-4) {
      this.bpmConfidence *= 0.8;
      return;
    }

    const minLag = Math.max(2, Math.floor((60 / 180) * this.odfSampleRate));
    const maxLag = Math.min(N >> 1, Math.ceil((60 / 60) * this.odfSampleRate));

    let bestLag = minLag;
    let bestScore = -Infinity;
    let bestRawCorr = 0;

    const log120 = Math.log2(120);
    const sigma = 0.55;

    const scores = new Float32Array(maxLag + 1);
    for (let lag = minLag; lag <= maxLag; lag++) {
      let corr = 0;
      const limit = N - lag;
      for (let i = 0; i < limit; i++) {
        corr += odf[i] * odf[i + lag];
      }
      const normCorr = corr / energy;
      const candBpm = (60 * this.odfSampleRate) / lag;
      const logDiff = Math.log2(candBpm) - log120;
      const prior = Math.exp(-0.5 * (logDiff / sigma) * (logDiff / sigma));
      const weighted = normCorr * prior;
      scores[lag] = weighted;

      if (weighted > bestScore) {
        bestScore = weighted;
        bestLag = lag;
        bestRawCorr = normCorr;
      }
    }

    if (bestRawCorr < 0.08) {
      this.bpmConfidence *= 0.85;
      return;
    }

    let refinedLag = bestLag;
    if (bestLag > minLag && bestLag < maxLag) {
      const s0 = scores[bestLag - 1];
      const s1 = scores[bestLag];
      const s2 = scores[bestLag + 1];
      const denom = 2 * (2 * s1 - s0 - s2);
      if (Math.abs(denom) > 1e-9) {
        refinedLag += (s0 - s2) / denom;
      }
    }

    const rawBpm = (60 * this.odfSampleRate) / refinedLag;
    this.bpmConfidence = Math.min(1.0, Math.max(0, bestRawCorr * 2.0));

    if (this.bpm <= 0) {
      this.bpm = rawBpm;
      this.nextBeatTime = hopTime;
    } else {
      const relDiff = Math.abs(rawBpm - this.bpm) / this.bpm;
      if (relDiff < 0.08) {
        this.bpm = this.bpm * 0.8 + rawBpm * 0.2;
      } else if (this.bpmConfidence > 0.35) {
        this.bpm = this.bpm * 0.65 + rawBpm * 0.35;
      }
    }
  }
}
