/**
 * @fileoverview Real-time Music Information Retrieval (MIR) engines for DullShark:
 *  1. Speech / Voice Activity Detection: FireRedVAD AED (ONNX), Silero VAD v5 (ONNX), YAMNet Speech (ONNX), Formant+Modulation VAD (DSP)
 *  2. Vocals / Singing Detection: FireRedVAD AED (ONNX), YAMNet Vocals (ONNX), Stereo Mid/Side + Formant SVD (DSP), Harmonic-Formant SVD (DSP)
 *  3. Chords & Key: Chroma + HMM 7ths (DSP), Fast Triad Chroma (DSP), Bass-Weighted Chroma (DSP)
 *  4. Instruments / Audio Events: YAMNet All-521 (ONNX), YAMNet Instruments (ONNX), DSP Band Energy
 */

const N_FFT = 2048;
const N_BINS = (N_FFT >> 1) + 1; // 1025
const STFT_HOP = 1024;           // 21.33 ms @ 48 kHz (~46.9 fps)
const MODEL_SR = 16000;
const SILERO_CHUNK = 512;        // 32 ms @ 16 kHz
const SILERO_CONTEXT = 64;
const YAMNET_WINDOW = 15600;     // 0.975 s @ 16 kHz
const YAMNET_HOP = 5200;         // 0.325 s @ 16 kHz (~3.1 Hz)
const FIRERED_FRAME_LEN = 400;   // 25 ms @ 16 kHz (Kaldi Fbank)
const FIRERED_FRAME_SHIFT = 160; // 10 ms @ 16 kHz (100 fps)
const FIRERED_FFT_SIZE = 512;
const FIRERED_MEL_BINS = 80;
const FIRERED_WIN_FRAMES = 120;  // 1.20 s sliding context window
const FIRERED_HOP_FRAMES = 10;   // 100 ms inference hop (~10 Hz)

const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

// Krumhansl-Schmuckler & Temperley key profiles (rotated across 12 roots)
const KS_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KS_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const TEMP_MAJOR = [5.0, 2.0, 3.5, 2.0, 4.5, 4.0, 2.0, 4.5, 2.0, 3.5, 1.5, 4.0];
const TEMP_MINOR = [5.0, 2.0, 3.5, 4.5, 2.0, 4.0, 2.0, 4.5, 3.5, 2.0, 1.5, 4.0];

// Curated YAMNet class groups (indices from Google AudioSet yamnet_class_map.csv)
const YAMNET_SPEECH_IDS = [0, 1, 2, 3, 4, 5, 65];
const YAMNET_VOCAL_IDS = [24, 25, 26, 27, 28, 29, 30, 31, 32, 249];
const YAMNET_INSTRUMENT_IDS = new Set([
  24, 25, 31, 32,          // Singing, Choir, Rapping, Humming
  134, 135, 136, 137, 138, 139, 141, 142, 143, 144, 145, 146, // Plucked strings / Guitar / Bass / Banjo / Ukulele / Harp
  147, 148, 149, 150, 151, 152, 153, 154, 155,                // Keyboard / Piano / Organ / Synth / Harpsichord / Accordion
  156, 157, 158, 159, 160, 161, 162, 163, 164, 165, 166, 167, 168, 169, 170, 171, 172, 173, 174, 175, 176, 177, 178, 179, // Drums / Percussion / Mallets
  180, 181, 182, 183, 184, 185, 186, 187, 188, 189, 190, 191, 192, 193, 194, 195, // Brass / Strings / Woodwinds / Harmonica
  61, 62,                  // Cheering, Applause
]);

// --- Pure-JS Radix-2 FFT (2048-point) ---
function buildFft(n) {
  const bits = Math.round(Math.log2(n));
  const rev = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = r;
  }
  const cosTable = new Float32Array(n >> 1);
  const sinTable = new Float32Array(n >> 1);
  for (let i = 0; i < (n >> 1); i++) {
    const a = (-2 * Math.PI * i) / n;
    cosTable[i] = Math.cos(a);
    sinTable[i] = Math.sin(a);
  }
  return function fftInPlace(re, im) {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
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

function buildHannWindow(n) {
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
  }
  return w;
}

// --- Biquad filter for anti-alias downsampling ---
class Biquad {
  constructor(b0, b1, b2, a1, a2) {
    this.b0 = b0; this.b1 = b1; this.b2 = b2;
    this.a1 = a1; this.a2 = a2;
    this.x1 = 0; this.x2 = 0; this.y1 = 0; this.y2 = 0;
  }
  reset() {
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }
  processSample(x) {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x;
    this.y2 = this.y1; this.y1 = y;
    return y;
  }
}

function createLowpassBiquad(sr, cutoffHz) {
  const w0 = (2 * Math.PI * Math.min(cutoffHz, sr * 0.45)) / sr;
  const cosw = Math.cos(w0);
  const alpha = Math.sin(w0) / Math.SQRT2;
  const a0 = 1 + alpha;
  return new Biquad(
    ((1 - cosw) * 0.5) / a0,
    (1 - cosw) / a0,
    ((1 - cosw) * 0.5) / a0,
    (-2 * cosw) / a0,
    (1 - alpha) / a0
  );
}

// --- Chord Templates (Major, Minor, Maj7, Min7, Dom7) ---
function buildChordTemplates(includeSevenths) {
  const templates = [];
  const specs = includeSevenths
    ? [
        { q: '',     intervals: [0, 4, 7],     weights: [1.0, 0.85, 0.85] },
        { q: 'm',    intervals: [0, 3, 7],     weights: [1.0, 0.85, 0.85] },
        { q: 'maj7', intervals: [0, 4, 7, 11], weights: [1.0, 0.78, 0.78, 0.65] },
        { q: 'm7',   intervals: [0, 3, 7, 10], weights: [1.0, 0.78, 0.78, 0.65] },
        { q: '7',    intervals: [0, 4, 7, 10], weights: [1.0, 0.78, 0.78, 0.65] },
      ]
    : [
        { q: '',  intervals: [0, 4, 7], weights: [1.0, 0.88, 0.88] },
        { q: 'm', intervals: [0, 3, 7], weights: [1.0, 0.88, 0.88] },
      ];

  for (let root = 0; root < 12; root++) {
    for (const spec of specs) {
      const vec = new Float32Array(12);
      const tones = [];
      for (let i = 0; i < spec.intervals.length; i++) {
        const pc = (root + spec.intervals[i]) % 12;
        vec[pc] = spec.weights[i];
        tones.push(pc);
      }
      // Normalize L2 norm
      let norm = 0;
      for (let i = 0; i < 12; i++) norm += vec[i] * vec[i];
      norm = Math.sqrt(norm) || 1;
      for (let i = 0; i < 12; i++) vec[i] /= norm;
      templates.push({
        label: `${NOTE_NAMES[root]}${spec.q}`,
        root,
        quality: spec.q || 'maj',
        vec,
        tones,
        isSeventh: spec.intervals.length === 4,
      });
    }
  }
  return templates;
}

const CHORD_TEMPLATES_7TH = buildChordTemplates(true);
const CHORD_TEMPLATES_TRIAD = buildChordTemplates(false);

