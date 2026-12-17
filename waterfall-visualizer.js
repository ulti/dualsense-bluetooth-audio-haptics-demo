import { freqToX, midiToXBounds, FREQ_MIN, FREQ_MAX, LOG_DENOM, PIANO_MIN_MIDI, PIANO_MAX_MIDI, NoteVisual } from './pitch-utils.js';
import { DEFAULT_COLORMAP_STOPS } from './colormaps.js';

const BLACK_KEY_CLASSES = new Set([1, 3, 6, 8, 10]);
const SEMITONE_SPAN_NORM = Math.log10(Math.pow(2, 1 / 12)) / LOG_DENOM; // exact constant fraction of canvas width per semitone
const NOTE_GREEN_BASE = [0.012, 1.0, 0.14];
const FFT_ALPHA_LUT = Float32Array.from({ length: 256 }, (_, b) => Math.min(1.0, Math.pow(b / 255, 0.55) * 0.95));
const FFT_BAR_BUCKETS = 16;
const SPECTRO_BUCKETS = 32;
const SPECTRO_BUCKET_RGB = Array.from({ length: SPECTRO_BUCKETS }, (_, b) => {
  const lum = Math.round(15 + ((b + 0.5) / SPECTRO_BUCKETS) * 125);
  return `rgb(${lum}, ${lum}, ${lum})`;
});

// Build 256-stop sRGB & linear-light chromaticity LUTs for any 8-stop cycling colormap
function buildColormapLuts(stops) {
  const list = Array.isArray(stops) && stops.length >= 2 ? stops : DEFAULT_COLORMAP_STOPS;
  const srgbLut = Array.from({ length: 256 }, (_, idx) => {
    const t = idx / 256;
    for (let i = 0; i < list.length - 1; i++) {
      const [t0, c0] = list[i];
      const [t1, c1] = list[i + 1];
      if (t <= t1 || i === list.length - 2) {
        const f = Math.max(0, Math.min(1, (t - t0) / Math.max(1e-6, t1 - t0)));
        const br = c0[0] + (c1[0] - c0[0]) * f;
        const bg = c0[1] + (c1[1] - c0[1]) * f;
        const bb = c0[2] + (c1[2] - c0[2]) * f;
        const maxCh = Math.max(br, bg, bb, 1);
        const floorBoost = maxCh < 165 ? 165 / maxCh : 1;
        return [
          Math.min(255, br * floorBoost),
          Math.min(255, bg * floorBoost),
          Math.min(255, bb * floorBoost),
        ];
      }
    }
    return [...list[0][1]];
  });

  const linearLut = srgbLut.map(([r, g, b]) => {
    const lr = Math.pow(r / 255, 2.2);
    const lg = Math.pow(g / 255, 2.2);
    const lb = Math.pow(b / 255, 2.2);
    const peak = Math.max(lr, lg, lb, 1e-4);
    return [
      Math.max(0.014, lr / peak),
      Math.max(0.014, lg / peak),
      Math.max(0.014, lb / peak),
    ];
  });

  return { srgbLut, linearLut };
}

let activeCycleLuts = buildColormapLuts(DEFAULT_COLORMAP_STOPS);

function sampleDullSharkCycleLut(phase) {
  const t = ((phase % 1) + 1) % 1;
  return activeCycleLuts.srgbLut[Math.floor(t * 256) & 255];
}

function sampleDullSharkLinearLut(phase) {
  const t = ((phase % 1) + 1) % 1;
  return activeCycleLuts.linearLut[Math.floor(t * 256) & 255];
}

