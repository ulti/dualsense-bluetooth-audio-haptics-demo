/**
 * Note event representing a discrete note or continuous pitch segment in the waterfall
 */
export class NoteVisual {
  constructor({ type, pitchHz, midi, startTime, confidence = 1.0, isOnset = false }) {
    this.type = type; // 'jit-mpe' | 'basic-pitch' | 'harmonic-salience' | 'swift-f0'
    this.pitchHz = pitchHz;
    this.midi = midi;
    this.startTime = startTime;
    this.endTime = null; // null while sustained/active
    this.lastSeenTime = startTime;
    this.confidence = confidence;
    this.isOnset = isOnset;
    this.onsetTime = startTime;
    // Continuous pitch trajectory over the duration of the note
    this.points = [{ time: startTime, pitchHz, midi, confidence }];
  }

  /**
   * Record a new instantaneous pitch sample point as the note sustains
   */
  addPoint(time, pitchHz, midi, confidence = 1.0) {
    this.points.push({ time, pitchHz, midi, confidence });
    this.pitchHz = pitchHz;
    this.midi = midi;
    this.lastSeenTime = time;
    if (confidence !== undefined) {
      this.confidence = confidence;
    }
  }
}

/**
 * Frequency & Coordinate mapping utilities (88-key standard piano: A0 to C8)
 */
export const PIANO_MIN_MIDI = 21; // A0
export const PIANO_MAX_MIDI = 108; // C8
export const FREQ_MIN = 440 * Math.pow(2, (PIANO_MIN_MIDI - 0.5 - 69) / 12); // ~26.72 Hz
export const FREQ_MAX = 440 * Math.pow(2, (PIANO_MAX_MIDI + 0.5 - 69) / 12); // ~4308.66 Hz
export const LOG_DENOM = Math.log10(FREQ_MAX / FREQ_MIN);

export function freqToX(hz, width) {
  const clamped = Math.max(FREQ_MIN, Math.min(FREQ_MAX, hz));
  return (Math.log10(clamped / FREQ_MIN) / LOG_DENOM) * width;
}

export function midiToHz(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export function hzToMidi(hz) {
  return 69 + 12 * Math.log2(hz / 440);
}

export function midiToXBounds(midi, width) {
  const fLeft = 440 * Math.pow(2, (midi - 69.5) / 12);
  const fRight = 440 * Math.pow(2, (midi - 68.5) / 12);
  const x0 = freqToX(fLeft, width);
  const x1 = freqToX(fRight, width);
  return { x: x0, width: Math.max(2, x1 - x0) };
}