function normalizeProfile(arr) {
  let mean = 0;
  for (let i = 0; i < 12; i++) mean += arr[i];
  mean /= 12;
  const out = new Float32Array(12);
  let norm = 0;
  for (let i = 0; i < 12; i++) {
    out[i] = arr[i] - mean;
    norm += out[i] * out[i];
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < 12; i++) out[i] /= norm;
  return out;
}

const KEY_PROFILES_KS = [];
const KEY_PROFILES_TEMP = [];
(() => {
  const ksMaj = normalizeProfile(KS_MAJOR);
  const ksMin = normalizeProfile(KS_MINOR);
  const tMaj = normalizeProfile(TEMP_MAJOR);
  const tMin = normalizeProfile(TEMP_MINOR);
  for (let root = 0; root < 12; root++) {
    const rot = (p) => {
      const out = new Float32Array(12);
      for (let i = 0; i < 12; i++) out[(i + root) % 12] = p[i];
      return out;
    };
    KEY_PROFILES_KS.push({ label: `${NOTE_NAMES[root]} maj`, vec: rot(ksMaj) });
    KEY_PROFILES_KS.push({ label: `${NOTE_NAMES[root]} min`, vec: rot(ksMin) });
    KEY_PROFILES_TEMP.push({ label: `${NOTE_NAMES[root]} maj`, vec: rot(tMaj) });
    KEY_PROFILES_TEMP.push({ label: `${NOTE_NAMES[root]} min`, vec: rot(tMin) });
  }
})();

// --- Build sparse 24-band Mel filterbank & bin->chroma LUT for 48 kHz 2048-pt FFT ---
function buildMel24(sr) {
  const nMels = 24;
  const hzToMel = (f) => 2595 * Math.log10(1 + f / 700);
  const melToHz = (m) => 700 * (Math.pow(10, m / 2595) - 1);
  const mMin = hzToMel(40);
  const mMax = hzToMel(Math.min(16000, sr * 0.48));
  const pts = new Float32Array(nMels + 2);
  for (let i = 0; i < nMels + 2; i++) {
    pts[i] = melToHz(mMin + ((mMax - mMin) * i) / (nMels + 1));
  }
  const binHz = sr / N_FFT;
  const filters = [];
  for (let m = 0; m < nMels; m++) {
    const fL = pts[m], fC = pts[m + 1], fR = pts[m + 2];
    const start = Math.max(1, Math.floor(fL / binHz));
    const end = Math.min(N_BINS - 1, Math.ceil(fR / binHz));
    const weights = new Float32Array(Math.max(0, end - start + 1));
    let sum = 0;
    for (let k = start; k <= end; k++) {
      const f = k * binHz;
      const w = Math.max(0, Math.min((f - fL) / Math.max(1e-6, fC - fL), (fR - f) / Math.max(1e-6, fR - fC)));
      weights[k - start] = w;
      sum += w;
    }
    if (sum > 0) {
      for (let i = 0; i < weights.length; i++) weights[i] /= sum;
    }
    filters.push({ start, end, weights });
  }
  return filters;
}

function buildChromaBinMap(sr) {
  const binHz = sr / N_FFT;
  // Map bins between 55 Hz (A1) and 4200 Hz (C8) to nearest pitch class (0..11) + weight
  const pcArr = new Int8Array(N_BINS).fill(-1);
  const weightArr = new Float32Array(N_BINS);
  const bassWeightArr = new Float32Array(N_BINS);
  for (let k = 2; k < N_BINS; k++) {
    const f = k * binHz;
    if (f < 55 || f > 4200) continue;
    const midi = 69 + 12 * Math.log2(f / 440);
    const nearest = Math.round(midi);
    const dist = Math.abs(midi - nearest);
    const w = Math.exp(-dist * dist * 8.0);
    pcArr[k] = ((nearest % 12) + 12) % 12;
    // Emphasize core harmonic range (130..1800 Hz)
    const bandGain = f >= 120 && f <= 2000 ? 1.0 : 0.55;
    weightArr[k] = w * bandGain;
    bassWeightArr[k] = f <= 280 ? w * 1.6 : 0;
  }
  return { pcArr, weightArr, bassWeightArr };
}

function buildKaldiMel80() {
  const melScale = (f) => 1127 * Math.log(1 + f / 700);
  const melLo = melScale(20);
  const melHi = melScale(MODEL_SR * 0.5);
  const melDelta = (melHi - melLo) / (FIRERED_MEL_BINS + 1);
  const binHz = MODEL_SR / FIRERED_FFT_SIZE;
  const numFftBins = FIRERED_FFT_SIZE >> 1;
  const filters = [];
  for (let b = 0; b < FIRERED_MEL_BINS; b++) {
    const l = melLo + b * melDelta;
    const c = melLo + (b + 1) * melDelta;
    const r = melLo + (b + 2) * melDelta;
    let start = -1;
    const wArr = [];
    for (let k = 0; k < numFftBins; k++) {
      const m = melScale(k * binHz);
      if (m > l && m < r) {
        const w = m <= c ? (m - l) / (c - l) : (r - m) / (r - c);
        if (start === -1) start = k;
        wArr.push(w);
      }
    }
    filters.push({ start: start === -1 ? 0 : start, weights: new Float32Array(wArr) });
  }
  return filters;
}

function buildPoveyWindow(n) {
  const w = new Float32Array(n);
  const denom = Math.max(1, n - 1);
  for (let i = 0; i < n; i++) {
    w[i] = Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / denom), 0.85);
  }
  return w;
}

function parseKaldiCmvnArk(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  while (pos < bytes.length - 6) {
    if (bytes[pos] === 0x00 && bytes[pos + 1] === 0x42) { // "\0B"
      const type = String.fromCharCode(bytes[pos + 2], bytes[pos + 3]);
      if (type === 'DM' || type === 'FM') {
        pos += 5; // skip "\0BDM " or "\0BFM "
        const rowsBytes = bytes[pos++];
        pos += rowsBytes;
        const colsBytes = bytes[pos++];
        const cols = colsBytes === 4 ? dv.getInt32(pos, true) : 0;
        pos += colsBytes;
        const isDouble = type === 'DM';
        const elemSize = isDouble ? 8 : 4;
        const getVal = (r, c) => {
          const off = pos + (r * cols + c) * elemSize;
          return isDouble ? dv.getFloat64(off, true) : dv.getFloat32(off, true);
        };
        const dim = cols - 1;
        const count = getVal(0, dim);
        const means = new Float32Array(dim);
        const invStd = new Float32Array(dim);
        for (let d = 0; d < dim; d++) {
          const mean = getVal(0, d) / count;
          const variance = Math.max(1e-20, getVal(1, d) / count - mean * mean);
          means[d] = mean;
          invStd[d] = 1.0 / Math.sqrt(variance);
        }
        return { dim, means, invStd };
      }
    }
    pos++;
  }
  throw new Error('Invalid Kaldi CMVN ark format');
}

function parseYamnetCsv(text) {
  const names = new Array(521).fill('Sound');
  const lines = text.trim().split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const m = lines[i].match(/^(\d+),[^,]+,(.+)$/);
    if (!m) continue;
    const idx = parseInt(m[1], 10);
    if (idx >= 0 && idx < 521) {
      names[idx] = m[2].replace(/^"|"$/g, '').trim();
    }
  }
  return names;
}