export class WaterfallVisualizer {
  constructor({ canvas, ctx, pianoCanvas = null, analyserNode, dataArray, sampleRate = 48000 }) {
    this.canvas = canvas;
    this.ctx = ctx;
    this.pianoCanvas = pianoCanvas;
    this.pianoCtx = pianoCanvas ? pianoCanvas.getContext('2d') : null;
    this.analyserNode = analyserNode;
    this.dataArray = dataArray;
    this.sampleRate = sampleRate;

    // Configuration
    this.pixelsPerSecond = 220 / 3.5; // constant vertical scroll speed (~62.9 px/s -> 3.5s at 220px)
    this.soundWaveSpeedPxPerSec = 4500; // rapid acoustic shockwave (~49ms across 220px, ~98ms at 440px)
    this.spectroHistoryHeight = 1400; // retain ~22s of scrolling history so full-screen scroll immediately reveals recent past
    this.timeWindow = 3.5; // seconds visible on vertical scroll (scales dynamically with height)
    this.showFft = true;
    this.showNotes = true;
    this.noteMode = 'jit-mpe'; // 'jit-mpe' | 'basic-pitch' | 'harmonic-salience'
    this.showF0 = true;
    this.f0Mode = 'swift-f0'; // 'swift-f0' | 'fcpe' | 'rmvpe'
    this.f0StaleThresholdSec = 0.35;
    this.showBeats = true;
    this.energy = 0;
    this.colorScrollPhase = 0;

    // Adaptive live song-intensity envelopes for continuous HDR color breathing
    this._intensityFast = 0;
    this._intensitySlow = 0;
    this._lastIntensityTime = null;
    this.songIntensity = 0;
    this._intensityHistory = []; // { time, intensity } ring for speed-of-sound propagation delay

    // Cached 2D HDR Gaussian sprite sheet (hue x drive) for Fundamental Frequency halo tinting
    this._pitchPulseSheet = null;

    // Note collections
    this.notes = [];
    this.currentF0Notes = new Map(); // key -> NoteVisual
    this.activeBasicNotes = new Map(); // midi -> NoteVisual
    this.activeSalienceNotes = new Map(); // midi -> NoteVisual
    this.activeJitMpeNotes = new Map(); // midi -> NoteVisual
    this.onsets = []; // Active onset flash pulses
    this.drumHits = []; // Scrolling drum onset markers
    this.beats = []; // Scrolling beat gridlines
    this.currentBpm = 0;
    this.bpmConfidence = 0;
    this.beatStatus = 'ready';

    // Render loop state
    this.isRunning = false;
    this.animationFrameId = null;
    this._lastRenderTime = 0;

    // Offscreen scrolling grayscale spectrogram (GPU-resident circular ring buffer — zero self-blit & zero putImageData)
    this.spectroCanvas = document.createElement('canvas');
    this.spectroCtx = this.spectroCanvas.getContext('2d');
    this.spectroWriteRow = 0;
    this._spectroBucketX = Array.from({ length: SPECTRO_BUCKETS }, () => new Int32Array(128 * 2));
    this._spectroBucketCounts = new Int32Array(SPECTRO_BUCKETS);
    this.lastSpectroTime = null;
    this.spectroScrollAccum = 0;

    // Cached CSS size updated via ResizeObserver to avoid synchronous layout reads inside rAF
    this._cachedWidth = canvas ? canvas.clientWidth : 0;
    this._cachedHeight = canvas ? canvas.clientHeight : 0;
    if (canvas && typeof ResizeObserver !== 'undefined') {
      this._canvasResizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const box = entry.contentRect;
          if (box && box.width > 0 && box.height > 0) {
            this._cachedWidth = Math.round(box.width);
            this._cachedHeight = Math.round(box.height);
          }
        }
      });
      this._canvasResizeObserver.observe(canvas);
    }

    // Reusable scratch state & bin-to-X LUT to avoid per-frame allocations/log10 churn
    this._hdrRgbScratch = [0, 0, 0];
    this._hdrRgbScratch2 = [0, 0, 0];
    this._noteGradBuckets = new Array(12).fill(null);
    this._fftBucketCoords = Array.from({ length: FFT_BAR_BUCKETS }, () => new Float32Array(256 * 3));
    this._fftBucketCounts = new Int32Array(FFT_BAR_BUCKETS);
    this._fftBucketAlphaSum = new Float32Array(FFT_BAR_BUCKETS);
    this._fftBucketItems = new Int32Array(FFT_BAR_BUCKETS);
    this._driveSampleScratch = { impact: 0, anticipation: 0, intensity: 0, continuousDrive: 0, totalDrive: 0 };
    this._driveRows = Array.from({ length: 81 }, () => ({
      impact: 0,
      anticipation: 0,
      intensity: 0,
      continuousDrive: 0,
      totalDrive: 0,
    }));
    this._driveProfile = {
      rows: this._driveRows,
      steps: 16,
      height: 1,
      bottom: this._driveRows[16],
      sampleAtY: (y) => this._sampleDriveProfileAtY(y),
    };
    this._binNextXKey = '';
    this._binNextXCache = null;
    this._binMinIndex = 0;
    this._binMaxIndex = 0;

    // Offscreen light-map for combining Notes & Fundamental Frequency before
    // multiplicative (overlay) highlighting over the grayscale spectrogram
    this.overlayCanvas = document.createElement('canvas');
    this.overlayCtx = this.overlayCanvas.getContext('2d');

    // Half-res spectral-masked HDR bloom buffer + 1/2-res Gaussian glare scratch + 1/4-res wide halo
    this.bloomCanvas = document.createElement('canvas');
    this.bloomCtx = this.bloomCanvas.getContext('2d');
    this.bloomScratchCanvas = document.createElement('canvas');
    this.bloomScratchCtx = this.bloomScratchCanvas.getContext('2d');
    this.bloomWideCanvas = document.createElement('canvas');
    this.bloomWideCtx = this.bloomWideCanvas.getContext('2d');

    // Interactive piano axis state
    this.hoveredPianoMidi = null;
    this.pressedPianoMidi = null;
    /** @type {Set<number>} */
    this.extraPressedPianoMidis = new Set();
    /** @type {Map<number, { symbol: string, color?: string }> | null} */
    this.pianoButtonGuide = null;

    if (this.pianoCanvas) {
      this.renderPianoAxis();
      if (typeof window !== 'undefined') {
        this._onResize = () => this.renderPianoAxis();
        window.addEventListener('resize', this._onResize);
      }
    }
  }

  _computePianoLayout(width, height) {
    const totalKeys = PIANO_MAX_MIDI - PIANO_MIN_MIDI + 1;
    const midiToX = (m) => ((m - (PIANO_MIN_MIDI - 0.5)) / totalKeys) * width;
    const bh = Math.round(height * 0.5);
    const bw = Math.max(3, (0.64 / totalKeys) * width);

    const whiteMidiList = [];
    for (let m = PIANO_MIN_MIDI; m <= PIANO_MAX_MIDI; m++) {
      if (!BLACK_KEY_CLASSES.has(m % 12)) {
        whiteMidiList.push(m);
      }
    }

    const whiteKeys = [];
    for (let i = 0; i < whiteMidiList.length; i++) {
      const midi = whiteMidiList[i];
      const leftMidi = i === 0 ? PIANO_MIN_MIDI - 0.5 : (whiteMidiList[i - 1] + midi) / 2;
      const rightMidi = i === whiteMidiList.length - 1 ? PIANO_MAX_MIDI + 0.5 : (midi + whiteMidiList[i + 1]) / 2;
      const x0 = Math.round(midiToX(leftMidi)) + 0.5;
      const x1 = Math.round(midiToX(rightMidi)) + 0.5;
      const hasBlackOnLeft = i > 0 && midi - whiteMidiList[i - 1] === 2;
      whiteKeys.push({ midi, x0, x1, hasBlackOnLeft });
    }

    const blackKeys = [];
    for (let m = PIANO_MIN_MIDI; m <= PIANO_MAX_MIDI; m++) {
      if (!BLACK_KEY_CLASSES.has(m % 12)) continue;
      const cx = midiToX(m);
      const bx = Math.round(cx - bw / 2) + 0.5;
      const w = Math.max(2, Math.round(bw) - 1);
      blackKeys.push({ midi: m, bx, w, bh });
    }

    return { whiteKeys, blackKeys, bh, bw };
  }

  /**
   * Resolve the MIDI note number under a viewport coordinate on the piano axis canvas.
   * @param {number} clientX
   * @param {number} clientY
   * @returns {number | null}
   */
  getPianoMidiAtClientPoint(clientX, clientY) {
    if (!this.pianoCanvas) return null;
    const rect = this.pianoCanvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || x > rect.width || y < 0 || y > rect.height) return null;

    const { whiteKeys, blackKeys, bh } = this._computePianoLayout(rect.width, rect.height);
    if (y <= bh) {
      for (const k of blackKeys) {
        if (x >= k.bx - 0.5 && x <= k.bx + k.w + 0.5) {
          return k.midi;
        }
      }
    }
    for (const k of whiteKeys) {
      if (x >= k.x0 - 0.5 && x <= k.x1 + 0.5) {
        return k.midi;
      }
    }
    return null;
  }

  /**
   * Whether a viewport Y coordinate lies in the upper (black-key / chromatic) lane
   * of the piano axis canvas.
   * @param {number} clientY
   * @returns {boolean}
   */
  isPianoUpperLaneClientY(clientY) {
    if (!this.pianoCanvas) return false;
    const rect = this.pianoCanvas.getBoundingClientRect();
    if (rect.height <= 0) return false;
    const bh = Math.round(rect.height * 0.5);
    return clientY - rect.top <= bh;
  }

  /**
   * Return the next MIDI key to the left (`dir < 0`) or right (`dir > 0`).
   * In the upper lane (`upperLane = true`), steps chromatically (visiting black and white keys);
   * in the lower lane (`upperLane = false`), steps between white keys only.
   * @param {number} midi
   * @param {number} dir
   * @param {boolean} upperLane
   * @returns {number | null}
   */
  getAdjacentPianoMidi(midi, dir, upperLane) {
    if (typeof midi !== 'number' || !dir) return null;
    const step = dir > 0 ? 1 : -1;
    if (upperLane) {
      const next = midi + step;
      return next >= PIANO_MIN_MIDI && next <= PIANO_MAX_MIDI ? next : null;
    }
    for (let m = midi + step; m >= PIANO_MIN_MIDI && m <= PIANO_MAX_MIDI; m += step) {
      if (!BLACK_KEY_CLASSES.has(m % 12)) {
        return m;
      }
    }
    return null;
  }

  /**
   * Map a MIDI key down into the white-key lane: white keys stay on the same note,
   * black keys move to the next higher white key.
   * @param {number} midi
   * @returns {number}
   */
  getPianoLowerLaneMidi(midi) {
    if (BLACK_KEY_CLASSES.has(midi % 12)) {
      return Math.min(PIANO_MAX_MIDI, midi + 1);
    }
    return midi;
  }

  /**
   * Return the viewport center point for a given MIDI key on the piano axis canvas
   * in either the upper (black-key/chromatic) or lower (white-key) lane.
   * @param {number} midi
   * @param {boolean | null} [upperLane=null]
   * @returns {{ x: number, y: number } | null}
   */
  getPianoKeyClientCenter(midi, upperLane = null) {
    if (!this.pianoCanvas || typeof midi !== 'number') return null;
    const rect = this.pianoCanvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const { whiteKeys, bh } = this._computePianoLayout(rect.width, rect.height);
    const useUpper = upperLane === null ? BLACK_KEY_CLASSES.has(midi % 12) : Boolean(upperLane);
    if (useUpper) {
      const totalKeys = PIANO_MAX_MIDI - PIANO_MIN_MIDI + 1;
      const cx = ((midi - (PIANO_MIN_MIDI - 0.5)) / totalKeys) * rect.width;
      return {
        x: rect.left + cx,
        y: rect.top + bh * 0.5,
      };
    }
    const k = whiteKeys.find((w) => w.midi === midi);
    if (!k) return null;
    return {
      x: rect.left + (k.x0 + k.x1) * 0.5,
      y: rect.top + bh + (rect.height - bh) * 0.5,
    };
  }

  /**
   * Update the subtly highlighted hovered piano key.
   * @param {number | null} midi
   */
  setHoveredPianoMidi(midi) {
    const next = typeof midi === 'number' ? midi : null;
    if (next === this.hoveredPianoMidi) return;
    this.hoveredPianoMidi = next;
    this.renderPianoAxis();
  }

  /**
   * Update the actively pressed piano key highlight (pointer/mouse).
   * @param {number | null} midi
   */
  setPressedPianoMidi(midi) {
    const next = typeof midi === 'number' ? midi : null;
    if (next === this.pressedPianoMidi) return;
    this.pressedPianoMidi = next;
    this.renderPianoAxis();
  }

  /**
   * Update additional simultaneously pressed piano keys (e.g. controller chords).
   * @param {Iterable<number> | null} midis
   */
  setExtraPressedPianoMidis(midis) {
    const next = new Set();
    if (midis) {
      for (const m of midis) {
        if (typeof m === 'number') next.add(m);
      }
    }
    if (next.size === this.extraPressedPianoMidis.size) {
      let same = true;
      for (const m of next) {
        if (!this.extraPressedPianoMidis.has(m)) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    this.extraPressedPianoMidis = next;
    this.renderPianoAxis();
  }

  /**
   * Set or clear controller button symbols displayed on piano keys instead of C-octave labels.
   * @param {Map<number, { symbol: string, color?: string }> | null} guideMap
   */
  setPianoButtonGuide(guideMap) {
    this.pianoButtonGuide = guideMap && guideMap.size > 0 ? guideMap : null;
    this.renderPianoAxis();
  }

  _drawPianoButtonSymbol(ctx, symbol, cx, cy, size, color) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const r = size;
    if (symbol === 'dpadDown') {
      ctx.beginPath();
      ctx.moveTo(cx, cy + r * 0.95);
      ctx.lineTo(cx - r * 0.92, cy - r * 0.65);
      ctx.lineTo(cx + r * 0.92, cy - r * 0.65);
      ctx.closePath();
      ctx.fill();
    } else if (symbol === 'dpadUp') {
      ctx.beginPath();
      ctx.moveTo(cx, cy - r * 0.95);
      ctx.lineTo(cx - r * 0.92, cy + r * 0.65);
      ctx.lineTo(cx + r * 0.92, cy + r * 0.65);
      ctx.closePath();
      ctx.fill();
    } else if (symbol === 'dpadLeft') {
      ctx.beginPath();
      ctx.moveTo(cx - r * 0.95, cy);
      ctx.lineTo(cx + r * 0.65, cy - r * 0.92);
      ctx.lineTo(cx + r * 0.65, cy + r * 0.92);
      ctx.closePath();
      ctx.fill();
    } else if (symbol === 'dpadRight') {
      ctx.beginPath();
      ctx.moveTo(cx + r * 0.95, cy);
      ctx.lineTo(cx - r * 0.65, cy - r * 0.92);
      ctx.lineTo(cx - r * 0.65, cy + r * 0.92);
      ctx.closePath();
      ctx.fill();
    } else if (symbol === 'square') {
      ctx.lineWidth = Math.max(1.25, r * 0.34);
      const s = r * 1.48;
      ctx.strokeRect(cx - s * 0.5, cy - s * 0.5, s, s);
    } else if (symbol === 'cross') {
      ctx.lineWidth = Math.max(1.3, r * 0.36);
      const d = r * 0.72;
      ctx.beginPath();
      ctx.moveTo(cx - d, cy - d);
      ctx.lineTo(cx + d, cy + d);
      ctx.moveTo(cx + d, cy - d);
      ctx.lineTo(cx - d, cy + d);
      ctx.stroke();
    } else if (symbol === 'circle') {
      ctx.lineWidth = Math.max(1.25, r * 0.34);
      ctx.beginPath();
      ctx.arc(cx, cy, r * 0.82, 0, Math.PI * 2);
      ctx.stroke();
    } else if (symbol === 'triangle') {
      ctx.lineWidth = Math.max(1.25, r * 0.34);
      ctx.beginPath();
      ctx.moveTo(cx, cy - r * 0.86);
      ctx.lineTo(cx + r * 0.86, cy + r * 0.68);
      ctx.lineTo(cx - r * 0.86, cy + r * 0.68);
      ctx.closePath();
      ctx.stroke();
    }
    ctx.restore();
  }

  setColormap(stops) {
    activeCycleLuts = buildColormapLuts(stops);
    this._pitchPulseSheet = null;
    if (this.pressedPianoMidi !== null || this.extraPressedPianoMidis.size > 0) {
      this.renderPianoAxis();
    }
  }

  setColorScrollPhase(phase) {
    const next = ((phase % 1) + 1) % 1;
    if (next === this.colorScrollPhase) return;
    this.colorScrollPhase = next;
    if (this.pressedPianoMidi !== null || this.extraPressedPianoMidis.size > 0) {
      this.renderPianoAxis();
    }
  }

  /**
   * Render 88-key piano ruler outline (A0 to C8) aligned to log-frequency pitch coordinates
   */
  renderPianoAxis() {
    if (!this.pianoCanvas || !this.pianoCtx) return;
    const width = this.pianoCanvas.clientWidth;
    const height = this.pianoCanvas.clientHeight;
    if (width <= 0 || height <= 0) return;

    const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1;
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (this.pianoCanvas.width !== targetW || this.pianoCanvas.height !== targetH) {
      this.pianoCanvas.width = targetW;
      this.pianoCanvas.height = targetH;
    }

    const ctx = this.pianoCtx;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, targetW, targetH);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const { whiteKeys, blackKeys, bh } = this._computePianoLayout(width, height);
    const sampleDullSharkRgb = (xPos) => {
      const tx = Math.max(0, Math.min(1, xPos / width));
      const [r, g, b] = sampleDullSharkCycleLut(tx * 0.44 - this.colorScrollPhase);
      return [Math.round(r), Math.round(g), Math.round(b)];
    };

    // Subtle top baseline
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.3)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, 0.5);
    ctx.lineTo(width, 0.5);
    ctx.stroke();

    // White key highlights, divider ticks & C octave labels (or controller button guide)
    const guide = this.pianoButtonGuide;
    for (let i = 0; i < whiteKeys.length; i++) {
      const { midi: m, x0, x1, hasBlackOnLeft } = whiteKeys[i];
      const isPressed = m === this.pressedPianoMidi || this.extraPressedPianoMidis.has(m);
      const keyRgb = isPressed ? sampleDullSharkRgb((x0 + x1) * 0.5) : null;
      const guideEntry = guide ? guide.get(m) : null;

      if (isPressed && keyRgb) {
        ctx.fillStyle = `rgba(${keyRgb[0]}, ${keyRgb[1]}, ${keyRgb[2]}, 0.42)`;
        ctx.fillRect(x0, 1, Math.max(1, x1 - x0), height - 1);
      } else if (m === this.hoveredPianoMidi) {
        ctx.fillStyle = 'rgba(148, 163, 184, 0.16)';
        ctx.fillRect(x0, 1, Math.max(1, x1 - x0), height - 1);
      } else if (guideEntry) {
        ctx.fillStyle = 'rgba(226, 232, 240, 0.08)';
        ctx.fillRect(x0, 1, Math.max(1, x1 - x0), height - 1);
      }

      // Draw left divider: full height if no black key sits on it (A0, E|F, B|C), else below the black key
      ctx.strokeStyle = m % 12 === 0 ? 'rgba(148, 163, 184, 0.42)' : 'rgba(148, 163, 184, 0.22)';
      ctx.beginPath();
      ctx.moveTo(x0, hasBlackOnLeft ? bh : 0);
      ctx.lineTo(x0, height);
      ctx.stroke();

      if (i === whiteKeys.length - 1) {
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
        ctx.beginPath();
        ctx.moveTo(width - 0.5, 0);
        ctx.lineTo(width - 0.5, height);
        ctx.stroke();
      }

      if (guide) {
        if (guideEntry) {
          const cx = (x0 + x1) * 0.5;
          const cy = bh + (height - bh) * 0.52;
          const size = Math.max(3.0, Math.min(4.7, (x1 - x0) * 0.24, (height - bh) * 0.30));
          const symColor = isPressed ? 'rgba(255, 255, 255, 0.99)' : (guideEntry.color || 'rgba(226, 232, 240, 0.92)');
          this._drawPianoButtonSymbol(ctx, guideEntry.symbol, cx, cy, size, symColor);
        }
      } else if (m % 12 === 0) {
        const octave = Math.floor(m / 12) - 1;
        ctx.fillStyle = isPressed && keyRgb
          ? `rgba(${Math.round(keyRgb[0] + (255 - keyRgb[0]) * 0.55)}, ${Math.round(keyRgb[1] + (255 - keyRgb[1]) * 0.55)}, ${Math.round(keyRgb[2] + (255 - keyRgb[2]) * 0.55)}, 0.98)`
          : 'rgba(148, 163, 184, 0.85)';
        ctx.font = '500 9px Inter, system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(`C${octave}`, (x0 + x1) / 2, height - 1);
      }
    }

    // Black keys centered at exact semitone log-frequency positions
    for (const { midi: m, bx, w } of blackKeys) {
      const isPressed = m === this.pressedPianoMidi || this.extraPressedPianoMidis.has(m);
      const isHovered = m === this.hoveredPianoMidi;
      const keyRgb = isPressed ? sampleDullSharkRgb(bx + w * 0.5) : null;
      const guideEntry = guide ? guide.get(m) : null;

      // Mask any adjacent white-key highlight underneath the black key
      ctx.fillStyle = '#0f111a';
      ctx.fillRect(bx, 0, w, bh);

      if (isPressed && keyRgb) {
        ctx.fillStyle = `rgba(${keyRgb[0]}, ${keyRgb[1]}, ${keyRgb[2]}, 0.62)`;
        ctx.fillRect(bx, 0, w, bh);
      } else if (isHovered) {
        ctx.fillStyle = 'rgba(148, 163, 184, 0.32)';
        ctx.fillRect(bx, 0, w, bh);
      } else if (guideEntry) {
        ctx.fillStyle = 'rgba(226, 232, 240, 0.14)';
        ctx.fillRect(bx, 0, w, bh);
      }

      ctx.strokeStyle = isPressed && keyRgb
        ? `rgba(${Math.round(keyRgb[0] + (255 - keyRgb[0]) * 0.42)}, ${Math.round(keyRgb[1] + (255 - keyRgb[1]) * 0.42)}, ${Math.round(keyRgb[2] + (255 - keyRgb[2]) * 0.42)}, 0.96)`
        : isHovered
          ? 'rgba(226, 232, 240, 0.7)'
          : guideEntry
            ? 'rgba(226, 232, 240, 0.62)'
            : 'rgba(148, 163, 184, 0.42)';
      ctx.beginPath();
      ctx.moveTo(bx, 0);
      ctx.lineTo(bx, bh);
      ctx.lineTo(bx + w, bh);
      ctx.lineTo(bx + w, 0);
      ctx.stroke();

      if (guideEntry) {
        const cx = bx + w * 0.5;
        const cy = bh * 0.5;
        const size = Math.max(2.5, Math.min(3.8, w * 0.31, bh * 0.27));
        const symColor = isPressed ? 'rgba(255, 255, 255, 0.99)' : (guideEntry.color || 'rgba(226, 232, 240, 0.95)');
        this._drawPianoButtonSymbol(ctx, guideEntry.symbol, cx, cy, size, symColor);
      }
    }

    ctx.restore();
  }

  /**
   * Normalized beat strength in [0, 1] so solid beats pulse strongly and
   * measure-1 downbeats hit full peak brightness.
   */
  _getBeatStrength(beat) {
    if (!beat) return 0;
    let norm;
    if (typeof beat.beatLogit === 'number') {
      // Beat This! Live Zero SCLM threshold is 1.0; solid beats reach ~2.5-5+
      norm = Math.max(0, Math.min(1, (beat.beatLogit - 0.5) / 3.0));
    } else {
      norm = Math.max(0, Math.min(1, ((beat.confidence || 0) - 0.12) / 0.72));
    }
    if (beat.isDownbeat) {
      norm = Math.min(1, norm * 0.65 + 0.4);
    }
    return norm;
  }

  /**
   * Update continuous song-intensity envelope from live FFT spectrum energy
   * (with optional external audio energy) so colors breathe constantly with the music.
   */
  _updateSongIntensity(now, dt, intensityEnergy = 0) {
    let rawLevel = 0;
    if (this.analyserNode && this.dataArray && this.dataArray.length > 0) {
      const barWidthHz = this.sampleRate / this.analyserNode.fftSize;
      const minIdx = Math.min(this.analyserNode.frequencyBinCount, Math.round(FREQ_MIN / barWidthHz));
      const maxIdx = Math.min(this.analyserNode.frequencyBinCount, Math.round(FREQ_MAX / barWidthHz));
      let sumSq = 0;
      let count = 0;
      for (let i = minIdx; i < maxIdx; i++) {
        const v = this.dataArray[i] / 255;
        sumSq += v * v;
        count++;
      }
      if (count > 0) {
        const rms = Math.sqrt(sumSq / count);
        rawLevel = Math.pow(Math.min(1, rms * 1.45), 0.8);
      }
    }
    if (intensityEnergy > 0) {
      const extLevel = Math.min(1, intensityEnergy / 18);
      rawLevel = Math.max(rawLevel, extLevel);
    }

    const safeDt = Math.max(0.001, Math.min(0.1, dt));
    const fastTau = rawLevel > this._intensityFast ? 0.028 : 0.135;
    const fastAlpha = 1 - Math.exp(-safeDt / fastTau);
    this._intensityFast += (rawLevel - this._intensityFast) * fastAlpha;

    const slowTau = rawLevel > this._intensitySlow ? 1.8 : 2.6;
    const slowAlpha = 1 - Math.exp(-safeDt / slowTau);
    this._intensitySlow += (rawLevel - this._intensitySlow) * slowAlpha;

    // Blend absolute loudness (quiet verse vs loud chorus) with dynamic surges (swells/hits)
    const levelTerm = Math.min(1, this._intensityFast * 1.35);
    const surgeTerm = this._intensitySlow > 0.025
      ? Math.max(0, Math.min(1, (this._intensityFast / this._intensitySlow - 0.85) / 0.9))
      : 0;
    this.songIntensity = Math.max(0, Math.min(1, 0.62 * levelTerm + 0.38 * surgeTerm));
    this._intensityHistory.push({ time: now, intensity: this.songIntensity });
    const cutoff = now - 2.0;
    while (this._intensityHistory.length > 2 && this._intensityHistory[1].time < cutoff) {
      this._intensityHistory.shift();
    }
  }

  /**
   * Look up historical song intensity at timestamp `t` (linearly interpolated)
   * so loudness swells propagate upward at the same acoustic speed as beat flashes.
   */
  _getSongIntensityAt(t) {
    const hist = this._intensityHistory;
    const len = hist.length;
    if (len === 0) return this.songIntensity;
    if (t >= hist[len - 1].time) return hist[len - 1].intensity;
    if (t <= hist[0].time) return hist[0].intensity;
    let lo = 0;
    let hi = len - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (hist[mid].time <= t) lo = mid;
      else hi = mid;
    }
    const a = hist[lo];
    const b = hist[hi];
    const span = b.time - a.time;
    const frac = span > 1e-6 ? (t - a.time) / span : 0;
    return a.intensity + (b.intensity - a.intensity) * frac;
  }

  /**
   * Compute live beat impact + tempo-synced anticipation swell + song intensity
   * at an effective evaluation time `evalTime` (delayed by distance from the bottom
   * sound source to emulate the speed of sound across a large audience).
   */
  _getLiveMusicalDrive(evalTime, out = null) {
    let impact = 0;
    let anticipation = 0;

    if (this.showBeats && this.beats.length > 0) {
      let lastBeat = null;
      for (let i = this.beats.length - 1; i >= 0; i--) {
        const beat = this.beats[i];
        const age = evalTime - beat.time;
        if (!lastBeat && age >= 0) {
          lastBeat = beat;
        }
        if (age > 1.15) {
          if (lastBeat) break;
          continue;
        }
        if (age < -0.025) continue;
        let env = 0;
        if (age < 0) {
          env = 1 + age / 0.025;
        } else {
          env = Math.exp(-age / 0.36) * (1 - age / 1.15);
        }
        if (env > 0) {
          const val = env * this._getBeatStrength(beat);
          if (val > impact) impact = val;
        }
      }

      // Tempo-synced anticipation: smoothly build glow during the back half of each beat interval
      if (lastBeat && this.currentBpm >= 45 && this.currentBpm <= 220) {
        const period = 60 / this.currentBpm;
        const phase = (evalTime - lastBeat.time) / period;
        if (phase > 0.58 && phase <= 1.38) {
          let swell;
          if (phase <= 1.0) {
            const u = (phase - 0.58) / 0.42;
            swell = Math.pow(u, 2.25);
          } else {
            // Gracefully release if the beat skips or drops out
            swell = Math.exp(-(phase - 1.0) * 6.0);
          }
          const beatWeight = 0.45 + 0.55 * this._getBeatStrength(lastBeat);
          anticipation = Math.max(0, Math.min(1, swell * beatWeight));
        }
      }
    }

    const intensity = this._getSongIntensityAt(evalTime);
    // Continuous base drive from song intensity + anticipation swell (reaches ~0.58 just before beat)
    const continuousDrive = Math.min(0.62, intensity * 0.30 + anticipation * (0.24 + 0.14 * intensity));
    // Overall normalized pulse for secondary UI accents (baseline onset flashes, alpha lift)
    const totalDrive = Math.max(0, Math.min(1, continuousDrive + impact * (1 - continuousDrive * 0.52)));

    if (out) {
      out.impact = impact;
      out.anticipation = anticipation;
      out.intensity = intensity;
      out.continuousDrive = continuousDrive;
      out.totalDrive = totalDrive;
      return out;
    }
    return { impact, anticipation, intensity, continuousDrive, totalDrive };
  }

  _sampleDriveProfileAtY(y) {
    const profile = this._driveProfile;
    const safeH = profile.height;
    const steps = profile.steps;
    const rows = profile.rows;
    const clamped = Math.max(0, Math.min(safeH, y));
    const f = (clamped / safeH) * steps;
    const i0 = Math.floor(f);
    const i1 = Math.min(steps, i0 + 1);
    const t = f - i0;
    const a = rows[i0];
    if (t <= 1e-4 || i0 === i1) return a;
    const b = rows[i1];
    const s = this._driveSampleScratch;
    s.impact = a.impact + (b.impact - a.impact) * t;
    s.anticipation = a.anticipation + (b.anticipation - a.anticipation) * t;
    s.intensity = a.intensity + (b.intensity - a.intensity) * t;
    s.continuousDrive = a.continuousDrive + (b.continuousDrive - a.continuousDrive) * t;
    s.totalDrive = a.totalDrive + (b.totalDrive - a.totalDrive) * t;
    return s;
  }

  /**
   * Precompute a vertical lookup table of musical drive across y = [0..height],
   * delaying each row by `(height - y) / soundWaveSpeedPxPerSec` so flashes roll
   * upward from the bottom sound source like sound waves crossing a stadium crowd.
   */
  _buildAcousticDriveProfile(now, height) {
    const safeH = Math.max(1, height);
    const steps = Math.max(16, Math.min(80, Math.ceil(safeH / 8)));
    const speed = Math.max(120, this.soundWaveSpeedPxPerSec || 1050);
    const rows = this._driveRows;
    for (let i = 0; i <= steps; i++) {
      const y = (i / steps) * safeH;
      const delaySec = Math.max(0, safeH - y) / speed;
      this._getLiveMusicalDrive(now - delaySec, rows[i]);
    }
    const profile = this._driveProfile;
    profile.steps = steps;
    profile.height = safeH;
    profile.bottom = rows[steps];
    return profile;
  }

  /**
   * Physically-inspired HDR exposure + sensor-saturation tone mapper.
   * Scales a linear-light base chromaticity by an exponential exposure multiplier, adds subtle
   * high-exposure sensor channel crosstalk/bleed, applies photographic shoulder compression
   * (1 - exp(-L)), and encodes to sRGB gamma. Strong light naturally clips primary channels first
   * and blows out into a searing white-hot core at peak exposure.
   */
  _hdrSensorRgb(exposure, baseRgb, out = this._hdrRgbScratch) {
    const satFactor = exposure / (exposure + 6.5);
    const bleed = 0.014 * exposure * satFactor * satFactor;
    const invGamma = 1 / 2.2;
    for (let c = 0; c < 3; c++) {
      const lin = exposure * baseRgb[c] + bleed;
      const compressed = 1 - Math.exp(-Math.max(0, lin));
      out[c] = Math.round(Math.pow(Math.max(0, Math.min(1, compressed)), invGamma) * 255);
    }
    return out;
  }

  /**
   * Bright vivid green HDR colormap for discrete Notes.
   * Stays bright emerald-green off-beat, breathes with song intensity & beat anticipation,
   * and drives into HDR white-hot sensor saturation (with green chromatic bloom) on beat hits.
   */
  _noteRgba(driveState, confidence = 0.75) {
    const detStrength = Math.max(0, Math.min(1, (confidence - 0.30) / 0.65));
    const impactHeat = driveState.impact * (0.25 + 0.75 * Math.pow(detStrength, 1.2));
    const drive = Math.max(0, Math.min(1, driveState.continuousDrive * (0.55 + 0.45 * detStrength) + impactHeat * 0.78));
    const exposure = Math.pow(2, 0.9 + drive * 4.5);
    const rgb = this._hdrSensorRgb(exposure, NOTE_GREEN_BASE, this._hdrRgbScratch);
    const baseAlpha = Math.min(0.92, 0.58 + 0.34 * confidence);
    const alpha = Math.min(1.0, baseAlpha + drive * (1.0 - baseAlpha));
    return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha.toFixed(3)})`;
  }

  _getBinNextXLut(width, fftSize, frequencyBinCount) {
    const key = `${width}|${fftSize}|${frequencyBinCount}|${this.sampleRate}`;
    if (this._binNextXKey === key && this._binNextXCache) {
      return this._binNextXCache;
    }
    const barWidthHz = this.sampleRate / fftSize;
    const minIndex = Math.min(frequencyBinCount, Math.round(FREQ_MIN / barWidthHz));
    const maxIndex = Math.min(frequencyBinCount, Math.round(FREQ_MAX / barWidthHz));
    const lut = new Int32Array(Math.max(0, maxIndex - minIndex));
    const scale = width / LOG_DENOM;
    for (let i = minIndex; i < maxIndex; i++) {
      lut[i - minIndex] = Math.round(Math.log10(((i + 1) * barWidthHz) / FREQ_MIN) * scale);
    }
    this._binNextXKey = key;
    this._binNextXCache = lut;
    this._binMinIndex = minIndex;
    this._binMaxIndex = maxIndex;
    return lut;
  }

  /**
   * Lazily build a compact 128 x (HUE_BINS * DRIVE_BINS) HDR Gaussian sprite sheet for
   * Continuous Fundamental Frequency, matching the cycling DullShark colormap at every pitch
   * while blowing out white-hot at the exact center on peak song swells and beat impacts.
   */
  _ensurePitchPulseSheet() {
    const HUE_BINS = 64;
    const DRIVE_BINS = 16;
    if (this._pitchPulseSheet) return this._pitchPulseSheet;

    const w = 128;
    const h = HUE_BINS * DRIVE_BINS;
    const edge = Math.exp(-4.5);
    const invSpan = 1 / (1 - edge);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const sCtx = canvas.getContext('2d');
    if (sCtx) {
      const img = sCtx.createImageData(w, h);
      const data = img.data;
      const gProfile = new Float32Array(w);
      const gPow = new Float32Array(w);
      for (let i = 0; i < w; i++) {
        const u = ((i + 0.5) / w) * 2 - 1;
        const z = u * 3.0;
        const raw = Math.exp(-0.5 * z * z);
        const g = Math.max(0, (raw - edge) * invSpan);
        gProfile[i] = g;
        gPow[i] = Math.pow(g, 1.15);
      }

      const rgbScratch = [0, 0, 0];
      for (let hIdx = 0; hIdx < HUE_BINS; hIdx++) {
        const baseRgb = sampleDullSharkLinearLut(hIdx / HUE_BINS);
        for (let lvl = 0; lvl < DRIVE_BINS; lvl++) {
          const p = lvl / (DRIVE_BINS - 1);
          const peakExposure = Math.pow(2, 0.9 + p * 4.6);
          const alphaGamma = 0.92 - 0.26 * p;
          const rowOffset = (hIdx * DRIVE_BINS + lvl) * w * 4;
          for (let i = 0; i < w; i++) {
            const g = gProfile[i];
            const localExposure = Math.max(1.7, peakExposure * gPow[i]);
            this._hdrSensorRgb(localExposure, baseRgb, rgbScratch);
            const o = rowOffset + i * 4;
            data[o] = rgbScratch[0];
            data[o + 1] = rgbScratch[1];
            data[o + 2] = rgbScratch[2];
            data[o + 3] = Math.round(Math.pow(g, alphaGamma) * 255);
          }
        }
      }
      sCtx.putImageData(img, 0, 0);
    }

    this._pitchPulseSheet = { canvas, w, hueBins: HUE_BINS, driveBins: DRIVE_BINS };
    return this._pitchPulseSheet;
  }

  _drawPitchPulse(ctx, xCenter, y, drawW, drawH, canvasWidth, drive) {
    const sheet = this._ensurePitchPulseSheet();
    const tx = Math.max(0, Math.min(1, xCenter / Math.max(1, canvasWidth)));
    const phase = ((tx * 0.44 - this.colorScrollPhase) % 1 + 1) % 1;
    const hIdx = Math.floor(phase * sheet.hueBins) % sheet.hueBins;
    const safeDrive = Number.isFinite(drive) ? drive : 0;
    const dIdx = Math.max(0, Math.min(sheet.driveBins - 1, Math.round(safeDrive * (sheet.driveBins - 1))));
    const row = hIdx * sheet.driveBins + dIdx;
    ctx.drawImage(sheet.canvas, 0, row, sheet.w, 1, xCenter - drawW * 0.5, y, drawW, drawH);
  }

  /**
   * Trace a smooth quadratic-midpoint spline through pitch contour samples so
   * vibrato, pitch bends, and slides read cleanly without frame-step staircase jitter.
   */
  _traceSmoothContour(ctx, samples) {
    if (!samples || samples.length < 2) return;
    ctx.beginPath();
    ctx.moveTo(samples[0].x, samples[0].y);
    if (samples.length === 2) {
      ctx.lineTo(samples[1].x, samples[1].y);
      return;
    }
    for (let i = 1; i < samples.length - 1; i++) {
      const midX = 0.5 * (samples[i].x + samples[i + 1].x);
      const midY = 0.5 * (samples[i].y + samples[i + 1].y);
      ctx.quadraticCurveTo(samples[i].x, samples[i].y, midX, midY);
    }
    const last = samples[samples.length - 1];
    ctx.lineTo(last.x, last.y);
  }

  _finalizeActiveMap(map, fallbackTime = null) {
    for (const note of map.values()) {
      if (note && note.endTime === null) {
        note.endTime = note.lastSeenTime ?? fallbackTime ?? this._lastRenderTime ?? note.startTime;
      }
    }
    map.clear();
  }

  _finalizeOpenNotesOfTypes(types) {
    const typeSet = new Set(types);
    for (const note of this.notes) {
      if (note && note.endTime === null && typeSet.has(note.type)) {
        note.endTime = note.lastSeenTime ?? this._lastRenderTime ?? note.startTime;
      }
    }
  }

  setNoteMode(enabled, mode) {
    const modeChanged = Boolean(mode) && mode !== this.noteMode;
    this.showNotes = Boolean(enabled);
    if (mode) this.noteMode = mode;
    if (!this.showNotes || modeChanged) {
      this._finalizeActiveMap(this.activeBasicNotes);
      this._finalizeActiveMap(this.activeSalienceNotes);
      this._finalizeActiveMap(this.activeJitMpeNotes);
      this._finalizeOpenNotesOfTypes(['jit-mpe', 'basic-pitch', 'harmonic-salience']);
      if (modeChanged) {
        this.notes = this.notes.filter(
          (n) => n.type !== 'jit-mpe' && n.type !== 'basic-pitch' && n.type !== 'harmonic-salience'
        );
      }
    }
  }

  setF0Mode(enabled, mode) {
    const modeChanged = Boolean(mode) && mode !== this.f0Mode;
    this.showF0 = Boolean(enabled);
    if (mode) this.f0Mode = mode;
    if (!this.showF0 || modeChanged) {
      this._finalizeActiveMap(this.currentF0Notes);
      this._finalizeOpenNotesOfTypes(['swift-f0', 'fcpe', 'rmvpe']);
      if (modeChanged) {
        this.notes = this.notes.filter(
          (n) => n.type !== 'swift-f0' && n.type !== 'fcpe' && n.type !== 'rmvpe'
        );
      }
    }
  }

  /**
   * Handle SwiftF0 frame event
   */
  handleSwiftF0Frame(frame) {
    if (!this.showF0 || this.f0Mode !== 'swift-f0') return;
    this._handleMonoFrame(frame, 'swift-f0', 'swift-f0');
  }

  /**
   * Handle FCPE frame event
   */
  handleFcpeFrame(frame) {
    if (!this.showF0 || this.f0Mode !== 'fcpe') return;
    this._handleMonoFrame(frame, 'fcpe', 'fcpe');
  }

  /**
   * Handle RMVPE frame event
   */
  handleRmvpeFrame(frame) {
    if (!this.showF0 || this.f0Mode !== 'rmvpe') return;
    this._handleMonoFrame(frame, 'rmvpe', 'rmvpe');
  }

  _handleMonoFrame(frame, type, key) {
    const now = frame.time;
    const current = this.currentF0Notes.get(key) || null;

    if (frame.isSilent || frame.pitchHz <= 0) {
      if (current) {
        current.endTime = now;
        this.currentF0Notes.delete(key);
      }
      return;
    }

    if (current) {
      const semitoneDiff = Math.abs(frame.midi - current.midi);
      if (semitoneDiff < 0.75 && !frame.isOnset) {
        current.addPoint(now, frame.pitchHz, frame.midi, frame.confidence);
        return;
      }

      current.endTime = now;
      this.currentF0Notes.delete(key);
    }

    const note = new NoteVisual({
      type,
      pitchHz: frame.pitchHz,
      midi: frame.midi,
      startTime: now,
      confidence: frame.confidence,
      isOnset: frame.isOnset
    });
    note.band = key;
    this.notes.push(note);
    this.currentF0Notes.set(key, note);

    if (frame.isOnset) {
      this.triggerOnset(type, frame.pitchHz, frame.midi, now);
    }
  }

  /**
   * Handle BasicPitch frame event
   */
  handleBasicPitchFrame(frame) {
    if (!this.showNotes || this.noteMode !== 'basic-pitch') return;
    this._handlePolyFrame(frame, 'basic-pitch', this.activeBasicNotes);
  }

  /**
   * Handle Harmonic Salience frame event
   */
  handleHarmonicSalienceFrame(frame) {
    if (!this.showNotes || this.noteMode !== 'harmonic-salience') return;
    this._handlePolyFrame(frame, 'harmonic-salience', this.activeSalienceNotes);
  }

  /**
   * Handle JIT-MPE polyphonic multi-pitch frame event
   */
  handleJitMpeFrame(frame) {
    if (!this.showNotes || this.noteMode !== 'jit-mpe') return;
    this._handlePolyFrame(frame, 'jit-mpe', this.activeJitMpeNotes);
  }

  _handlePolyFrame(frame, type, activeMap) {
    const now = frame.time;
    const reportedMidis = new Set();

    for (const noteInfo of frame.notes) {
      reportedMidis.add(noteInfo.midi);
      const existing = activeMap.get(noteInfo.midi);

      if (existing) {
        if (noteInfo.isOnset) {
          existing.endTime = now;
          const fresh = new NoteVisual({
            type,
            pitchHz: noteInfo.pitchHz,
            midi: noteInfo.midi,
            startTime: now,
            confidence: noteInfo.confidence,
            isOnset: true
          });
          this.notes.push(fresh);
          activeMap.set(noteInfo.midi, fresh);
          this.triggerOnset(type, noteInfo.pitchHz, noteInfo.midi, now);
        } else {
          existing.confidence = noteInfo.confidence;
          if (typeof existing.addPoint === 'function') {
            existing.addPoint(now, noteInfo.pitchHz, noteInfo.midi, noteInfo.confidence);
          }
        }
      } else {
        const note = new NoteVisual({
          type,
          pitchHz: noteInfo.pitchHz,
          midi: noteInfo.midi,
          startTime: now,
          confidence: noteInfo.confidence,
          isOnset: noteInfo.isOnset
        });
        this.notes.push(note);
        activeMap.set(noteInfo.midi, note);

        if (noteInfo.isOnset) {
          this.triggerOnset(type, noteInfo.pitchHz, noteInfo.midi, now);
        }
      }
    }

    for (const [midi, note] of activeMap.entries()) {
      if (!reportedMidis.has(midi)) {
        note.endTime = now;
        activeMap.delete(midi);
      }
    }
  }

  /**
   * Register a transient onset burst flash
   */
  triggerOnset(type, pitchHz, midi, time) {
    this.onsets.push({
      type,
      pitchHz,
      midi,
      time,
      duration: 0.22 // seconds
    });
  }

  /**
   * Handle drum onset event from beat-worker
   */
  handleDrumOnset(event) {
    if (!this.showBeats || this.beatMode !== 'superflux' || !event) return;
    this.drumHits.push(event);
  }

  /**
   * Handle beat grid tick from beat-worker
   */
  handleBeatTick(event) {
    if (!event) return;
    if (event.bpm > 0) {
      this.currentBpm = event.bpm;
      this.bpmConfidence = event.confidence || 0;
    }
    if (!this.showBeats) return;
    this.beats.push(event);
  }

  /**
   * Handle beat detector status updates
   */
  handleBeatStatus({ mode, status }) {
    if (mode) {
      if (mode !== 'superflux') {
        this.drumHits = [];
      }
      this.beatMode = mode;
    }
    if (status) this.beatStatus = status;
  }

  /**
   * Reset all note history
   */
  clear() {
    this.notes = [];
    this.currentF0Notes.clear();
    this.activeBasicNotes.clear();
    this.activeSalienceNotes.clear();
    this.activeJitMpeNotes.clear();
    this.onsets = [];
    this.drumHits = [];
    this.beats = [];
    this.currentBpm = 0;
    this.bpmConfidence = 0;
    this.beatStatus = 'ready';
    this.lastSpectroTime = null;
    this.spectroScrollAccum = 0;
    this.spectroWriteRow = 0;
    this._lastRenderTime = 0;
    this._intensityFast = 0;
    this._intensitySlow = 0;
    this._lastIntensityTime = null;
    this.songIntensity = 0;
    this._intensityHistory = [];
    if (this.spectroCtx && this.spectroCanvas.width > 0 && this.spectroCanvas.height > 0) {
      this.spectroCtx.fillStyle = 'rgb(15, 18, 30)';
      this.spectroCtx.fillRect(0, 0, this.spectroCanvas.width, this.spectroCanvas.height);
    }
    if (this.overlayCtx && this.overlayCanvas.width > 0 && this.overlayCanvas.height > 0) {
      this.overlayCtx.clearRect(0, 0, this.overlayCanvas.width, this.overlayCanvas.height);
    }
    if (this.bloomCtx && this.bloomCanvas.width > 0 && this.bloomCanvas.height > 0) {
      this.bloomCtx.clearRect(0, 0, this.bloomCanvas.width, this.bloomCanvas.height);
    }
    if (this.bloomScratchCtx && this.bloomScratchCanvas.width > 0 && this.bloomScratchCanvas.height > 0) {
      this.bloomScratchCtx.clearRect(0, 0, this.bloomScratchCanvas.width, this.bloomScratchCanvas.height);
    }
    if (this.bloomWideCtx && this.bloomWideCanvas.width > 0 && this.bloomWideCanvas.height > 0) {
      this.bloomWideCtx.clearRect(0, 0, this.bloomWideCanvas.width, this.bloomWideCanvas.height);
    }
  }

  /**
   * Blit the most recent `visH` rows from the circular `spectroCanvas` ring buffer
   * onto `targetCtx` at `(0, 0, dstW, dstH)` in at most two `drawImage` slices.
   */
  _blitSpectroVisible(targetCtx, srcW, visH, dstW, dstH) {
    const spectroH = this.spectroCanvas.height;
    if (srcW <= 0 || visH <= 0 || spectroH < visH) return;
    const startRow = (this.spectroWriteRow - visH + spectroH) % spectroH;
    const firstH = Math.min(visH, spectroH - startRow);
    const secondH = visH - firstH;
    const scaleY = dstH / visH;
    const firstDstH = secondH > 0 ? firstH * scaleY : dstH;
    targetCtx.drawImage(this.spectroCanvas, 0, startRow, srcW, firstH, 0, 0, dstW, firstDstH);
    if (secondH > 0) {
      targetCtx.drawImage(this.spectroCanvas, 0, 0, srcW, secondH, 0, firstDstH, dstW, dstH - firstDstH);
    }
  }

  /**
   * Calculate Y pixel position for a timestamp
   * @param {number} t - Note timestamp
   * @param {number} now - Current audio timestamp
   * @param {number} height - Canvas pixel height
   */
  timeToY(t, now, height) {
    // t == now -> y = height (bottom eruption line)
    // t == now - timeWindow -> y = 0 (top past horizon)
    const elapsed = now - t;
    return height * (1 - elapsed / this.timeWindow);
  }

  /**
   * Main Render Pass
   * @param {number} currentAudioTime - AudioContext.currentTime in seconds
   * @param {number} intensityEnergy - Current audio intensity energy for FFT halo
   */
  render(currentAudioTime, intensityEnergy = 1.0) {
    const width = this._cachedWidth > 0 ? this._cachedWidth : this.canvas.clientWidth;
    const height = this._cachedHeight > 0 ? this._cachedHeight : this.canvas.clientHeight;
    if (width <= 0 || height <= 0) return;

    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
      this.renderPianoAxis();
    }

    // Scale visible history duration proportionally to vertical height (constant px/sec scroll speed)
    if (height > 0) {
      this.timeWindow = height / this.pixelsPerSecond;
    }
    const targetSpectroH = Math.max(height, this.spectroHistoryHeight);
    const retentionWindow = targetSpectroH / this.pixelsPerSecond;

    const now = currentAudioTime;
    this._lastRenderTime = now;
    const ctx = this.ctx;
    if (!ctx) return;

    // 1. Background clear (always needed when spectrum waterfall is hidden or not yet ready)
    const hasSpectroData = Boolean(this.analyserNode && this.dataArray && this.spectroCtx);
    if (!hasSpectroData || !this.showFft) {
      ctx.fillStyle = 'rgb(15, 18, 30)';
      ctx.fillRect(0, 0, width, height);
    }

    // 1b. Scrolling Grayscale Spectrogram (circular ring buffer — zero self-blit copy)
    let binNextXLut = null;
    if (this.analyserNode && this.dataArray) {
      this.analyserNode.getByteFrequencyData(this.dataArray);
      binNextXLut = this._getBinNextXLut(width, this.analyserNode.fftSize, this.analyserNode.frequencyBinCount);

      if (this.spectroCtx) {
        if (this.spectroCanvas.width !== width || this.spectroCanvas.height < targetSpectroH) {
          const oldW = this.spectroCanvas.width;
          const oldH = this.spectroCanvas.height;
          let prevCopy = null;
          if (oldW > 0 && oldH > 0) {
            prevCopy = document.createElement('canvas');
            prevCopy.width = oldW;
            prevCopy.height = oldH;
            const pCtx = prevCopy.getContext('2d');
            if (pCtx) {
              // Unwrap existing circular history into chronological top->bottom order
              this._blitSpectroVisible(pCtx, oldW, oldH, oldW, oldH);
            }
          }
          this.spectroCanvas.width = width;
          this.spectroCanvas.height = targetSpectroH;
          this.spectroCtx.fillStyle = 'rgb(15, 18, 30)';
          this.spectroCtx.fillRect(0, 0, width, targetSpectroH);
          this.spectroWriteRow = 0;
          if (prevCopy) {
            // Anchor existing history to the bottom (rows [targetSpectroH - oldH .. targetSpectroH - 1])
            // so spectroWriteRow = 0 points cleanly to the oldest row and newest row is targetSpectroH - 1
            this.spectroCtx.drawImage(prevCopy, 0, 0, oldW, oldH, 0, targetSpectroH - oldH, width, oldH);
          } else {
            this.lastSpectroTime = now;
            this.spectroScrollAccum = 0;
          }
        }

        const spectroH = this.spectroCanvas.height;
        if (this.lastSpectroTime === null) {
          this.lastSpectroTime = now;
        }
        const elapsed = Math.max(0, Math.min(0.2, now - this.lastSpectroTime));
        this.lastSpectroTime = now;
        this.spectroScrollAccum += elapsed * this.pixelsPerSecond;

        const shift = Math.floor(this.spectroScrollAccum);
        if (shift >= 1) {
          this.spectroScrollAccum -= shift;
          const sCtx = this.spectroCtx;
          const rowsToWrite = Math.min(shift, spectroH);
          const firstRowH = Math.min(rowsToWrite, spectroH - this.spectroWriteRow);
          const secondRowH = rowsToWrite - firstRowH;

          // Clear newly written ring-buffer strip(s) purely on GPU (no putImageData CPU-GPU sync!)
          sCtx.fillStyle = 'rgb(15, 18, 30)';
          sCtx.fillRect(0, this.spectroWriteRow, width, firstRowH);
          if (secondRowH > 0) {
            sCtx.fillRect(0, 0, width, secondRowH);
          }

          const sBucketX = this._spectroBucketX;
          const sBucketCounts = this._spectroBucketCounts;
          sBucketCounts.fill(0);

          const minIndex = this._binMinIndex;
          const maxIndex = this._binMaxIndex;
          let x = 0;
          let peakByte = 0;
          for (let i = minIndex; i < maxIndex; ++i) {
            const b = this.dataArray[i];
            if (b > peakByte) peakByte = b;
            const nextX = binNextXLut[i - minIndex];
            if (nextX > x || i === maxIndex - 1) {
              if (peakByte > 2) {
                const bIdx = (peakByte * SPECTRO_BUCKETS) >> 8;
                const xStart = x < 0 ? 0 : x;
                const xW = Math.max(1, Math.min(width, nextX) - xStart);
                let arr = sBucketX[bIdx];
                const off = sBucketCounts[bIdx];
                if (off + 2 > arr.length) {
                  const grown = new Int32Array(arr.length * 2);
                  grown.set(arr);
                  sBucketX[bIdx] = grown;
                  arr = grown;
                }
                arr[off] = xStart;
                arr[off + 1] = xW;
                sBucketCounts[bIdx] = off + 2;
              }
              x = nextX;
              peakByte = 0;
            }
          }

          for (let b = 0; b < SPECTRO_BUCKETS; b++) {
            const len = sBucketCounts[b];
            if (len === 0) continue;
            const arr = sBucketX[b];
            sCtx.fillStyle = SPECTRO_BUCKET_RGB[b];
            sCtx.beginPath();
            for (let k = 0; k < len; k += 2) {
              sCtx.rect(arr[k], this.spectroWriteRow, arr[k + 1], firstRowH);
              if (secondRowH > 0) {
                sCtx.rect(arr[k], 0, arr[k + 1], secondRowH);
              }
            }
            sCtx.fill();
          }

          this.spectroWriteRow = (this.spectroWriteRow + shift) % spectroH;
        }

        // Blit only the visible bottom `height` rows when Spectrum display is enabled
        if (this.showFft && this.spectroCanvas.width >= width && this.spectroCanvas.height >= height) {
          this._blitSpectroVisible(ctx, width, height, width, height);
        }
      }
    }

    // Finalize stale continuous F0 notes if detector frames stop arriving or lag
    const staleThresholdSec = this.f0StaleThresholdSec || 0.35;
    for (const [key, f0Note] of this.currentF0Notes.entries()) {
      const lastSeen = f0Note.lastSeenTime ?? f0Note.startTime;
      if (now - lastSeen > staleThresholdSec) {
        f0Note.endTime = lastSeen;
        this.currentF0Notes.delete(key);
      }
    }

    // Finalize stale polyphonic notes if a detector stops emitting frames
    const polyStaleSec = 0.65;
    for (const activeMap of [this.activeBasicNotes, this.activeSalienceNotes, this.activeJitMpeNotes]) {
      for (const [midi, polyNote] of activeMap.entries()) {
        const lastSeen = polyNote.lastSeenTime ?? polyNote.startTime;
        if (now - lastSeen > polyStaleSec) {
          polyNote.endTime = lastSeen;
          activeMap.delete(midi);
        }
      }
    }

    // Prune notes, beats & drum hits in place (zero per-frame array allocations)
    {
      let wIdx = 0;
      const notes = this.notes;
      for (let i = 0; i < notes.length; i++) {
        const note = notes[i];
        if ((now - (note.endTime ?? now)) <= retentionWindow) {
          notes[wIdx++] = note;
        }
      }
      notes.length = wIdx;

      wIdx = 0;
      const beats = this.beats;
      for (let i = 0; i < beats.length; i++) {
        if ((now - beats[i].time) <= retentionWindow) {
          beats[wIdx++] = beats[i];
        }
      }
      beats.length = wIdx;

      wIdx = 0;
      const hits = this.drumHits;
      for (let i = 0; i < hits.length; i++) {
        if ((now - hits[i].time) <= retentionWindow) {
          hits[wIdx++] = hits[i];
        }
      }
      hits.length = wIdx;
    }

    // Update continuous song-intensity envelope (driven by live FFT + optional audio energy)
    const intensityDt = this._lastIntensityTime === null ? 0.016 : Math.max(0.001, Math.min(0.1, now - this._lastIntensityTime));
    this._lastIntensityTime = now;
    this._updateSongIntensity(now, intensityDt, intensityEnergy);

    // 2. LAYER 1: Multiplicative HDR Highlighting over the Spectrogram
    //    Compose Notes (bright green) and Fundamental Frequency (bright magenta) onto an
    //    offscreen light-map so overlapping layers add cleanly instead of darkening each other,
    //    then composite over the grayscale spectrogram with 'overlay' (2 * spectro * color
    //    across the spectrogram's 0.06..0.55 range). Beat/intensity flashes propagate upward
    //    from the bottom eruption line at `soundWaveSpeedPxPerSec` like sound crossing an arena.
    const driveProfile = this._buildAcousticDriveProfile(now, height);
    const driveState = driveProfile.bottom;
    const f0Contours = [];

    if ((this.showNotes || this.showF0) && this.overlayCtx) {
      if (this.overlayCanvas.width !== width || this.overlayCanvas.height !== height) {
        this.overlayCanvas.width = width;
        this.overlayCanvas.height = height;
      }
      const oCtx = this.overlayCtx;
      let hasOverlayContent = false;
      let overlayCleared = false;
      const ensureOverlayReady = (compOp) => {
        if (!overlayCleared) {
          oCtx.clearRect(0, 0, width, height);
          oCtx.save();
          overlayCleared = true;
        }
        oCtx.globalCompositeOperation = compOp;
      };

      if (this.showNotes) {
        const activeNoteType = this.noteMode;
        const gradBuckets = this._noteGradBuckets;
        gradBuckets.fill(null);

        for (const note of this.notes) {
          if (note.type !== activeNoteType) continue;
          if (now - (note.endTime ?? now) > this.timeWindow) continue;

          const bounds = midiToXBounds(note.midi, width);
          const rawYTop = this.timeToY(note.startTime, now, height);
          const rawYBottom = this.timeToY(note.endTime ?? now, now, height);
          const yTop = Math.max(0, rawYTop);
          const yBottom = Math.min(height, Math.max(rawYBottom, rawYTop + 2));
          const noteHeight = yBottom - yTop;
          if (noteHeight <= 0.25) continue;

          ensureOverlayReady('screen');
          hasOverlayContent = true;

          // Reuse one full-height acoustic-wave gradient per confidence bucket (0..11) per frame
          const confBucket = Math.max(0, Math.min(11, Math.round((note.confidence ?? 0.75) * 11)));
          let grad = gradBuckets[confBucket];
          if (!grad) {
            const bucketConf = confBucket / 11;
            grad = oCtx.createLinearGradient(0, 0, 0, height);
            const steps = Math.min(24, driveProfile.steps);
            for (let s = 0; s <= steps; s++) {
              const frac = s / steps;
              grad.addColorStop(frac, this._noteRgba(driveProfile.sampleAtY(frac * height), bucketConf));
            }
            gradBuckets[confBucket] = grad;
          }
          oCtx.fillStyle = grad;
          oCtx.fillRect(bounds.x, yTop, bounds.width, noteHeight);
        }
      }

      if (this.showF0) {
        const expectedF0Type = this.f0Mode;
        const semitoneW = Math.max(6, SEMITONE_SPAN_NORM * width);
        const halfSpreadConst = Math.max(8, semitoneW * 0.95);
        const visMinTime = now - this.timeWindow - 0.05;
        const invLogDenom = 1 / LOG_DENOM;

        for (const note of this.notes) {
          if (note.type !== expectedF0Type) continue;

          const points = note.points;
          if (!points || points.length === 0) continue;

          const pruneCutoff = now - retentionWindow;
          let pruneCount = 0;
          while (points.length - pruneCount > 2 && points[pruneCount + 1].time < pruneCutoff) {
            pruneCount++;
          }
          if (pruneCount > 0) points.splice(0, pruneCount);
          if (now - (note.endTime ?? now) > this.timeWindow) continue;

          // Binary-search / advance to the first point near the top of the visible canvas
          // so off-screen retained points (y < 0) aren't projected or drawn every frame.
          let startIdx = 0;
          if (points.length > 2 && points[1].time < visMinTime) {
            let lo = 0;
            let hi = points.length - 1;
            while (lo + 1 < hi) {
              const mid = (lo + hi) >> 1;
              if (points[mid].time < visMinTime) lo = mid;
              else hi = mid;
            }
            startIdx = lo;
          }

          const samples = [];
          let confSum = 0;
          let visCount = 0;
          // Anchor decimation to fixed time buckets relative to note.startTime so advancing
          // startIdx as the note scrolls off-screen never phase-shifts kept samples or seams.
          const minStepSec = 1.8 / Math.max(1, height / this.timeWindow);
          let lastBucket = -1;
          let lastKeptX = -1e9;
          const lastPtIdx = points.length - 1;
          for (let i = startIdx; i <= lastPtIdx; i++) {
            const pt = points[i];
            if (pt._nx === undefined) {
              pt._nx = pt.pitchHz > 0 ? Math.log10(pt.pitchHz / FREQ_MIN) * invLogDenom : 0;
            }
            const y = this.timeToY(pt.time, now, height);
            const x = pt._nx * width;
            const bucket = Math.floor((pt.time - note.startTime) / minStepSec);
            if (i > startIdx && i < lastPtIdx && bucket === lastBucket && Math.abs(x - lastKeptX) < 0.75) {
              continue;
            }
            lastBucket = bucket;
            lastKeptX = x;
            const conf = pt.confidence ?? note.confidence ?? 0.8;
            confSum += conf;
            visCount++;
            samples.push({
              x,
              y,
              halfSpread: halfSpreadConst,
              conf,
            });
          }

          if (samples.length === 0) continue;
          if (note.endTime === null) {
            const last = samples[samples.length - 1];
            samples.push({ x: last.x, y: height, halfSpread: halfSpreadConst, conf: last.conf });
          } else if (samples.length === 1) {
            const first = samples[0];
            const endY = this.timeToY(note.endTime, now, height);
            samples.push({
              x: first.x,
              y: Math.max(endY, first.y + 3),
              halfSpread: halfSpreadConst,
              conf: first.conf,
            });
          }

          const meanConf = visCount > 0 ? confSum / visCount : (note.confidence ?? 0.8);
          f0Contours.push({
            samples,
            conf: meanConf,
            isActive: note.endTime === null,
          });

          const lastSampleIdx = samples.length - 1;
          for (let i = 1; i <= lastSampleIdx; i++) {
            const s0 = samples[i - 1];
            const s1 = samples[i];
            const dy = s1.y - s0.y;
            const dx = Math.abs(s1.x - s0.x);
            if (dy <= 0.1 || s1.y < 0 || s0.y > height) continue;

            // Use source-over so the magenta Gaussian distribution wins cleanly over green Notes
            ensureOverlayReady('source-over');
            hasOverlayContent = true;

            const steps = (dx > 2.5 || dy > 10)
              ? Math.min(20, Math.ceil(Math.max(dx / 2.5, dy / 10)))
              : 1;
            const stepH = dy / steps;

            const segConf = 0.5 * (s0.conf + s1.conf);
            const detStrength = Math.max(0, Math.min(1, (segConf - 0.40) / 0.55));
            const baseAlpha = Math.min(0.95, 0.70 + 0.25 * segConf);

            for (let s = 0; s < steps; s++) {
              const frac = (s + 0.5) / steps;
              const xc = s0.x + (s1.x - s0.x) * frac;
              const y0 = s0.y + s * stepH;
              const localDrive = driveProfile.sampleAtY(y0 + 0.5 * stepH);
              const segImpact = localDrive.impact * (0.28 + 0.72 * detStrength);
              const segDrive = Math.max(
                0,
                Math.min(1, localDrive.continuousDrive * (0.60 + 0.40 * detStrength) + segImpact * 0.78)
              );
              oCtx.globalAlpha = Math.min(1.0, baseAlpha + segDrive * (1.0 - baseAlpha));
              this._drawPitchPulse(oCtx, xc, y0, halfSpreadConst * 2, Math.max(1, stepH + 0.5), width, segDrive);
            }
          }
        }
      }

      if (overlayCleared) {
        oCtx.restore();
      }

      if (hasOverlayContent) {
        // 2a. Composite detected Notes & Frequency over the spectrogram ('overlay' when Spectrum
        //     waterfall is visible; 'screen' over the dark backdrop when Spectrum is toggled off)
        ctx.save();
        if (this.showFft) {
          ctx.globalCompositeOperation = 'overlay';
        } else {
          ctx.globalCompositeOperation = 'screen';
          ctx.globalAlpha = 0.86;
        }
        ctx.drawImage(this.overlayCanvas, 0, 0);
        ctx.restore();

        // 2b. Spectral-masked HDR core boost + smooth offscreen Gaussian bloom (no coarse-mip shimmer)
        const sw = Math.min(width, this.spectroCanvas.width);
        const sh = Math.min(height, this.spectroCanvas.height);
        if (this.bloomCtx && this.bloomScratchCtx && this.bloomWideCtx && sw > 0 && sh > 0) {
          const bw = Math.max(1, Math.ceil(width / 2));
          const bh = Math.max(1, Math.ceil(height / 2));
          if (this.bloomCanvas.width !== bw || this.bloomCanvas.height !== bh) {
            this.bloomCanvas.width = bw;
            this.bloomCanvas.height = bh;
          }
          if (this.bloomScratchCanvas.width !== bw || this.bloomScratchCanvas.height !== bh) {
            this.bloomScratchCanvas.width = bw;
            this.bloomScratchCanvas.height = bh;
          }
          const bCtx = this.bloomCtx;
          const bsCtx = this.bloomScratchCtx;
          // Copy visible spectrogram once into scratch, then crush dark floor & lift spectral ridges
          bsCtx.clearRect(0, 0, bw, bh);
          this._blitSpectroVisible(bsCtx, sw, sh, bw, bh);
          bCtx.save();
          bCtx.clearRect(0, 0, bw, bh);
          bCtx.filter = 'contrast(1.48) brightness(1.95)';
          bCtx.drawImage(this.bloomScratchCanvas, 0, 0);
          bCtx.filter = 'none';
          // Mask strictly to detected Notes & Fundamental Frequency shapes
          bCtx.globalCompositeOperation = 'destination-in';
          bCtx.drawImage(this.overlayCanvas, 0, 0, bw, bh);
          // Multiply by the HDR green / magenta / white-hot note light-map
          bCtx.globalCompositeOperation = 'multiply';
          bCtx.drawImage(this.overlayCanvas, 0, 0, bw, bh);
          // Modulate vertically by the speed-of-sound wavefront so HDR bloom physically sweeps upward
          const waveGrad = bCtx.createLinearGradient(0, 0, 0, bh);
          let peakBloom = 0;
          for (let i = 0; i <= driveProfile.steps; i++) {
            const d = driveProfile.rows[i];
            const bd = Math.max(0, Math.min(1, d.continuousDrive * 0.65 + d.impact * 0.92));
            if (bd > peakBloom) peakBloom = bd;
            const gain = Math.min(1.0, 0.20 + 0.80 * Math.pow(bd, 1.1));
            waveGrad.addColorStop(i / driveProfile.steps, `rgba(255, 255, 255, ${gain.toFixed(3)})`);
          }
          bCtx.globalCompositeOperation = 'destination-in';
          bCtx.fillStyle = waveGrad;
          bCtx.fillRect(0, 0, bw, bh);
          bCtx.restore();

          // Tight inner optical glare on 1/2-res offscreen buffer (blur(2px) @ 1/2 res == blur(4px) @ 1x)
          // Avoids full-DPR ctx.filter on main canvas AND pre-filters before 1/4-res downsample.
          bsCtx.save();
          bsCtx.clearRect(0, 0, bw, bh);
          bsCtx.filter = 'blur(2px)';
          bsCtx.drawImage(this.bloomCanvas, 0, 0);
          bsCtx.filter = 'none';
          bsCtx.restore();

          ctx.save();
          ctx.globalCompositeOperation = 'lighter';
          ctx.imageSmoothingEnabled = true;

          // Crisp HDR core push: drives highlighted spectral ridges to white where the wavefront passes
          ctx.globalAlpha = 1.0;
          ctx.drawImage(this.bloomCanvas, 0, 0, width, height);

          // Tight inner optical glare (smooth Gaussian from 1/2-res buffer)
          ctx.globalAlpha = 0.90;
          ctx.drawImage(this.bloomScratchCanvas, 0, 0, width, height);

          // Wide atmospheric optical halo (quarter-res Gaussian reading pre-blurred 1/2-res buffer -> zero shimmer)
          if (peakBloom > 0.04) {
            const qw = Math.max(1, Math.ceil(width / 4));
            const qh = Math.max(1, Math.ceil(height / 4));
            if (this.bloomWideCanvas.width !== qw || this.bloomWideCanvas.height !== qh) {
              this.bloomWideCanvas.width = qw;
              this.bloomWideCanvas.height = qh;
            }
            const wCtx = this.bloomWideCtx;
            wCtx.save();
            wCtx.clearRect(0, 0, qw, qh);
            wCtx.filter = 'blur(5px)';
            wCtx.drawImage(this.bloomScratchCanvas, 0, 0, qw, qh);
            wCtx.filter = 'none';
            wCtx.restore();

            ctx.globalAlpha = Math.min(0.88, 0.12 + 0.76 * Math.pow(peakBloom, 0.75));
            ctx.drawImage(this.bloomWideCanvas, 0, 0, width, height);
          }

          ctx.restore();
        }
      }
    }

    // 3. LAYER 2: FFT Spectrum Bars (1/3 height, batched into <=16 fills over one horizontal colormap gradient)
    if (this.showFft && this.analyserNode && this.dataArray && binNextXLut) {
      const minIndex = this._binMinIndex;
      const maxIndex = this._binMaxIndex;

      this.energy += intensityEnergy;
      this.energy *= 0.9;

      const maxBarHeight = Math.min(120, height / 3);
      const energyScale = this.energy / 20;
      const bucketCoords = this._fftBucketCoords;
      const bucketCounts = this._fftBucketCounts;
      const bucketAlphaSum = this._fftBucketAlphaSum;
      const bucketItems = this._fftBucketItems;
      bucketCounts.fill(0);
      bucketAlphaSum.fill(0);
      bucketItems.fill(0);

      let x = 0;
      let peakByte = 0;
      let anyFftBars = false;

      for (let i = minIndex; i < maxIndex; ++i) {
        const byteVal = this.dataArray[i];
        if (byteVal > peakByte) peakByte = byteVal;
        const nextX = binNextXLut[i - minIndex];
        if (nextX > x || i === maxIndex - 1) {
          if (peakByte > 0) {
            anyFftBars = true;
            const barW = Math.max(1, nextX - x);
            const rawAmp = peakByte / 255;
            const barHeight = rawAmp * maxBarHeight;
            const intensity = Math.min(1, rawAmp * energyScale);
            const gain = Math.sqrt(0.08 + 0.76 * intensity);
            const effAlpha = FFT_ALPHA_LUT[peakByte] * gain;
            const bIdx = Math.max(0, Math.min(FFT_BAR_BUCKETS - 1, Math.floor(effAlpha * FFT_BAR_BUCKETS)));
            let coords = bucketCoords[bIdx];
            const off = bucketCounts[bIdx];
            if (off + 3 > coords.length) {
              const grown = new Float32Array(coords.length * 2);
              grown.set(coords);
              bucketCoords[bIdx] = grown;
              coords = grown;
            }
            coords[off] = x;
            coords[off + 1] = barW;
            coords[off + 2] = barHeight;
            bucketCounts[bIdx] = off + 3;
            bucketAlphaSum[bIdx] += effAlpha;
            bucketItems[bIdx]++;
          }
          x = nextX;
          peakByte = 0;
        }
      }

      if (anyFftBars) {
        const fftGrad = ctx.createLinearGradient(0, 0, width, 0);
        const gradStops = 24;
        for (let s = 0; s <= gradStops; s++) {
          const tx = s / gradStops;
          const [r, g, b] = sampleDullSharkCycleLut(tx * 0.44 - this.colorScrollPhase);
          fftGrad.addColorStop(tx, `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`);
        }
        ctx.save();
        ctx.fillStyle = fftGrad;
        for (let b = 0; b < FFT_BAR_BUCKETS; b++) {
          const len = bucketCounts[b];
          if (len === 0) continue;
          const coords = bucketCoords[b];
          ctx.globalAlpha = Math.min(1.0, bucketAlphaSum[b] / bucketItems[b]);
          ctx.beginPath();
          for (let i = 0; i < len; i += 3) {
            const bh = coords[i + 2];
            ctx.rect(coords[i], height - bh, coords[i + 1], bh);
          }
          ctx.fill();
        }
        ctx.restore();
      }
    }

    // 4. LAYER 3: Soft Note / Pitch Onset Flashes at Eruption Baseline
    const activeOnsets = [];
    for (const onset of this.onsets) {
      const age = now - onset.time;
      if (age < onset.duration) {
        activeOnsets.push(onset);
        const progress = age / onset.duration;
        const onsetDrive = Math.max(0.32, driveState.totalDrive);
        const flashAlpha = (1 - progress) * (0.52 + 0.44 * onsetDrive);

        if (this.showNotes && onset.type === this.noteMode) {
          const bounds = midiToXBounds(onset.midi, width);
          const rgb = this._hdrSensorRgb(Math.pow(2, 0.9 + onsetDrive * 5.5), NOTE_GREEN_BASE, this._hdrRgbScratch);
          ctx.fillStyle = `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${flashAlpha.toFixed(3)})`;
          ctx.fillRect(bounds.x, height - 5, bounds.width, 5);
        } else if (this.showF0 && onset.type === this.f0Mode) {
          const xCenter = freqToX(onset.pitchHz, width);
          ctx.save();
          ctx.globalCompositeOperation = 'screen';
          ctx.globalAlpha = flashAlpha;
          this._drawPitchPulse(ctx, xCenter, height - 6, 32, 6, width, onsetDrive);
          ctx.restore();
        }
      }
    }
    this.onsets = activeOnsets;

    // 5. LAYER 4: Beat Gridlines, Drum Hits & BPM Badge
    if (this.showBeats) {
      // Scrolling horizontal beat & downbeat gridlines
      for (const beat of this.beats) {
        const age = now - beat.time;
        if (age < 0 || age > this.timeWindow) continue;
        const y = this.timeToY(beat.time, now, height);
        const fade = Math.max(0.08, 1 - age / this.timeWindow);
        const isDownbeat = Boolean(beat.isDownbeat);

        if (isDownbeat) {
          ctx.strokeStyle = `rgba(251, 191, 36, ${(0.72 * fade).toFixed(3)})`;
          ctx.lineWidth = age < 0.12 ? 3 : 2;
        } else {
          ctx.strokeStyle = `rgba(255, 255, 255, ${(0.28 * fade).toFixed(3)})`;
          ctx.lineWidth = age < 0.1 ? 2 : 1;
        }
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();

        // Subtle baseline pulse on beat arrival (stronger gold pulse on downbeat)
        if (age < 0.14) {
          const pulseAlpha = (1 - age / 0.14) * (isDownbeat ? 0.45 : 0.22);
          ctx.fillStyle = isDownbeat
            ? `rgba(251, 191, 36, ${pulseAlpha.toFixed(3)})`
            : `rgba(255, 255, 255, ${pulseAlpha.toFixed(3)})`;
          ctx.fillRect(0, height - (isDownbeat ? 6 : 4), width, isDownbeat ? 6 : 4);
        }
      }

      // Scrolling drum onset markers (Kick / Snare / Hat — SuperFlux mode only)
      if (this.beatMode === 'superflux') {
        const drumStyles = {
          kick: { fill: '249, 115, 22', label: 'K' },   // orange
          snare: { fill: '251, 191, 36', label: 'S' },  // amber
          hat: { fill: '226, 232, 240', label: 'H' },   // slate-white
        };
        for (const hit of this.drumHits) {
          const age = now - hit.time;
          if (age < 0 || age > this.timeWindow) continue;
          const y = this.timeToY(hit.time, now, height);
          const x0 = Math.max(0, freqToX(hit.minHz, width));
          const x1 = Math.min(width, freqToX(hit.maxHz, width));
          const bandW = Math.max(10, x1 - x0);
          const style = drumStyles[hit.band] || drumStyles.kick;
          const alpha = Math.max(0.15, (1 - age / this.timeWindow) * (0.55 + 0.45 * hit.strength));

          ctx.fillStyle = `rgba(${style.fill}, ${alpha.toFixed(3)})`;
          ctx.fillRect(x0, y - 2, bandW, 4);

          // Bright attack flare at eruption baseline
          if (age < 0.16) {
            const flareAlpha = (1 - age / 0.16) * 0.85;
            ctx.fillStyle = `rgba(${style.fill}, ${flareAlpha.toFixed(3)})`;
            ctx.fillRect(x0, height - 8, bandW, 8);
          }
        }
      }
    }

    // 6. LAYER 5: Crisp HDR Pitch Contour Spine on top of Notes, Bloom, FFT & Beats
    //    Rides down the exact continuous Fundamental Frequency path with vertical acoustic-wave
    //    gradients so the white-hot flash physically travels up the pitch contour from the bottom.
    if (this.showF0 && f0Contours.length > 0) {
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      const computeTraceDrive = (d, detStrength) => Math.max(
        0,
        Math.min(1, d.continuousDrive * (0.60 + 0.40 * detStrength) + d.impact * (0.30 + 0.70 * detStrength) * 0.85)
      );

      for (const trace of f0Contours) {
        const { samples, conf, isActive } = trace;
        if (samples.length < 2) continue;

        let minY = height;
        let maxY = 0;
        for (let i = 0; i < samples.length; i++) {
          const sy = samples[i].y;
          if (sy < minY) minY = sy;
          if (sy > maxY) maxY = sy;
        }
        minY = Math.max(0, minY);
        maxY = Math.min(height, maxY);
        const spanY = maxY - minY;

        const detStrength = Math.max(0, Math.min(1, (conf - 0.40) / 0.55));
        const confAlpha = Math.min(1.0, 0.65 + 0.35 * detStrength);

        const invW = 1 / Math.max(1, width);
        const pitchBaseAtX = (xPos) => {
          const tx = Math.max(0, Math.min(1, xPos * invW));
          return sampleDullSharkLinearLut(tx * 0.44 - this.colorScrollPhase);
        };

        let outerStyle;
        let innerStyle;
        let peakDrive = 0;
        if (spanY <= 10) {
          const td = computeTraceDrive(driveProfile.sampleAtY(0.5 * (minY + maxY)), detStrength);
          peakDrive = td;
          const midX = 0.5 * (samples[0].x + samples[samples.length - 1].x);
          const baseRgb = pitchBaseAtX(midX);
          const mRgb = this._hdrSensorRgb(Math.pow(2, 1.35 + td * 2.8), baseRgb, this._hdrRgbScratch);
          const cRgb = this._hdrSensorRgb(Math.pow(2, 2.5 + td * 3.8), baseRgb, this._hdrRgbScratch2);
          outerStyle = `rgba(${mRgb[0]}, ${mRgb[1]}, ${mRgb[2]}, ${(0.92 * confAlpha).toFixed(3)})`;
          innerStyle = `rgba(${cRgb[0]}, ${cRgb[1]}, ${cRgb[2]}, ${(0.88 + 0.12 * td).toFixed(3)})`;
        } else {
          const stops = Math.max(2, Math.min(24, Math.ceil(spanY / 12)));
          const outerGrad = ctx.createLinearGradient(0, minY, 0, maxY);
          const innerGrad = ctx.createLinearGradient(0, minY, 0, maxY);
          let sIdx = 0;
          const lastIdx = samples.length - 1;
          for (let s = 0; s <= stops; s++) {
            const frac = s / stops;
            const ySample = minY + frac * spanY;
            while (sIdx < lastIdx - 1 && samples[sIdx + 1].y < ySample) {
              sIdx++;
            }
            const pA = samples[sIdx];
            const pB = samples[Math.min(lastIdx, sIdx + 1)];
            const segDy = pB.y - pA.y;
            const segT = segDy > 1e-4 ? Math.max(0, Math.min(1, (ySample - pA.y) / segDy)) : 0;
            const xAtY = pA.x + (pB.x - pA.x) * segT;
            const baseRgb = pitchBaseAtX(xAtY);

            const td = computeTraceDrive(driveProfile.sampleAtY(ySample), detStrength);
            if (td > peakDrive) peakDrive = td;
            const mRgb = this._hdrSensorRgb(Math.pow(2, 1.35 + td * 2.8), baseRgb, this._hdrRgbScratch);
            const cRgb = this._hdrSensorRgb(Math.pow(2, 2.5 + td * 3.8), baseRgb, this._hdrRgbScratch2);
            outerGrad.addColorStop(frac, `rgba(${mRgb[0]}, ${mRgb[1]}, ${mRgb[2]}, ${(0.92 * confAlpha).toFixed(3)})`);
            innerGrad.addColorStop(frac, `rgba(${cRgb[0]}, ${cRgb[1]}, ${cRgb[2]}, ${(0.88 + 0.12 * td).toFixed(3)})`);
          }
          outerStyle = outerGrad;
          innerStyle = innerGrad;
        }

        // Trace the smooth spline once and stroke all 3 passes along the active path
        this._traceSmoothContour(ctx, samples);

        // 1) Dark separation halo: keeps the pitch curve legible over bright green notes & bloom
        ctx.strokeStyle = `rgba(10, 12, 24, ${(0.62 * confAlpha).toFixed(3)})`;
        ctx.lineWidth = 4.6;
        ctx.stroke();

        // 2) Vivid cycling DullShark outer contour stroke
        ctx.strokeStyle = outerStyle;
        ctx.lineWidth = 2.4 + 0.85 * peakDrive;
        ctx.stroke();

        // 3) Razor-sharp bright inner filament (glowing pitch hue off-beat -> searing white on wavefront)
        ctx.strokeStyle = innerStyle;
        ctx.lineWidth = 1.1 + 0.35 * peakDrive;
        ctx.stroke();

        // 4) Live glowing pitch anchor bead at the tip (delayed by its Y distance from bottom)
        if (isActive) {
          const tip = samples[samples.length - 1];
          const tipDrive = computeTraceDrive(driveProfile.sampleAtY(tip.y), detStrength);
          const tipBase = pitchBaseAtX(tip.x);
          const [mr, mg, mb] = this._hdrSensorRgb(Math.pow(2, 1.35 + tipDrive * 2.8), tipBase, this._hdrRgbScratch);
          const [cr, cg, cb] = this._hdrSensorRgb(Math.pow(2, 2.5 + tipDrive * 3.8), tipBase, this._hdrRgbScratch2);
          const radius = 3.2 + 1.6 * tipDrive;
          ctx.save();
          ctx.globalCompositeOperation = 'lighter';
          const grad = ctx.createRadialGradient(tip.x, tip.y - 2, 0, tip.x, tip.y - 2, radius * 2.6);
          grad.addColorStop(0, `rgba(${cr}, ${cg}, ${cb}, 0.95)`);
          grad.addColorStop(0.45, `rgba(${mr}, ${mg}, ${mb}, 0.55)`);
          grad.addColorStop(1, `rgba(${mr}, ${mg}, ${mb}, 0)`);
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(tip.x, tip.y - 2, radius * 2.6, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      }

      ctx.restore();
    }

    // 7. LAYER 6: Eruption Baseline (Current Time Anchor)
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, height - 0.5);
    ctx.lineTo(width, height - 0.5);
    ctx.stroke();
  }
}
