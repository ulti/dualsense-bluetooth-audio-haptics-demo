import { freqToX, midiToXBounds, FREQ_MIN, FREQ_MAX, LOG_DENOM, PIANO_MIN_MIDI, PIANO_MAX_MIDI, NoteVisual } from './pitch-utils.js';

const BLACK_KEY_CLASSES = new Set([1, 3, 6, 8, 10]);
const SPECTRO_RGB = Array.from({ length: 256 }, (_, b) => {
  const lum = Math.round(15 + (b / 255) * 125);
  return `rgb(${lum}, ${lum}, ${lum})`;
});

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
    this.timeWindow = 3.5; // seconds visible on vertical scroll
    this.showFft = true;
    this.showPitchYin = false;
    this.showBasicPitch = false;
    this.showHarmonicSalience = false;
    this.showSwiftF0 = true;
    this.energy = 0;

    // Note collections
    this.notes = [];
    this.currentYinNotes = new Map(); // band -> NoteVisual
    this.activeBasicNotes = new Map(); // midi -> NoteVisual
    this.activeSalienceNotes = new Map(); // midi -> NoteVisual
    this.onsets = []; // Active onset flash pulses

    // Render loop state
    this.isRunning = false;
    this.animationFrameId = null;

    // Offscreen scrolling grayscale spectrogram
    this.spectroCanvas = document.createElement('canvas');
    this.spectroCtx = this.spectroCanvas.getContext('2d');
    this.lastSpectroTime = null;
    this.spectroScrollAccum = 0;

    if (this.pianoCanvas) {
      this.renderPianoAxis();
      if (typeof window !== 'undefined') {
        this._onResize = () => this.renderPianoAxis();
        window.addEventListener('resize', this._onResize);
      }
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
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    const totalKeys = PIANO_MAX_MIDI - PIANO_MIN_MIDI + 1;
    const midiToX = (m) => ((m - (PIANO_MIN_MIDI - 0.5)) / totalKeys) * width;

    const whiteKeys = [];
    for (let m = PIANO_MIN_MIDI; m <= PIANO_MAX_MIDI; m++) {
      if (!BLACK_KEY_CLASSES.has(m % 12)) {
        whiteKeys.push(m);
      }
    }

    const bh = Math.round(height * 0.5);
    const bw = Math.max(3, (0.64 / totalKeys) * width);

    // Subtle top baseline
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.3)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, 0.5);
    ctx.lineTo(width, 0.5);
    ctx.stroke();

    // White key divider ticks & C octave labels
    for (let i = 0; i < whiteKeys.length; i++) {
      const m = whiteKeys[i];
      const leftMidi = i === 0 ? PIANO_MIN_MIDI - 0.5 : (whiteKeys[i - 1] + m) / 2;
      const rightMidi = i === whiteKeys.length - 1 ? PIANO_MAX_MIDI + 0.5 : (m + whiteKeys[i + 1]) / 2;
      const x0 = Math.round(midiToX(leftMidi)) + 0.5;
      const x1 = Math.round(midiToX(rightMidi)) + 0.5;

      // Draw left divider: full height if no black key sits on it (A0, E|F, B|C), else below the black key
      const hasBlackOnLeft = i > 0 && m - whiteKeys[i - 1] === 2;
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

      if (m % 12 === 0) {
        const octave = Math.floor(m / 12) - 1;
        ctx.fillStyle = 'rgba(148, 163, 184, 0.85)';
        ctx.font = '500 9px Inter, system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(`C${octave}`, (x0 + x1) / 2, height - 1);
      }
    }

    // Black key outlines centered at exact semitone log-frequency positions
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.42)';
    for (let m = PIANO_MIN_MIDI; m <= PIANO_MAX_MIDI; m++) {
      if (!BLACK_KEY_CLASSES.has(m % 12)) continue;
      const cx = midiToX(m);
      const bx = Math.round(cx - bw / 2) + 0.5;
      const w = Math.max(2, Math.round(bw) - 1);

      ctx.beginPath();
      ctx.moveTo(bx, 0);
      ctx.lineTo(bx, bh);
      ctx.lineTo(bx + w, bh);
      ctx.lineTo(bx + w, 0);
      ctx.stroke();
    }

    ctx.restore();
  }

  /**
   * Handle SwiftF0 frame event
   */
  handleSwiftF0Frame(frame) {
    if (!this.showSwiftF0) return;
    this._handleMonoFrame(frame, 'swift-f0', 'swift-f0');
  }

  /**
   * Handle PitchYin frame event (per-band: 'bass' | 'mid' | 'high' | 'single')
   */
  handlePitchYinFrame(frame) {
    if (!this.showPitchYin) return;
    this._handleMonoFrame(frame, 'pitch-yin', frame.band || 'mid');
  }

  _handleMonoFrame(frame, type, key) {
    const now = frame.time;
    const current = this.currentYinNotes.get(key) || null;

    if (frame.isSilent || frame.pitchHz <= 0) {
      if (current) {
        current.endTime = now;
        this.currentYinNotes.delete(key);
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
      this.currentYinNotes.delete(key);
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
    this.currentYinNotes.set(key, note);

    if (frame.isOnset) {
      this.triggerOnset(type, frame.pitchHz, frame.midi, now);
    }
  }

  /**
   * Handle BasicPitch frame event
   */
  handleBasicPitchFrame(frame) {
    if (!this.showBasicPitch) return;
    this._handlePolyFrame(frame, 'basic-pitch', this.activeBasicNotes);
  }

  /**
   * Handle Harmonic Salience frame event
   */
  handleHarmonicSalienceFrame(frame) {
    if (!this.showHarmonicSalience) return;
    this._handlePolyFrame(frame, 'harmonic-salience', this.activeSalienceNotes);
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
   * Reset all note history
   */
  clear() {
    this.notes = [];
    this.currentYinNotes.clear();
    this.activeBasicNotes.clear();
    this.activeSalienceNotes.clear();
    this.onsets = [];
    this.lastSpectroTime = null;
    this.spectroScrollAccum = 0;
    if (this.spectroCtx && this.spectroCanvas.width > 0 && this.spectroCanvas.height > 0) {
      this.spectroCtx.fillStyle = 'rgb(15, 18, 30)';
      this.spectroCtx.fillRect(0, 0, this.spectroCanvas.width, this.spectroCanvas.height);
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
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;

    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
      this.renderPianoAxis();
    }

    const now = currentAudioTime;
    const ctx = this.ctx;

    // 1. Background clear
    ctx.fillStyle = 'rgb(15, 18, 30)';
    ctx.fillRect(0, 0, width, height);

    // 1b. Scrolling Grayscale Spectrogram (behind FFT bars and pitch waterfall)
    if (this.analyserNode && this.dataArray) {
      this.analyserNode.getByteFrequencyData(this.dataArray);

      if (this.spectroCanvas.width !== width || this.spectroCanvas.height !== height) {
        this.spectroCanvas.width = width;
        this.spectroCanvas.height = height;
        this.spectroCtx.fillStyle = 'rgb(15, 18, 30)';
        this.spectroCtx.fillRect(0, 0, width, height);
        this.lastSpectroTime = now;
        this.spectroScrollAccum = 0;
      }

      if (this.lastSpectroTime === null) {
        this.lastSpectroTime = now;
      }
      const elapsed = Math.max(0, Math.min(0.2, now - this.lastSpectroTime));
      this.lastSpectroTime = now;
      this.spectroScrollAccum += (elapsed / this.timeWindow) * height;

      const shift = Math.floor(this.spectroScrollAccum);
      if (shift >= 1) {
        this.spectroScrollAccum -= shift;
        const sCtx = this.spectroCtx;
        if (shift < height) {
          sCtx.drawImage(this.spectroCanvas, 0, shift, width, height - shift, 0, 0, width, height - shift);
        }

        const barWidthHz = this.sampleRate / this.analyserNode.fftSize;
        const minIndex = Math.min(this.analyserNode.frequencyBinCount, Math.round(FREQ_MIN / barWidthHz));
        const maxIndex = Math.min(this.analyserNode.frequencyBinCount, Math.round(FREQ_MAX / barWidthHz));

        sCtx.fillStyle = 'rgb(15, 18, 30)';
        sCtx.fillRect(0, height - shift, width, shift);

        let x = 0;
        let peakByte = 0;
        for (let i = minIndex; i < maxIndex; ++i) {
          const b = this.dataArray[i];
          if (b > peakByte) peakByte = b;
          const nextX = Math.round(Math.log10((i + 1) * barWidthHz / FREQ_MIN) * width / LOG_DENOM);
          if (nextX > x || i === maxIndex - 1) {
            if (peakByte > 2) {
              sCtx.fillStyle = SPECTRO_RGB[peakByte];
              sCtx.fillRect(x, height - shift, Math.max(1, nextX - x), shift);
            }
            x = nextX;
            peakByte = 0;
          }
        }
      }

      ctx.drawImage(this.spectroCanvas, 0, 0, width, height);
    }

    // 2. LAYER 1: FFT Spectrum Bars (1/3 height, amplitude-proportional transparency)
    if (this.showFft && this.analyserNode && this.dataArray) {
      const barWidthHz = this.sampleRate / this.analyserNode.fftSize;
      const minIndex = Math.min(this.analyserNode.frequencyBinCount, Math.round(FREQ_MIN / barWidthHz));
      const maxIndex = Math.min(this.analyserNode.frequencyBinCount, Math.round(FREQ_MAX / barWidthHz));

      this.energy += intensityEnergy;
      this.energy *= 0.9;

      const coldR = 48, coldG = 25, coldB = 52;
      const hotR = 140, hotG = 42, hotB = 115;
      const maxBarHeight = height / 3;
      let x = 0;
      let peakByte = 0;

      for (let i = minIndex; i < maxIndex; ++i) {
        const byteVal = this.dataArray[i];
        if (byteVal > peakByte) peakByte = byteVal;
        const nextX = Math.round(Math.log10((i + 1) * barWidthHz / FREQ_MIN) * width / LOG_DENOM);
        if (nextX > x || i === maxIndex - 1) {
          if (peakByte > 0) {
            const rawAmp = peakByte / 255;
            const barHeight = rawAmp * maxBarHeight;
            const intensity = rawAmp * (this.energy / 20);

            const r = Math.round(Math.sqrt(0.5 * (hotR * hotR * intensity + coldR * coldR * (1 - intensity))));
            const g = Math.round(Math.sqrt(0.5 * (hotG * hotG * intensity + coldG * coldG * (1 - intensity))));
            const b = Math.round(Math.sqrt(0.5 * (hotB * hotB * intensity + coldB * coldB * (1 - intensity))));

            // More transparent at lower amplitudes, with boosted overall opacity
            const alpha = Math.min(1.0, Math.pow(rawAmp, 0.55) * 0.95).toFixed(3);
            ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${alpha})`;
            ctx.fillRect(x, height - barHeight, Math.max(1, nextX - x), barHeight);
          }
          x = nextX;
          peakByte = 0;
        }
      }
    }

    // Finalize stale PitchYin notes if detector frames stop arriving or lag
    const staleThresholdSec = 0.35;
    for (const [band, yinNote] of this.currentYinNotes.entries()) {
      const lastSeen = yinNote.lastSeenTime ?? yinNote.startTime;
      if (now - lastSeen > staleThresholdSec) {
        yinNote.endTime = lastSeen;
        this.currentYinNotes.delete(band);
      }
    }

    // Prune expired notes that have scrolled past Y = 0
    this.notes = this.notes.filter((note) => {
      const noteEnd = note.endTime ?? now;
      return (now - noteEnd) <= this.timeWindow;
    });

    // 3. LAYER 2: Polyphonic Notes (BasicPitch & Harmonic Salience)
    if (this.showBasicPitch || this.showHarmonicSalience) {
      for (const note of this.notes) {
        const isBasic = note.type === 'basic-pitch' && this.showBasicPitch;
        const isSalience = note.type === 'harmonic-salience' && this.showHarmonicSalience;
        if (!isBasic && !isSalience) continue;

        const bounds = midiToXBounds(note.midi, width);
        const yTop = this.timeToY(note.startTime, now, height);
        const yBottom = this.timeToY(note.endTime ?? now, now, height);
        const noteHeight = Math.max(2, yBottom - yTop);

        const alpha = Math.min(0.85, 0.45 + 0.4 * note.confidence);
        if (isSalience) {
          ctx.fillStyle = `rgba(52, 211, 153, ${alpha})`;
          ctx.fillRect(bounds.x, yTop, bounds.width, noteHeight);
          ctx.strokeStyle = `rgba(110, 231, 183, ${Math.min(1.0, alpha + 0.2)})`;
        } else {
          ctx.fillStyle = `rgba(0, 204, 255, ${alpha})`;
          ctx.fillRect(bounds.x, yTop, bounds.width, noteHeight);
          ctx.strokeStyle = `rgba(130, 235, 255, ${Math.min(1.0, alpha + 0.2)})`;
        }
        ctx.lineWidth = 1;
        ctx.strokeRect(bounds.x, yTop, bounds.width, noteHeight);
      }
    }

    // 4. LAYER 3: Monophonic Notes (PitchYin & SwiftF0 Contoured Ribbons)
    if (this.showPitchYin || this.showSwiftF0) {
      for (const note of this.notes) {
        const isYin = note.type === 'pitch-yin' && this.showPitchYin;
        const isSwift = note.type === 'swift-f0' && this.showSwiftF0;
        if (!isYin && !isSwift) continue;

        const points = note.points;
        if (!points || points.length === 0) continue;

        // Prune off-screen points older than visible time horizon
        const cutoffTime = now - this.timeWindow;
        while (points.length > 2 && points[1].time < cutoffTime) {
          points.shift();
        }

        // Build list of display vertices: { xLeft, xRight, xCenter, y }
        const vertices = [];
        for (let i = 0; i < points.length; i++) {
          const pt = points[i];
          const y = this.timeToY(pt.time, now, height);
          const xCenter = freqToX(pt.pitchHz, width);
          const fLeft = pt.pitchHz * Math.pow(2, -0.5 / 12);
          const fRight = pt.pitchHz * Math.pow(2, 0.5 / 12);
          const semitoneW = Math.max(8, freqToX(fRight, width) - freqToX(fLeft, width));
          const halfW = semitoneW / 2;
          vertices.push({
            xCenter,
            xLeft: Math.round(xCenter - halfW),
            xRight: Math.round(xCenter + halfW),
            y
          });
        }

        // If note is still sustaining/active, extend to the eruption baseline (now)
        if (note.endTime === null) {
          const lastPt = points[points.length - 1];
          const yNow = height; // timeToY(now, now, height)
          const xCenter = freqToX(lastPt.pitchHz, width);
          const fLeft = lastPt.pitchHz * Math.pow(2, -0.5 / 12);
          const fRight = lastPt.pitchHz * Math.pow(2, 0.5 / 12);
          const semitoneW = Math.max(8, freqToX(fRight, width) - freqToX(fLeft, width));
          const halfW = semitoneW / 2;
          vertices.push({
            xCenter,
            xLeft: Math.round(xCenter - halfW),
            xRight: Math.round(xCenter + halfW),
            y: yNow
          });
        } else if (vertices.length === 1) {
          // Note ended quickly with only 1 sample: extend to note.endTime or min height
          const endY = this.timeToY(note.endTime, now, height);
          const first = vertices[0];
          vertices.push({
            xCenter: first.xCenter,
            xLeft: first.xLeft,
            xRight: first.xRight,
            y: Math.max(endY, first.y + 3)
          });
        }

        // Ensure minimum visual height so rapid notes remain visible
        const firstV = vertices[0];
        const lastV = vertices[vertices.length - 1];
        if (lastV.y - firstV.y < 3) {
          firstV.y = lastV.y - 3;
        }

        // Trace contoured hollow ribbon
        ctx.beginPath();
        // Down the left edge
        ctx.moveTo(vertices[0].xLeft, vertices[0].y);
        for (let i = 1; i < vertices.length; i++) {
          ctx.lineTo(vertices[i].xLeft, vertices[i].y);
        }
        // Across bottom edge to right
        ctx.lineTo(vertices[vertices.length - 1].xRight, vertices[vertices.length - 1].y);
        // Up the right edge
        for (let i = vertices.length - 2; i >= 0; i--) {
          ctx.lineTo(vertices[i].xRight, vertices[i].y);
        }
        // Close top edge back to start
        ctx.closePath();

        const bandColors = {
          bass: { stroke: '#fb923c', spine: 'rgba(253, 186, 116, 0.75)' },
          mid: { stroke: '#ffd700', spine: 'rgba(255, 245, 180, 0.75)' },
          high: { stroke: '#f472b6', spine: 'rgba(249, 168, 212, 0.75)' },
          'swift-f0': { stroke: '#a78bfa', spine: 'rgba(221, 214, 254, 0.85)' },
        };
        const palette = bandColors[note.band] || bandColors.mid;

        ctx.strokeStyle = palette.stroke;
        ctx.lineWidth = 2.0;
        ctx.stroke();

        // Delicate center pitch trajectory spine
        if (vertices.length > 1) {
          ctx.beginPath();
          ctx.moveTo(vertices[0].xCenter, vertices[0].y);
          for (let i = 1; i < vertices.length; i++) {
            ctx.lineTo(vertices[i].xCenter, vertices[i].y);
          }
          ctx.strokeStyle = palette.spine;
          ctx.lineWidth = 1.0;
          ctx.stroke();
        }
      }
    }

    // 5. LAYER 4: Note Onset Attack Flashes
    const activeOnsets = [];
    for (const onset of this.onsets) {
      const age = now - onset.time;
      if (age < onset.duration) {
        activeOnsets.push(onset);
        const progress = age / onset.duration;
        const flashAlpha = (1 - progress);

        if (onset.type === 'basic-pitch') {
          const bounds = midiToXBounds(onset.midi, width);
          // Bright cyan flare at eruption line
          ctx.fillStyle = `rgba(200, 245, 255, ${flashAlpha})`;
          ctx.fillRect(bounds.x - 2, height - 6, bounds.width + 4, 6);
        } else if (onset.type === 'harmonic-salience') {
          const bounds = midiToXBounds(onset.midi, width);
          // Bright emerald flare at eruption line
          ctx.fillStyle = `rgba(167, 243, 208, ${flashAlpha})`;
          ctx.fillRect(bounds.x - 2, height - 6, bounds.width + 4, 6);
        } else if (onset.type === 'pitch-yin' || onset.type === 'swift-f0') {
          const xCenter = freqToX(onset.pitchHz, width);
          ctx.fillStyle = onset.type === 'swift-f0'
            ? `rgba(221, 214, 254, ${flashAlpha})`
            : `rgba(255, 255, 180, ${flashAlpha})`;
          ctx.beginPath();
          ctx.arc(xCenter, height - 3, 5 * (1 - progress * 0.5), 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    this.onsets = activeOnsets;

    // 6. LAYER 5: Eruption Baseline (Current Time Anchor)
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, height - 0.5);
    ctx.lineTo(width, height - 0.5);
    ctx.stroke();
  }
}