export class MirEngine {
  constructor({
    sampleRate = 48000,
    config = {},
    modelUrls = {},
    onFrame = null,
    onStatus = null,
  } = {}) {
    this.sampleRate = sampleRate;
    this.modelUrls = {
      sileroVad: modelUrls.sileroVad || './model/silero_vad.onnx',
      yamnet: modelUrls.yamnet || './model/yamnet.onnx',
      yamnetCsv: modelUrls.yamnetCsv || './model/yamnet_class_map.csv',
      fireredAed: modelUrls.fireredAed || './model/fireredvad_aed.onnx',
      fireredCmvn: modelUrls.fireredCmvn || './model/fireredvad_cmvn.ark',
    };
    this.onFrame = onFrame;
    this.onStatus = onStatus;

    this.config = {
      speechEnabled: config.speechEnabled ?? true,
      speechMode: config.speechMode || 'firered-speech',
      vocalsEnabled: config.vocalsEnabled ?? true,
      vocalsMode: config.vocalsMode || 'firered-vocals',
      chordsEnabled: config.chordsEnabled ?? true,
      chordsMode: config.chordsMode || 'chroma-hmm',
      eventsEnabled: config.eventsEnabled ?? true,
      eventsMode: config.eventsMode || 'yamnet-all',
    };

    // Shared FFT & DSP tables
    this.fft = buildFft(N_FFT);
    this.hann = buildHannWindow(N_FFT);
    this.melFilters = buildMel24(sampleRate);
    this.chromaMap = buildChromaBinMap(sampleRate);
    this.binHz = sampleRate / N_FFT;

    // STFT ring buffers (mono + side for stereo Mid/Side vocal analysis)
    this.monoRing = new Float32Array(N_FFT);
    this.sideRing = new Float32Array(N_FFT);
    this.ringPos = 0;
    this.samplesSinceHop = 0;
    this.fftRe = new Float32Array(N_FFT);
    this.fftIm = new Float32Array(N_FFT);
    this.mag = new Float32Array(N_BINS);
    this.prevMag = new Float32Array(N_BINS);
    this.sideRe = new Float32Array(N_FFT);
    this.sideIm = new Float32Array(N_FFT);
    this.mel24 = new Float32Array(24);
    this.prevMel24 = new Float32Array(24);

    // 16 kHz resampler for Silero VAD + YAMNet + FireRedVAD
    this.dsFilter = createLowpassBiquad(sampleRate, 7600);
    this.resamplePhase = 0;
    this.prevSample16k = 0;

    // Silero VAD state
    this.sileroSession = null;
    this.sileroState = null;
    this.sileroSrTensor = null;
    this.sileroStatus = 'idle';
    this._sileroInitPromise = null;
    this._sileroBusy = false;
    this.sileroBuf = new Float32Array(SILERO_CONTEXT + SILERO_CHUNK);
    this.sileroContext = new Float32Array(SILERO_CONTEXT);
    this.sileroFill = 0;
    this.sileroProb = 0;

    // YAMNet state
    this.yamnetSession = null;
    this.yamnetClassNames = null;
    this.yamnetStatus = 'idle';
    this._yamnetInitPromise = null;
    this._yamnetBusy = false;
    this.yamnetRing = new Float32Array(YAMNET_WINDOW);
    this.yamnetWritePos = 0;
    this.yamnetFilled = 0;
    this.yamnetSinceHop = 0;
    this.yamnetSpeechProb = 0;
    this.yamnetVocalProb = 0;
    this.yamnetMusicProb = 0;
    this.yamnetTopInstruments = [];
    this.yamnetTopAll = [];

    // FireRedVAD AED state (Speech / Singing / Music DFSMN on 80-bin Kaldi Fbank + CMVN)
    this.fireredSession = null;
    this.fireredCmvn = null;
    this.fireredStatus = 'idle';
    this._fireredInitPromise = null;
    this._fireredBusy = false;
    this.fireredFft = buildFft(FIRERED_FFT_SIZE);
    this.fireredWin = buildPoveyWindow(FIRERED_FRAME_LEN);
    this.fireredMel = buildKaldiMel80();
    this.fireredPcmRing = new Float32Array(FIRERED_FRAME_LEN);
    this.fireredPcmPos = 0;
    this.fireredPcmFilled = 0;
    this.fireredPcmSinceShift = 0;
    this.fireredFrameScratch = new Float32Array(FIRERED_FRAME_LEN);
    this.fireredRe = new Float32Array(FIRERED_FFT_SIZE);
    this.fireredIm = new Float32Array(FIRERED_FFT_SIZE);
    this.fireredFeatRing = new Float32Array(FIRERED_WIN_FRAMES * FIRERED_MEL_BINS);
    this.fireredFeatWriteFrame = 0;
    this.fireredFeatFilled = 0;
    this.fireredFramesSinceHop = 0;
    this.fireredSpeechProb = 0;
    this.fireredSingingProb = 0;
    this.fireredMusicProb = 0;

    // Shared ORT loader
    this.ort = null;
    this._ortInitPromise = null;

    // Speech DSP state
    this.envHistory = new Float32Array(48); // ~1 s of ~47 Hz vocal-band envelope for 3-6 Hz syllabic modulation
    this.envPos = 0;
    this.dspSpeechProb = 0;
    this.speechSmoothed = 0;

    // Vocals DSP state
    this.vocalPitchFluxHist = new Float32Array(32);
    this.vocalFluxPos = 0;
    this.dspVocalMidProb = 0;
    this.dspVocalFormantProb = 0;
    this.vocalSmoothed = 0;
    this.lastMidRatio = 0.5;

    // Chords & Key state
    this.chromaSmooth = new Float32Array(12);
    this.bassChromaSmooth = new Float32Array(12);
    this.keyChromaAccum = new Float32Array(12);
    this.chordPosteriors = new Float32Array(CHORD_TEMPLATES_7TH.length);
    this.currentChord = '—';
    this.currentChordConf = 0;
    this.currentChordTones = [];
    this.currentKey = '';
    this.dspTimbreBands = [];

    this.lastEmitMs = 0;
    this.emitIntervalMs = 50; // ~20 Hz UI updates
    this.currentTimeSec = 0;

    this._syncRequiredModels();
  }

  anyPanelEnabled() {
    const c = this.config;
    return Boolean(
      c.speechEnabled ||
      c.vocalsEnabled ||
      c.chordsEnabled ||
      c.eventsEnabled
    );
  }

  needsSilero() {
    return this.config.speechEnabled && this.config.speechMode === 'silero-vad';
  }

  needsYamnet() {
    const c = this.config;
    return Boolean(
      (c.speechEnabled && c.speechMode === 'yamnet-speech') ||
      (c.vocalsEnabled && c.vocalsMode === 'yamnet-vocals') ||
      (c.eventsEnabled && (c.eventsMode === 'yamnet-instruments' || c.eventsMode === 'yamnet-all'))
    );
  }

  needsFireRed() {
    const c = this.config;
    return Boolean(
      (c.speechEnabled && c.speechMode === 'firered-speech') ||
      (c.vocalsEnabled && c.vocalsMode === 'firered-vocals')
    );
  }

  setConfig(partial) {
    Object.assign(this.config, partial);
    this._syncRequiredModels();
    this._emitStatuses();
  }

  _emitStatuses() {
    if (!this.onStatus) return;
    this.onStatus({
      silero: this.sileroStatus,
      yamnet: this.yamnetStatus,
      firered: this.fireredStatus,
    });
  }

