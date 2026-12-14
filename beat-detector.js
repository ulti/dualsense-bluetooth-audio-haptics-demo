/**
 * Real-time Causal Drum Onset & BPM Beat Detector
 *
 * Modes:
 *  - 'live-zero': Beat This! Live Zero (ISMIR 2026) causal KV-cached ONNX + SCLM (beats + downbeats) + SuperFlux drum onsets
 *  - 'superflux': 3-band SuperFlux + weighted autocorrelation + PLL beat grid (pure JS, ~5ms hop)
 */

import { BeatThisLiveZero } from './beat-this-live.js';

const DRUM_BANDS = [
  { name: 'kick', minHz: 40, maxHz: 150, centerHz: 80, refractorySec: 0.11, floor: 0.8, threshMult: 1.55 },
  { name: 'snare', minHz: 150, maxHz: 450, secMinHz: 2000, secMaxHz: 5500, centerHz: 260, refractorySec: 0.10, floor: 0.7, threshMult: 1.5 },
  { name: 'hat', minHz: 6000, maxHz: 14000, centerHz: 9000, refractorySec: 0.065, floor: 0.5, threshMult: 1.45 },
];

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
    this.mode = options.mode || 'live-zero'; // 'live-zero' | 'superflux'
    this.liveZeroModelUrl = options.liveZeroModelUrl || './model/beat_this_live_zero.onnx';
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
    this.ringWritePos = 0;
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

    // Beat This! Live Zero (ISMIR 2026 causal streaming ONNX + SCLM)
    this.ort = null;
    this.liveZero = null;
    this.liveZeroReady = false;
    this.liveZeroMissing = false;
    this._liveZeroInitPromise = null;
    this._ortInitPromise = null;

    // Shared tempo & PLL state
    this.bpm = 0;
    this.bpmConfidence = 0;
    this.nextBeatTime = 0;
    this.lastAudioTime = 0;

    if (this.mode === 'live-zero') this.initLiveZero();
  }

  async setMode(mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.reset();
    if (mode === 'live-zero') {
      await this.initLiveZero();
    } else {
      this._emitStatus('ready');
    }
  }

  _emitStatus(status, detail = '') {
    if (this.onStatus) {
      this.onStatus({ mode: this.mode, status, detail });
    }
  }

  async _ensureOrt() {
    if (this.ort) return this.ort;
    if (this._ortInitPromise) return this._ortInitPromise;
    this._ortInitPromise = (async () => {
      try {
        const ort = await import('onnxruntime-web/wasm');
        ort.env.wasm.numThreads = 1;

        if (typeof self !== 'undefined' && self.location) {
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
        }
        this.ort = ort;
        return ort;
      } catch (err) {
        this._ortInitPromise = null;
        throw err;
      }
    })();
    return this._ortInitPromise;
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

  async initLiveZero() {
    if (this.liveZeroReady) {
      this._emitStatus('ready');
      return;
    }
    if (this.liveZeroMissing) {
      this._emitStatus('model-missing', 'Place beat_this_live_zero.onnx in public/model/');
      return;
    }
    if (this._liveZeroInitPromise) return this._liveZeroInitPromise;
    this._emitStatus('loading');
    this._liveZeroInitPromise = (async () => {
      try {
        const ort = await this._ensureOrt();
        const modelBytes = await this._fetchFirstModel([
          this.liveZeroModelUrl,
          './model/beat_this_live_zero.onnx',
          '/model/beat_this_live_zero.onnx',
        ]);

        if (!modelBytes) {
          this.liveZeroMissing = true;
          this._liveZeroInitPromise = null;
          if (this.mode === 'live-zero') {
            this._emitStatus('model-missing', 'Place beat_this_live_zero.onnx in public/model/');
          }
          return;
        }

        const engine = new BeatThisLiveZero({
          sampleRate: this.sampleRate,
          onBeat: (event) => {
            if (this.mode !== 'live-zero' || !this.enabled) return;
            if (event.bpm > 0) this.bpm = event.bpm;
            this.bpmConfidence = event.confidence || 0;
            if (this.onBeatTick) {
              this.onBeatTick(event);
            }
          },
        });
        await engine.init(ort, modelBytes);
        this.liveZero = engine;
        this.liveZeroReady = true;
        if (this.mode === 'live-zero') {
          this._emitStatus('ready');
        }
      } catch (err) {
        this._liveZeroInitPromise = null;
        if (this.mode === 'live-zero') {
          this._emitStatus('error', err.message || String(err));
        }
      }
    })();
    return this._liveZeroInitPromise;
  }

  reset() {
    this.ringBuffer.fill(0);
    this.ringWritePos = 0;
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

    if (this.liveZero) {
      this.liveZero.reset();
    }

    this.bpm = 0;
    this.bpmConfidence = 0;
    this.nextBeatTime = 0;
    this.lastAudioTime = 0;
  }

  processAudio(samples, currentTime) {
    if (!this.enabled || !samples || samples.length === 0) return;

    const n = samples.length;
    const frameDur = n / this.sampleRate;
    const startTime = currentTime - frameDur;

    if (this.mode === 'live-zero') {
      if (this.liveZero && this.liveZeroReady) {
        this.liveZero.pushAudio(samples, currentTime);
      }
      this.lastAudioTime = currentTime;
      return;
    }

    const mask = this.fftSize - 1;
    for (let i = 0; i < n; i++) {
      this.ringBuffer[this.ringWritePos] = samples[i];
      this.ringWritePos = (this.ringWritePos + 1) & mask;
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
    const mask = N - 1;
    const startPos = this.ringWritePos;
    for (let i = 0; i < N; i++) {
      this.re[i] = this.ringBuffer[(startPos + i) & mask] * this.hann[i];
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

          if (this.mode === 'superflux' && (band.name === 'kick' || band.name === 'snare') && this.bpm > 0 && this.nextBeatTime > 0) {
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
    }

    // Emit PLL beat ticks for superflux (live-zero emits direct SCLM ticks)
    if (this.mode === 'superflux' && this.bpm > 0 && this.bpmConfidence > 0.12) {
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