  _syncRequiredModels() {
    if (this.needsSilero() && !this.sileroSession && this.sileroStatus === 'idle') {
      this._initSilero();
    }
    if (this.needsYamnet() && !this.yamnetSession && this.yamnetStatus === 'idle') {
      this._initYamnet();
    }
    if (this.needsFireRed() && !this.fireredSession && this.fireredStatus === 'idle') {
      this._initFireRed();
    }
  }

  async _ensureOrt() {
    if (this.ort) return this.ort;
    if (this._ortInitPromise) return this._ortInitPromise;
    this._ortInitPromise = (async () => {
      const ort = await import('onnxruntime-web/wasm');
      ort.env.wasm.numThreads = 1;
      if (typeof self !== 'undefined' && self.location) {
        const wasmCandidates = ['../ort/', './ort/', '/ort/', './node_modules/onnxruntime-web/dist/'];
        for (const base of wasmCandidates) {
          try {
            const absBase = new URL(base, self.location.href).href;
            const probe = await fetch(`${absBase}ort-wasm-simd-threaded.wasm`, { method: 'HEAD' });
            const ct = probe.headers.get('content-type') || '';
            if (probe.ok && !ct.includes('text/html')) {
              ort.env.wasm.wasmPaths = absBase;
              break;
            }
          } catch (_) {}
        }
      }
      this.ort = ort;
      return ort;
    })().catch((err) => {
      this._ortInitPromise = null;
      throw err;
    });
    return this._ortInitPromise;
  }

  async _fetchBytes(urls) {
    for (const url of urls) {
      if (!url) continue;
      try {
        const resp = await fetch(url);
        const ct = resp.headers.get('content-type') || '';
        if (resp.ok && !ct.includes('text/html')) {
          return new Uint8Array(await resp.arrayBuffer());
        }
      } catch (_) {}
    }
    return null;
  }

  async _initSilero() {
    if (this.sileroSession || this._sileroInitPromise) return this._sileroInitPromise;
    this.sileroStatus = 'loading';
    this._emitStatuses();
    this._sileroInitPromise = (async () => {
      try {
        const ort = await this._ensureOrt();
        const bytes = await this._fetchBytes([
          this.modelUrls.sileroVad,
          './model/silero_vad.onnx',
          '/model/silero_vad.onnx',
        ]);
        if (!bytes) {
          this.sileroStatus = 'missing';
          this._emitStatuses();
          return;
        }
        this.sileroSession = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
        this.sileroState = new ort.Tensor('float32', new Float32Array(2 * 1 * 128), [2, 1, 128]);
        this.sileroSrTensor = new ort.Tensor('int64', BigInt64Array.from([BigInt(MODEL_SR)]), []);
        this.sileroStatus = 'ready';
        this._emitStatuses();
      } catch (err) {
        console.error('[mir] Silero VAD init error:', err);
        this.sileroStatus = 'error';
        this._emitStatuses();
      } finally {
        this._sileroInitPromise = null;
      }
    })();
    return this._sileroInitPromise;
  }

  async _initYamnet() {
    if (this.yamnetSession || this._yamnetInitPromise) return this._yamnetInitPromise;
    this.yamnetStatus = 'loading';
    this._emitStatuses();
    this._yamnetInitPromise = (async () => {
      try {
        const ort = await this._ensureOrt();
        const [bytes, csvResp] = await Promise.all([
          this._fetchBytes([this.modelUrls.yamnet, './model/yamnet.onnx', '/model/yamnet.onnx']),
          (async () => {
            for (const url of [this.modelUrls.yamnetCsv, './model/yamnet_class_map.csv', '/model/yamnet_class_map.csv']) {
              try {
                const r = await fetch(url);
                if (r.ok) return await r.text();
              } catch (_) {}
            }
            return null;
          })(),
        ]);
        if (!bytes) {
          this.yamnetStatus = 'missing';
          this._emitStatuses();
          return;
        }
        if (csvResp) {
          this.yamnetClassNames = parseYamnetCsv(csvResp);
        }
        this.yamnetSession = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
        this.yamnetStatus = 'ready';
        this._emitStatuses();
      } catch (err) {
        console.error('[mir] YAMNet init error:', err);
        this.yamnetStatus = 'error';
        this._emitStatuses();
      } finally {
        this._yamnetInitPromise = null;
      }
    })();
    return this._yamnetInitPromise;
  }

  async _initFireRed() {
    if (this.fireredSession || this._fireredInitPromise) return this._fireredInitPromise;
    this.fireredStatus = 'loading';
    this._emitStatuses();
    this._fireredInitPromise = (async () => {
      try {
        const ort = await this._ensureOrt();
        const [modelBytes, cmvnBytes] = await Promise.all([
          this._fetchBytes([this.modelUrls.fireredAed, './model/fireredvad_aed.onnx', '/model/fireredvad_aed.onnx']),
          this._fetchBytes([this.modelUrls.fireredCmvn, './model/fireredvad_cmvn.ark', '/model/fireredvad_cmvn.ark']),
        ]);
        if (!modelBytes || !cmvnBytes) {
          this.fireredStatus = 'missing';
          this._emitStatuses();
          return;
        }
        this.fireredCmvn = parseKaldiCmvnArk(cmvnBytes);
        this.fireredSession = await ort.InferenceSession.create(modelBytes, { executionProviders: ['wasm'] });
        this.fireredStatus = 'ready';
        this._emitStatuses();
      } catch (err) {
        console.error('[mir] FireRedVAD AED init error:', err);
        this.fireredStatus = 'error';
        this._emitStatuses();
      } finally {
        this._fireredInitPromise = null;
      }
    })();
    return this._fireredInitPromise;
  }

  reset() {
    this.monoRing.fill(0);
    this.sideRing.fill(0);
    this.ringPos = 0;
    this.samplesSinceHop = 0;
    this.prevMag.fill(0);
    this.prevMel24.fill(0);
    this.dsFilter.reset();
    this.resamplePhase = 0;
    this.prevSample16k = 0;

    this.sileroContext.fill(0);
    this.sileroFill = 0;
    this.sileroProb = 0;
    if (this.ort && this.sileroSession) {
      this.sileroState = new this.ort.Tensor('float32', new Float32Array(2 * 1 * 128), [2, 1, 128]);
    }

    this.yamnetRing.fill(0);
    this.yamnetWritePos = 0;
    this.yamnetFilled = 0;
    this.yamnetSinceHop = 0;
    this.yamnetSpeechProb = 0;
    this.yamnetVocalProb = 0;
    this.yamnetMusicProb = 0;
    this.yamnetTopInstruments = [];
    this.yamnetTopAll = [];

    this.fireredPcmRing.fill(0);
    this.fireredPcmPos = 0;
    this.fireredPcmFilled = 0;
    this.fireredPcmSinceShift = 0;
    this.fireredFeatRing.fill(0);
    this.fireredFeatWriteFrame = 0;
    this.fireredFeatFilled = 0;
    this.fireredFramesSinceHop = 0;
    this.fireredSpeechProb = 0;
    this.fireredSingingProb = 0;
    this.fireredMusicProb = 0;

    this.envHistory.fill(0);
    this.envPos = 0;
    this.dspSpeechProb = 0;
    this.speechSmoothed = 0;
    this.vocalPitchFluxHist.fill(0);
    this.vocalFluxPos = 0;
    this.dspVocalMidProb = 0;
    this.dspVocalFormantProb = 0;
    this.vocalSmoothed = 0;

    this.chromaSmooth.fill(0);
    this.bassChromaSmooth.fill(0);
    this.keyChromaAccum.fill(0);
    this.chordPosteriors.fill(0);
    this.currentChord = '—';
    this.currentChordConf = 0;
    this.currentChordTones = [];
    this.currentKey = '';
    this.dspTimbreBands = [];
  }

  processAudio(left, right, currentTime = 0) {
    if (!this.anyPanelEnabled() || !left || left.length === 0) return;
    this.currentTimeSec = currentTime;
    const len = left.length;
    const hasStereo = Boolean(right && right.length === len);

    const runResample = this.needsSilero() || this.needsYamnet() || this.needsFireRed();
    const ratio = this.sampleRate / MODEL_SR;

    let chunkSumSq = 0;
    let chunkPeak = 0;
    let zcrCount = 0;
    let prevM = 0;

    for (let i = 0; i < len; i++) {
      const l = left[i];
      const r = hasStereo ? right[i] : l;
      const m = 0.5 * (l + r);
      const s = 0.5 * (l - r);

      chunkSumSq += m * m;
      const absM = Math.abs(l) > Math.abs(r) ? Math.abs(l) : Math.abs(r);
      if (absM > chunkPeak) chunkPeak = absM;
      if (i > 0 && ((m >= 0 && prevM < 0) || (m < 0 && prevM >= 0))) zcrCount++;
      prevM = m;

      // Feed 16 kHz resampler for ONNX models
      if (runResample) {
        const filt = this.dsFilter.processSample(m);
        this.resamplePhase += 1;
        while (this.resamplePhase >= ratio) {
          this.resamplePhase -= ratio;
          const frac = 1 - this.resamplePhase;
          const sample16 = this.prevSample16k + (filt - this.prevSample16k) * Math.max(0, Math.min(1, frac));
          this._push16kSample(sample16);
        }
        this.prevSample16k = filt;
      }

      // Write into 2048-pt STFT ring buffers
      this.monoRing[this.ringPos] = m;
      this.sideRing[this.ringPos] = s;
      this.ringPos = (this.ringPos + 1) & (N_FFT - 1);
      this.samplesSinceHop++;

      if (this.samplesSinceHop >= STFT_HOP) {
        this.samplesSinceHop = 0;
        const chunkRms = Math.sqrt(chunkSumSq / Math.max(1, i + 1));
        const zcr = zcrCount / Math.max(1, i);
        this._processStftFrame(chunkRms, chunkPeak, zcr);
      }
    }

    const nowMs = performance.now();
    if (nowMs - this.lastEmitMs >= this.emitIntervalMs) {
      this.lastEmitMs = nowMs;
      this._emitFrame();
    }
  }

  _push16kSample(s) {
    if (this.needsSilero() && this.sileroSession) {
      this.sileroBuf[SILERO_CONTEXT + this.sileroFill] = s;
      this.sileroFill++;
      if (this.sileroFill >= SILERO_CHUNK) {
        this.sileroFill = 0;
        if (!this._sileroBusy) {
          this.sileroBuf.set(this.sileroContext, 0);
          const inputCopy = this.sileroBuf.slice();
          this.sileroContext.set(this.sileroBuf.subarray(SILERO_CHUNK, SILERO_CHUNK + SILERO_CONTEXT));
          this._runSileroAsync(inputCopy);
        } else {
          this.sileroContext.set(this.sileroBuf.subarray(SILERO_CHUNK, SILERO_CHUNK + SILERO_CONTEXT));
        }
      }
    }

    if (this.needsYamnet() && this.yamnetSession) {
      this.yamnetRing[this.yamnetWritePos] = s;
      this.yamnetWritePos = (this.yamnetWritePos + 1) % YAMNET_WINDOW;
      if (this.yamnetFilled < YAMNET_WINDOW) this.yamnetFilled++;
      this.yamnetSinceHop++;
      if (this.yamnetFilled >= YAMNET_WINDOW && this.yamnetSinceHop >= YAMNET_HOP) {
        this.yamnetSinceHop = 0;
        if (!this._yamnetBusy) {
          const wave = new Float32Array(YAMNET_WINDOW);
          const firstLen = YAMNET_WINDOW - this.yamnetWritePos;
          wave.set(this.yamnetRing.subarray(this.yamnetWritePos), 0);
          wave.set(this.yamnetRing.subarray(0, this.yamnetWritePos), firstLen);
          this._runYamnetAsync(wave);
        }
      }
    }

    if (this.needsFireRed() && this.fireredSession && this.fireredCmvn) {
      // Scale float [-1, 1] to Kaldi int16 amplitude range [-32768, 32768]
      this.fireredPcmRing[this.fireredPcmPos] = s * 32768.0;
      this.fireredPcmPos = (this.fireredPcmPos + 1) % FIRERED_FRAME_LEN;
      if (this.fireredPcmFilled < FIRERED_FRAME_LEN) this.fireredPcmFilled++;
      this.fireredPcmSinceShift++;
      if (this.fireredPcmFilled >= FIRERED_FRAME_LEN && this.fireredPcmSinceShift >= FIRERED_FRAME_SHIFT) {
        this.fireredPcmSinceShift = 0;
        this._computeFireRedFbankFrame();
      }
    }
  }

  _computeFireRedFbankFrame() {
    const frame = this.fireredFrameScratch;
    const ring = this.fireredPcmRing;
    const startPos = this.fireredPcmPos;
    let mean = 0;
    let peak = 0;
    for (let i = 0; i < FIRERED_FRAME_LEN; i++) {
      const v = ring[(startPos + i) % FIRERED_FRAME_LEN];
      frame[i] = v;
      mean += v;
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }
    mean /= FIRERED_FRAME_LEN;
    for (let i = 0; i < FIRERED_FRAME_LEN; i++) frame[i] -= mean;
    for (let i = FIRERED_FRAME_LEN - 1; i > 0; i--) frame[i] -= 0.97 * frame[i - 1];
    frame[0] -= 0.97 * frame[0];

    const re = this.fireredRe;
    const im = this.fireredIm;
    re.fill(0);
    im.fill(0);
    const win = this.fireredWin;
    for (let i = 0; i < FIRERED_FRAME_LEN; i++) re[i] = frame[i] * win[i];
    this.fireredFft(re, im);

    const { means, invStd } = this.fireredCmvn;
    const mel = this.fireredMel;
    const outOff = this.fireredFeatWriteFrame * FIRERED_MEL_BINS;
    for (let b = 0; b < FIRERED_MEL_BINS; b++) {
      const mb = mel[b];
      let e = 0;
      const wArr = mb.weights;
      const s0 = mb.start;
      for (let k = 0; k < wArr.length; k++) {
        const idx = s0 + k;
        e += wArr[k] * (re[idx] * re[idx] + im[idx] * im[idx]);
      }
      const logE = Math.log(Math.max(e, 1.1920929e-7));
      this.fireredFeatRing[outOff + b] = (logE - means[b]) * invStd[b];
    }

    this.fireredFeatWriteFrame = (this.fireredFeatWriteFrame + 1) % FIRERED_WIN_FRAMES;
    if (this.fireredFeatFilled < FIRERED_WIN_FRAMES) this.fireredFeatFilled++;
    this.fireredFramesSinceHop++;

    if (this.fireredFeatFilled >= 20 && this.fireredFramesSinceHop >= FIRERED_HOP_FRAMES) {
      this.fireredFramesSinceHop = 0;
      if (peak < 45) {
        // Silence gate (~-57 dBFS in int16 scale)
        this.fireredSpeechProb *= 0.5;
        this.fireredSingingProb *= 0.5;
        this.fireredMusicProb *= 0.5;
        return;
      }
      if (!this._fireredBusy) {
        const nFrames = this.fireredFeatFilled;
        const featCopy = new Float32Array(nFrames * FIRERED_MEL_BINS);
        if (nFrames < FIRERED_WIN_FRAMES) {
          featCopy.set(this.fireredFeatRing.subarray(0, nFrames * FIRERED_MEL_BINS), 0);
        } else {
          const split = this.fireredFeatWriteFrame * FIRERED_MEL_BINS;
          const tailLen = this.fireredFeatRing.length - split;
          featCopy.set(this.fireredFeatRing.subarray(split), 0);
          featCopy.set(this.fireredFeatRing.subarray(0, split), tailLen);
        }
        this._runFireRedAsync(featCopy, nFrames);
      }
    }
  }

  async _runFireRedAsync(featCopy, nFrames) {
    if (!this.fireredSession || !this.ort) return;
    this._fireredBusy = true;
    try {
      const inName = this.fireredSession.inputNames[0];
      const outName = this.fireredSession.outputNames[0];
      const inTensor = new this.ort.Tensor('float32', featCopy, [1, nFrames, FIRERED_MEL_BINS]);
      const out = await this.fireredSession.run({ [inName]: inTensor });
      const probs = out[outName]?.data;
      if (!probs || probs.length < nFrames * 3) return;

      // Average recent frames slightly inside the right edge (~40-100 ms lookahead)
      // so the non-streaming DFSMN has clean right context without adding noticeable lag.
      const endFrame = Math.max(1, nFrames - 4);
      const startFrame = Math.max(0, endFrame - 6);
      const cnt = Math.max(1, endFrame - startFrame);
      let sp = 0, sg = 0, mu = 0;
      for (let f = startFrame; f < endFrame; f++) {
        sp += probs[f * 3 + 0];
        sg += probs[f * 3 + 1];
        mu += probs[f * 3 + 2];
      }
      sp /= cnt;
      sg /= cnt;
      mu /= cnt;
      this.fireredSpeechProb = this.fireredSpeechProb * 0.30 + sp * 0.70;
      this.fireredSingingProb = this.fireredSingingProb * 0.30 + sg * 0.70;
      this.fireredMusicProb = this.fireredMusicProb * 0.35 + mu * 0.65;
    } catch (err) {
      console.error('[mir] FireRedVAD AED inference error:', err);
    } finally {
      this._fireredBusy = false;
    }
  }

  async _runSileroAsync(inputCopy) {
    if (!this.sileroSession || !this.ort) return;
    this._sileroBusy = true;
    try {
      const inTensor = new this.ort.Tensor('float32', inputCopy, [1, SILERO_CONTEXT + SILERO_CHUNK]);
      const out = await this.sileroSession.run({
        input: inTensor,
        state: this.sileroState,
        sr: this.sileroSrTensor,
      });
      if (out.output?.data?.length > 0) {
        this.sileroProb = Math.max(0, Math.min(1, out.output.data[0]));
      }
      if (out.stateN) {
        this.sileroState = out.stateN;
      }
    } catch (err) {
      console.error('[mir] Silero inference error:', err);
    } finally {
      this._sileroBusy = false;
    }
  }

  async _runYamnetAsync(waveform) {
    if (!this.yamnetSession || !this.ort) return;
    this._yamnetBusy = true;
    try {
      // Quick silence gate to avoid running YAMNet on dead silence
      let peak = 0;
      for (let i = 0; i < waveform.length; i += 16) {
        const a = Math.abs(waveform[i]);
        if (a > peak) peak = a;
      }
      if (peak < 0.002) {
        this.yamnetSpeechProb *= 0.5;
        this.yamnetVocalProb *= 0.5;
        this.yamnetMusicProb *= 0.5;
        this.yamnetTopInstruments = [];
        this.yamnetTopAll = [];
        return;
      }

      const inName = this.yamnetSession.inputNames[0];
      const inTensor = new this.ort.Tensor('float32', waveform, [waveform.length]);
      const out = await this.yamnetSession.run({ [inName]: inTensor });
      const scores = out[this.yamnetSession.outputNames[0]]?.data;
      if (!scores || scores.length < 521) return;

      let spMax = 0;
      for (const id of YAMNET_SPEECH_IDS) {
        if (scores[id] > spMax) spMax = scores[id];
      }
      this.yamnetSpeechProb = this.yamnetSpeechProb * 0.35 + spMax * 0.65;

      let voxMax = 0;
      for (const id of YAMNET_VOCAL_IDS) {
        if (scores[id] > voxMax) voxMax = scores[id];
      }
      this.yamnetVocalProb = this.yamnetVocalProb * 0.35 + voxMax * 0.65;
      this.yamnetMusicProb = this.yamnetMusicProb * 0.4 + scores[132] * 0.6;

      // Top 12 instruments & top 12 all events (enough depth to track slotted items smoothly)
      const names = this.yamnetClassNames;
      const topInst = [];
      const topAll = [];
      const maxTop = 12;
      for (let i = 0; i < 521; i++) {
        const p = scores[i];
        if (p < 0.025) continue;
        const name = names ? names[i] : `Class ${i}`;
        if (topAll.length < maxTop || p > topAll[topAll.length - 1].prob) {
          topAll.push({ name, prob: p });
          topAll.sort((a, b) => b.prob - a.prob);
          if (topAll.length > maxTop) topAll.length = maxTop;
        }
        if (YAMNET_INSTRUMENT_IDS.has(i) && (topInst.length < maxTop || p > topInst[topInst.length - 1].prob)) {
          topInst.push({ name, prob: p });
          topInst.sort((a, b) => b.prob - a.prob);
          if (topInst.length > maxTop) topInst.length = maxTop;
        }
      }
      this.yamnetTopInstruments = topInst;
      this.yamnetTopAll = topAll;
    } catch (err) {
      console.error('[mir] YAMNet inference error:', err);
    } finally {
      this._yamnetBusy = false;
    }
  }

  _processStftFrame(rms, peak, zcr) {
    const isSilent = rms < 0.0025;
    // Copy windowed ring buffers into FFT scratch
    const re = this.fftRe;
    const im = this.fftIm;
    const sRe = this.sideRe;
    const sIm = this.sideIm;
    const needSideFft = this.config.vocalsEnabled && this.config.vocalsMode === 'dsp-mid-side';

    for (let i = 0; i < N_FFT; i++) {
      const idx = (this.ringPos + i) & (N_FFT - 1);
      const w = this.hann[i];
      re[i] = this.monoRing[idx] * w;
      im[i] = 0;
      if (needSideFft) {
        sRe[i] = this.sideRing[idx] * w;
        sIm[i] = 0;
      }
    }
    this.fft(re, im);
    if (needSideFft) this.fft(sRe, sIm);

    const mag = this.mag;
    const prevMag = this.prevMag;
    let totalMag = 0;
    let centroidNum = 0;
    let flux = 0;
    let subBassE = 0;
    let lowMidE = 0;
    let vocalMidE = 0;
    let vocalSideE = 0;
    let presE = 0;
    let airE = 0;
    let logMagSum = 0;
    let flatCount = 0;
    let peakCount = 0;

    for (let k = 1; k < N_BINS; k++) {
      const m = Math.hypot(re[k], im[k]);
      mag[k] = m;
      const f = k * this.binHz;
      totalMag += m;
      centroidNum += f * m;
      const diff = m - prevMag[k];
      if (diff > 0) flux += diff;

      if (f >= 20 && f < 130) subBassE += m * m;
      else if (f >= 130 && f < 300) lowMidE += m * m;
      else if (f >= 300 && f <= 3400) {
        vocalMidE += m * m;
        if (needSideFft) {
          const sm = Math.hypot(sRe[k], sIm[k]);
          vocalSideE += sm * sm;
        }
        logMagSum += Math.log(m + 1e-7);
        flatCount++;
        if (k > 2 && k < N_BINS - 2 && m > prevMag[k] * 0.4 && m > mag[k - 1] * 1.35) {
          peakCount++;
        }
      } else if (f > 3400 && f <= 8000) presE += m * m;
      else if (f > 8000) airE += m * m;
    }

    const totalE = subBassE + lowMidE + vocalMidE + presE + airE + 1e-12;
    const centroidHz = totalMag > 1e-6 ? centroidNum / totalMag : 0;
    const vocalBandMean = flatCount > 0 ? Math.sqrt(vocalMidE / flatCount) : 0;
    const geoMean = flatCount > 0 ? Math.exp(logMagSum / flatCount) : 0;
    const flatness = vocalBandMean > 1e-7 ? Math.min(1, geoMean / vocalBandMean) : 1;

    // 24-band Mel energies
    const mel = this.mel24;
    for (let m = 0; m < 24; m++) {
      const flt = this.melFilters[m];
      let sum = 0;
      for (let k = flt.start; k <= flt.end; k++) {
        sum += mag[k] * flt.weights[k - flt.start];
      }
      mel[m] = Math.log1p(sum * 6.0);
    }

    // --- 1) Speech DSP VAD ---
    this.envHistory[this.envPos] = isSilent ? 0 : Math.sqrt(vocalMidE);
    this.envPos = (this.envPos + 1) % this.envHistory.length;
    if (this.config.speechEnabled && this.config.speechMode === 'dsp-vad') {
      if (isSilent) {
        this.dspSpeechProb *= 0.72;
      } else {
        const vocalRatio = vocalMidE / totalE;
        // Syllabic 3-6 Hz envelope modulation variance over 1s buffer
        let eMean = 0;
        for (let i = 0; i < this.envHistory.length; i++) eMean += this.envHistory[i];
        eMean /= this.envHistory.length;
        let eVar = 0;
        for (let i = 0; i < this.envHistory.length; i++) {
          const d = this.envHistory[i] - eMean;
          eVar += d * d;
        }
        const modDepth = eMean > 1e-5 ? Math.min(1, Math.sqrt(eVar / this.envHistory.length) / (eMean * 1.1)) : 0;
        const zcrOk = zcr > 0.02 && zcr < 0.22 ? 1.0 : 0.35;
        const lowBassPenalty = (subBassE / totalE) > 0.38 ? 0.45 : 1.0;
        const raw = Math.max(0, Math.min(1, (vocalRatio * 1.15) * (0.45 + 0.55 * modDepth) * (1 - flatness * 0.65) * zcrOk * lowBassPenalty));
        this.dspSpeechProb = this.dspSpeechProb * 0.78 + raw * 0.22;
      }
    }

    // --- 2) Vocals DSP SVD (Mid/Side & Formant) ---
    if (this.config.vocalsEnabled && (this.config.vocalsMode === 'dsp-mid-side' || this.config.vocalsMode === 'dsp-formant')) {
      if (isSilent) {
        this.dspVocalMidProb *= 0.75;
        this.dspVocalFormantProb *= 0.75;
      } else {
        const vocalRatio = vocalMidE / totalE;
        const harmonicity = Math.max(0, Math.min(1, 1 - flatness * 1.15));
        const peakScore = Math.min(1, peakCount / 18);
        const rawFormant = Math.max(0, Math.min(1, vocalRatio * 1.35 * (0.5 + 0.5 * harmonicity) * (0.45 + 0.55 * peakScore)));
        this.dspVocalFormantProb = this.dspVocalFormantProb * 0.84 + rawFormant * 0.16;

        if (needSideFft) {
          const midRatio = vocalMidE / (vocalMidE + vocalSideE + 1e-9);
          this.lastMidRatio = this.lastMidRatio * 0.8 + midRatio * 0.2;
          const centerFocus = Math.max(0, Math.min(1, (this.lastMidRatio - 0.42) / 0.45));
          const rawMid = Math.max(0, Math.min(1, rawFormant * (0.35 + 0.85 * centerFocus)));
          this.dspVocalMidProb = this.dspVocalMidProb * 0.84 + rawMid * 0.16;
        }
      }
    }

    // --- 3) Chords & Key ---
    const needChroma = this.config.chordsEnabled;
    if (needChroma) {
      const chroma = new Float32Array(12);
      const bassChroma = new Float32Array(12);
      const { pcArr, weightArr, bassWeightArr } = this.chromaMap;
      for (let k = 2; k < N_BINS; k++) {
        const pc = pcArr[k];
        if (pc < 0) continue;
        const p = mag[k] * mag[k];
        chroma[pc] += p * weightArr[k];
        if (bassWeightArr[k] > 0) bassChroma[pc] += p * bassWeightArr[k];
      }
      // Normalize frame chroma
      let cMax = 0, bMax = 0;
      for (let i = 0; i < 12; i++) {
        chroma[i] = Math.sqrt(chroma[i]);
        bassChroma[i] = Math.sqrt(bassChroma[i]);
        if (chroma[i] > cMax) cMax = chroma[i];
        if (bassChroma[i] > bMax) bMax = bassChroma[i];
      }
      const alphaC = this.config.chordsMode === 'chroma-triads' ? 0.34 : 0.16;
      for (let i = 0; i < 12; i++) {
        const nc = (!isSilent && cMax > 1e-5) ? chroma[i] / cMax : 0;
        const nb = (!isSilent && bMax > 1e-5) ? bassChroma[i] / bMax : 0;
        this.chromaSmooth[i] = this.chromaSmooth[i] * (1 - alphaC) + nc * alphaC;
        this.bassChromaSmooth[i] = this.bassChromaSmooth[i] * (1 - alphaC) + nb * alphaC;
        if (!isSilent && cMax > 1e-5) {
          this.keyChromaAccum[i] = this.keyChromaAccum[i] * 0.996 + nc * 0.004;
        }
      }

      if (this.config.chordsEnabled) {
        this._updateChordAndKey(isSilent);
      }
    }

    // --- 4) DSP Band Instrument Estimator ---
    if (this.config.eventsEnabled && this.config.eventsMode === 'dsp-timbre') {
      if (isSilent) {
        this.dspTimbreBands = [];
      } else {
        const fluxNorm = Math.min(1, flux / (totalMag * 0.6 + 1e-5));
        const bands = [
          { name: 'Bass / Sub', prob: Math.min(1, Math.sqrt((subBassE + lowMidE * 0.35) / totalE) * 1.15) },
          { name: 'Drums / Perc', prob: Math.min(1, fluxNorm * 0.85 + Math.sqrt(subBassE / totalE) * 0.35) },
          { name: 'Keys / Guitar', prob: Math.min(1, Math.sqrt((lowMidE * 0.6 + vocalMidE * 0.7) / totalE) * (1 - flatness * 0.5)) },
          { name: 'Lead / Voice', prob: Math.min(1, Math.sqrt(vocalMidE / totalE) * (1 - flatness * 0.7) * 1.05) },
          { name: 'Cymbals / Air', prob: Math.min(1, Math.sqrt((presE * 0.6 + airE) / totalE) * 1.45) },
        ];
        bands.sort((a, b) => b.prob - a.prob);
        this.dspTimbreBands = bands;
      }
    }

    prevMag.set(mag);
    this.prevMel24.set(mel);
  }

  _updateChordAndKey(isSilent) {
    if (isSilent) {
      this.currentChordConf *= 0.82;
      if (this.currentChordConf < 0.15) {
        this.currentChord = '—';
        this.currentChordTones = [];
      }
      return;
    }

    const mode = this.config.chordsMode;
    const templates = mode === 'chroma-triads' ? CHORD_TEMPLATES_TRIAD : CHORD_TEMPLATES_7TH;
    const vec = new Float32Array(12);
    let norm = 0;
    for (let i = 0; i < 12; i++) {
      vec[i] = mode === 'bass-chroma'
        ? this.chromaSmooth[i] * 0.65 + this.bassChromaSmooth[i] * 0.55
        : this.chromaSmooth[i];
      norm += vec[i] * vec[i];
    }
    norm = Math.sqrt(norm);
    if (norm < 1e-5) return;
    for (let i = 0; i < 12; i++) vec[i] /= norm;

    // Find top chord template score (with sticky HMM smoothing for chroma-hmm)
    let bestIdx = 0;
    let bestScore = -Infinity;
    const sticky = mode === 'chroma-hmm' ? 0.82 : (mode === 'bass-chroma' ? 0.68 : 0.42);
    for (let t = 0; t < templates.length; t++) {
      const tpl = templates[t];
      let dot = 0;
      for (let i = 0; i < 12; i++) dot += vec[i] * tpl.vec[i];
      // Slight parsimony penalty on 7ths so clean triads win unless the 7th is genuinely present
      let score = tpl.isSeventh ? dot - 0.035 : dot;
      if (mode === 'bass-chroma') {
        score += this.bassChromaSmooth[tpl.root] * 0.14;
      }
      if (t < this.chordPosteriors.length) {
        const sm = this.chordPosteriors[t] * sticky + score * (1 - sticky);
        this.chordPosteriors[t] = sm;
        if (sm > bestScore) {
          bestScore = sm;
          bestIdx = t;
        }
      } else if (score > bestScore) {
        bestScore = score;
        bestIdx = t;
      }
    }

    const chosen = templates[bestIdx];
    this.currentChord = chosen.label;
    this.currentChordConf = Math.max(0, Math.min(1, (bestScore - 0.35) / 0.55));
    this.currentChordTones = chosen.tones;

    // Musical Key estimation via Krumhansl-Schmuckler or Temperley
    let kMean = 0;
    for (let i = 0; i < 12; i++) kMean += this.keyChromaAccum[i];
    kMean /= 12;
    let kNorm = 0;
    const kCentered = new Float32Array(12);
    for (let i = 0; i < 12; i++) {
      kCentered[i] = this.keyChromaAccum[i] - kMean;
      kNorm += kCentered[i] * kCentered[i];
    }
    kNorm = Math.sqrt(kNorm);
    if (kNorm > 1e-4) {
      const profiles = mode === 'chroma-triads' ? KEY_PROFILES_TEMP : KEY_PROFILES_KS;
      let bestKey = '';
      let bestKeyScore = -Infinity;
      for (const prof of profiles) {
        let dot = 0;
        for (let i = 0; i < 12; i++) dot += (kCentered[i] / kNorm) * prof.vec[i];
        if (dot > bestKeyScore) {
          bestKeyScore = dot;
          bestKey = prof.label;
        }
      }
      if (bestKeyScore > 0.25) {
        this.currentKey = bestKey;
      }
    }
  }

  _emitFrame() {
    if (!this.onFrame) return;
    const c = this.config;

    // Resolve Speech output
    let speechProb = 0;
    let speechStatus = 'ready';
    if (c.speechEnabled) {
      if (c.speechMode === 'silero-vad') {
        speechProb = this.sileroProb;
        speechStatus = this.sileroStatus;
      } else if (c.speechMode === 'firered-speech') {
        speechProb = this.fireredSpeechProb;
        speechStatus = this.fireredStatus;
      } else if (c.speechMode === 'yamnet-speech') {
        speechProb = this.yamnetSpeechProb;
        speechStatus = this.yamnetStatus;
      } else {
        speechProb = this.dspSpeechProb;
      }
      this.speechSmoothed = this.speechSmoothed * 0.5 + speechProb * 0.5;
    }

    // Resolve Vocals output
    let vocalProb = 0;
    let vocalStatus = 'ready';
    if (c.vocalsEnabled) {
      if (c.vocalsMode === 'firered-vocals') {
        vocalProb = this.fireredSingingProb;
        vocalStatus = this.fireredStatus;
      } else if (c.vocalsMode === 'yamnet-vocals') {
        vocalProb = this.yamnetVocalProb;
        vocalStatus = this.yamnetStatus;
      } else if (c.vocalsMode === 'dsp-mid-side') {
        vocalProb = this.dspVocalMidProb;
      } else {
        vocalProb = this.dspVocalFormantProb;
      }
      this.vocalSmoothed = this.vocalSmoothed * 0.55 + vocalProb * 0.45;
    }

    // Resolve Instruments / Events output
    let eventsTop = [];
    let eventsStatus = 'ready';
    if (c.eventsEnabled) {
      if (c.eventsMode === 'yamnet-instruments') {
        eventsTop = this.yamnetTopInstruments;
        eventsStatus = this.yamnetStatus;
      } else if (c.eventsMode === 'yamnet-all') {
        eventsTop = this.yamnetTopAll;
        eventsStatus = this.yamnetStatus;
      } else {
        eventsTop = this.dspTimbreBands;
      }
    }

    this.onFrame({
      speech: c.speechEnabled ? {
        prob: this.speechSmoothed,
        active: this.speechSmoothed >= 0.45,
        status: speechStatus,
      } : null,
      vocals: c.vocalsEnabled ? {
        prob: this.vocalSmoothed,
        active: this.vocalSmoothed >= (c.vocalsMode === 'firered-vocals' ? 0.45 : 0.35),
        midRatio: this.lastMidRatio,
        status: vocalStatus,
      } : null,
      chords: c.chordsEnabled ? {
        chord: this.currentChord,
        confidence: this.currentChordConf,
        key: this.currentKey,
        chroma: Array.from(this.chromaSmooth),
        tones: this.currentChordTones,
      } : null,
      events: c.eventsEnabled ? {
        top: eventsTop,
        status: eventsStatus,
      } : null,
    });
  }
}
