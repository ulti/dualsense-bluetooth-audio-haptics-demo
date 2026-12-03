/**
 * @fileoverview Monophonic Web Audio ocarina synthesizer modeled after a
 * Helmholtz-resonator vessel flute (with OoT 3D note mapping support).
 *
 * Characteristics:
 * - Pure, hollow fundamental with soft 2nd/3rd harmonics
 * - Subtle fipple breath chiff on onset + gentle pitch-tracking air stream
 * - Slight pitch scoop on tongued attacks and fast legato glide between notes
 * - Natural delayed vibrato (~5.5 Hz) while holding a note
 */

import { midiToFreq } from './piano-synth.js';

/**
 * Ocarina of Time 3D / Switch button-to-MIDI mapping translated to
 * equivalent physical DualSense button positions:
 *   L -> DualSense L1       = D5 (MIDI 74)
 *   R -> DualSense R1       = F5 (MIDI 77)
 *   A -> DualSense Circle   = A5 (MIDI 81)
 *   Y -> DualSense Square   = B5 (MIDI 83)
 *   X -> DualSense Triangle = D6 (MIDI 86)
 */
export const OOT_3D_OCARINA_BUTTONS = {
  buttonL1: 74,       // D5
  buttonR1: 77,       // F5
  buttonCircle: 81,   // A5
  buttonSquare: 83,   // B5
  buttonTriangle: 86, // D6
};

const PATTERN_MAX_GAP_MS = 2600;

// Zelda's Lullaby: B5 -> D6 -> A5 x2 (Square -> Triangle -> Circle x2)
// Stops on the soaring D6 (matching OoT's in-game playback).
const ZELDAS_LULLABY_PATTERN = [83, 86, 81, 83, 86, 81];
const ZELDAS_LULLABY_MELODY = [
  // Bar 1-4
  { midi: 83, start: 0, dur: 2.0 },   // B5
  { midi: 86, start: 2, dur: 1.0 },   // D6
  { midi: 81, start: 3, dur: 2.0 },   // A5
  { midi: 79, start: 5, dur: 0.5 },   // G5
  { midi: 81, start: 5.5, dur: 0.5 }, // A5
  { midi: 83, start: 6, dur: 2.0 },   // B5
  { midi: 86, start: 8, dur: 1.0 },   // D6
  { midi: 81, start: 9, dur: 2.85 },  // A5
  // Bar 5-7 (ends on held D6)
  { midi: 83, start: 12, dur: 2.0 },  // B5
  { midi: 86, start: 14, dur: 1.0 },  // D6
  { midi: 93, start: 15, dur: 2.0 },  // A6
  { midi: 91, start: 17, dur: 1.0 },  // G6
  { midi: 86, start: 18, dur: 3.6 },  // D6
];

// Gentle 3/4 waltz harp accompaniment (chord tones per bar).
const ZELDAS_LULLABY_HARP = [
  { bar: 0, notes: [55, 62, 67, 71, 74] },         // Bar 1: G major
  { bar: 1, notes: [54, 62, 66, 69, 74] },         // Bar 2: D/F#
  { bar: 2, notes: [55, 62, 67, 71, 74] },         // Bar 3: G major
  { bar: 3, notes: [50, 57, 62, 66, 69] },         // Bar 4: D major
  { bar: 4, notes: [55, 62, 67, 71, 74] },         // Bar 5: G major
  { bar: 5, notes: [48, 55, 60, 64, 67] },         // Bar 6: C major
  { bar: 6, notes: [55, 59, 62, 67, 71, 74, 79] }, // Bar 7: G major resolving roll
];

// Saria's Song (Lost Woods): F5 -> A5 -> B5 x2 (R1 -> Circle -> Square x2)
const SARIAS_SONG_PATTERN = [77, 81, 83, 77, 81, 83];
const SARIAS_SONG_MELODY = [
  // Bar 1: F A B-, F A B-
  { midi: 77, start: 0.0, dur: 0.45 },  // F5
  { midi: 81, start: 0.5, dur: 0.45 },  // A5
  { midi: 83, start: 1.0, dur: 0.92 },  // B5
  { midi: 77, start: 2.0, dur: 0.45 },  // F5
  { midi: 81, start: 2.5, dur: 0.45 },  // A5
  { midi: 83, start: 3.0, dur: 0.92 },  // B5
  // Bar 2: F A B E D- B C
  { midi: 77, start: 4.0, dur: 0.45 },  // F5
  { midi: 81, start: 4.5, dur: 0.45 },  // A5
  { midi: 83, start: 5.0, dur: 0.45 },  // B5
  { midi: 88, start: 5.5, dur: 0.45 },  // E6
  { midi: 86, start: 6.0, dur: 0.92 },  // D6
  { midi: 83, start: 7.0, dur: 0.45 },  // B5
  { midi: 84, start: 7.5, dur: 0.45 },  // C6
  // Bar 3: B G E---- (ends on held E5, matching OoT's in-game playback)
  { midi: 83, start: 8.0, dur: 0.45 },  // B5
  { midi: 79, start: 8.5, dur: 0.45 },  // G5
  { midi: 76, start: 9.0, dur: 3.0 },   // E5
];

// Bouncy 4/4 accompaniment for Saria's Song (F -> G -> Em).
const SARIAS_SONG_CHORDS = [
  { bar: 0, bass: 53, chord: [60, 65, 69] },          // Bar 1: F major
  { bar: 1, bass: 55, chord: [62, 67, 71] },          // Bar 2: G major
  { bar: 2, bass: 52, chord: [59, 64, 67, 71, 76] },  // Bar 3: E minor final roll
];

// Epona's Song: D6 -> B5 -> A5 x2 (Triangle -> Square -> Circle x2)
// 3/4: D(0.5) B(0.5) A(2) | D(0.5) B(0.5) A(2) | D(0.5) B(0.5) A(1) B(1) | 4/4: A(4)
const EPONAS_SONG_PATTERN = [86, 83, 81, 86, 83, 81];
const EPONAS_SONG_MELODY = [
  // Bar 1 (3/4): D(1/8) B(1/8) A(1/2)
  { midi: 86, start: 0.0, dur: 0.46 }, // D6
  { midi: 83, start: 0.5, dur: 0.46 }, // B5
  { midi: 81, start: 1.0, dur: 1.9 },  // A5
  // Bar 2 (3/4): D(1/8) B(1/8) A(1/2)
  { midi: 86, start: 3.0, dur: 0.46 }, // D6
  { midi: 83, start: 3.5, dur: 0.46 }, // B5
  { midi: 81, start: 4.0, dur: 1.9 },  // A5
  // Bar 3 (3/4): D(1/8) B(1/8) A(1/4) B(1/4)
  { midi: 86, start: 6.0, dur: 0.46 }, // D6
  { midi: 83, start: 6.5, dur: 0.46 }, // B5
  { midi: 81, start: 7.0, dur: 0.94 }, // A5
  { midi: 83, start: 8.0, dur: 0.94 }, // B5
  // Bar 4 (4/4): A(whole note)
  { midi: 81, start: 9.0, dur: 3.8 },  // A5
];

// Gentle 3/4 Lon Lon Ranch waltz accompaniment resolving into 4/4 D major roll.
const EPONAS_SONG_CHORDS = [
  { start: 0, bass: 55, chord: [62, 67, 71] },                           // Bar 1: G major
  { start: 3, bass: 50, chord: [57, 62, 66] },                           // Bar 2: D major
  { start: 6, bass: 55, chord: [62, 67, 71], beat3Chord: [57, 64, 69] }, // Bar 3: G -> A
  { start: 9, bass: 50, chord: [57, 62, 66, 69, 74, 78], finalRoll: true }, // Bar 4: D major slow roll
];

// Song of Time: A5 -> D5 -> F5 x2 (Circle -> L1 -> R1 x2)
// 4/4 (D Dorian): A(1) D(2) F(1) | A(1) D(2) F(1) | A(½) C(½) B(1) G(1) F(½) G(½) | A(1) D(1) C(½) E(½) D(3.5)
const SONG_OF_TIME_PATTERN = [81, 74, 77, 81, 74, 77];
const SONG_OF_TIME_MELODY = [
  // Bar 1: A(1) D(2) F(1)
  { midi: 81, start: 0.0, dur: 0.94 },  // A5
  { midi: 74, start: 1.0, dur: 1.92 },  // D5
  { midi: 77, start: 3.0, dur: 0.94 },  // F5
  // Bar 2: A(1) D(2) F(1)
  { midi: 81, start: 4.0, dur: 0.94 },  // A5
  { midi: 74, start: 5.0, dur: 1.92 },  // D5
  { midi: 77, start: 7.0, dur: 0.94 },  // F5
  // Bar 3: A(½) C(½) B(1) G(1) F(½) G(½)
  { midi: 81, start: 8.0, dur: 0.46 },  // A5
  { midi: 84, start: 8.5, dur: 0.46 },  // C6
  { midi: 83, start: 9.0, dur: 0.94 },  // B5
  { midi: 79, start: 10.0, dur: 0.94 }, // G5
  { midi: 77, start: 11.0, dur: 0.46 }, // F5
  { midi: 79, start: 11.5, dur: 0.46 }, // G5
  // Bar 4: A(1) D(1) C(½) E(½) D(3.5)
  { midi: 81, start: 12.0, dur: 0.94 }, // A5
  { midi: 74, start: 13.0, dur: 0.94 }, // D5
  { midi: 72, start: 14.0, dur: 0.46 }, // C5
  { midi: 76, start: 14.5, dur: 0.46 }, // E5
  { midi: 74, start: 15.0, dur: 3.6 },  // D5
];

// Solemn Temple of Time D-Dorian accompaniment.
const SONG_OF_TIME_CHORDS = [
  { start: 0.0, notes: [50, 57, 62, 65] },                    // Dm
  { start: 2.0, notes: [50, 57, 62] },                        // Dm pulse
  { start: 4.0, notes: [50, 57, 62, 65] },                    // Dm
  { start: 6.0, notes: [50, 57, 62] },                        // Dm pulse
  { start: 8.0, notes: [55, 62, 67, 71] },                    // G major
  { start: 10.0, notes: [53, 60, 65, 69] },                   // F major
  { start: 12.0, notes: [50, 57, 62, 65] },                   // Dm
  { start: 14.0, notes: [48, 55, 60, 64] },                   // C major
  { start: 15.0, notes: [50, 57, 62, 65, 69, 74], finalRoll: true }, // Dm slow roll
];

// Song of Storms: D5 -> F5 -> D6 x2 (L1 -> R1 -> Triangle x2)
// 3/4 Windmill Hut waltz (D minor):
// D(½) F(½) D6(2) | D(½) F(½) D6(2) | E6(1.5) F6(½) E6(½) F6(½) | E6(½) C6(½) A5(2)
const SONG_OF_STORMS_PATTERN = [74, 77, 86, 74, 77, 86];
const SONG_OF_STORMS_MELODY = [
  // Bar 1: D(½) F(½) D6(2)
  { midi: 74, start: 0.0, dur: 0.45 },  // D5
  { midi: 77, start: 0.5, dur: 0.45 },  // F5
  { midi: 86, start: 1.0, dur: 1.9 },   // D6
  // Bar 2: D(½) F(½) D6(2)
  { midi: 74, start: 3.0, dur: 0.45 },  // D5
  { midi: 77, start: 3.5, dur: 0.45 },  // F5
  { midi: 86, start: 4.0, dur: 1.9 },   // D6
  // Bar 3: E6(1.5) F6(½) E6(½) F6(½)
  { midi: 88, start: 6.0, dur: 1.42 },  // E6
  { midi: 89, start: 7.5, dur: 0.45 },  // F6
  { midi: 88, start: 8.0, dur: 0.45 },  // E6
  { midi: 89, start: 8.5, dur: 0.45 },  // F6
  // Bar 4: E6(½) C6(½) A5(2+)
  { midi: 88, start: 9.0, dur: 0.45 },  // E6
  { midi: 84, start: 9.5, dur: 0.45 },  // C6
  { midi: 81, start: 10.0, dur: 2.6 },  // A5
];

// Brisk 3/4 Windmill Hut oom-pah-pah accompaniment.
const SONG_OF_STORMS_CHORDS = [
  { bar: 0, bass: 50, chord: [57, 62, 65] },                          // Bar 1: Dm
  { bar: 1, bass: 50, chord: [57, 62, 65] },                          // Bar 2: Dm
  { bar: 2, bass: 48, chord: [55, 60, 64] },                          // Bar 3: C
  { bar: 3, bass: 45, chord: [52, 57, 60, 64, 69], finalRoll: true }, // Bar 4: Am roll on beat 2
];

// Minuet of Forest: D5 -> D6 -> B5 -> A5 -> B5 -> A5 (L1 -> Triangle -> Square -> Circle -> Square -> Circle)
// 3/4 Andante (♩ = 85), matching measures 10-17 of the score.
const MINUET_OF_FOREST_PATTERN = [74, 86, 83, 81, 83, 81];
const MINUET_OF_FOREST_MELODY = [
  // Bar 1: D5(½) D6(½) B5(2)
  { midi: 74, start: 0.0, dur: 0.45 },  // D5
  { midi: 86, start: 0.5, dur: 0.45 },  // D6
  { midi: 83, start: 1.0, dur: 1.9 },   // B5
  // Bar 2: A5(½) B5(½) A5(2)
  { midi: 81, start: 3.0, dur: 0.45 },  // A5
  { midi: 83, start: 3.5, dur: 0.45 },  // B5
  { midi: 81, start: 4.0, dur: 1.9 },   // A5
  // Bar 3: D5(½) D6(½) B5(2)
  { midi: 74, start: 6.0, dur: 0.45 },  // D5
  { midi: 86, start: 6.5, dur: 0.45 },  // D6
  { midi: 83, start: 7.0, dur: 1.9 },   // B5
  // Bar 4: A5(½) B5(½) A5(2)
  { midi: 81, start: 9.0, dur: 0.45 },  // A5
  { midi: 83, start: 9.5, dur: 0.45 },  // B5
  { midi: 81, start: 10.0, dur: 1.9 },  // A5
  // Bar 5: E5(½) A5(½) G5(1) A5(1)
  { midi: 76, start: 12.0, dur: 0.45 }, // E5
  { midi: 81, start: 12.5, dur: 0.45 }, // A5
  { midi: 79, start: 13.0, dur: 0.92 }, // G5
  { midi: 81, start: 14.0, dur: 0.92 }, // A5
  // Bar 6: A5(¼) B5(¼) A5(½) G5(2)
  { midi: 79, start: 15.0, dur: 0.23 }, // G5
  { midi: 81, start: 15.25, dur: 0.23 }, // A5
  { midi: 79, start: 15.5, dur: 0.45 }, // G5
  { midi: 78, start: 16.0, dur: 1.9 },  // E5
  // Bar 7: D5 held over the ascending A-major harp arpeggio
  { midi: 76, start: 18.0, dur: 2.2 },  // D5
];

// 3/4 minuet accompaniment from the score (G -> F#m -> G -> F#m -> F -> G -> A major arpeggio).
const MINUET_OF_FOREST_HARP = [
  { bar: 0, bass: 43, chord: [59, 62, 67] },                                  // Bar 1: G major
  { bar: 1, bass: 42, chord: [57, 61, 64] },                                  // Bar 2: F# minor
  { bar: 2, bass: 43, chord: [59, 62, 67] },                                  // Bar 3: G major
  { bar: 3, bass: 42, chord: [57, 61, 64] },                                  // Bar 4: F# minor
  { bar: 4, bass: 41, chord: [57, 60, 65] },                                  // Bar 5: F major
  { bar: 5, bass: 43, chord: [59, 62, 67] },                                  // Bar 6: G major
  { bar: 6, bass: 45, bassFifth: 52, arp: [69, 73, 76, 81, 85, 88, 93], finalRoll: true }, // Bar 7-8: A major
];

// Sun's Song: A5 -> F5 -> D6 x2 (Circle -> R1 -> Triangle x2)
// 4/4 (matching score bars 1-2):
// A(1/16) F(1/16) D6(staccato 1/8) [rest] A(1/16) F(1/16) D6(staccato 1/8) [rest]
// ascending run A5-C6-D6-E6-F6 -> shimmering 16th-note G6 trill fading to ppp.
const SUNS_SONG_PATTERN = [81, 77, 86, 81, 77, 86];
const SUNS_SONG_MELODY = [
  // Bird call 1 (beat 1): A5(1/16) F5(1/16) D6(staccato 1/8)
  { midi: 81, start: 0.0, dur: 0.22 },   // A5
  { midi: 77, start: 0.25, dur: 0.22 },  // F5
  { midi: 86, start: 0.5, dur: 0.28 },   // D6 (staccato)
  // Bird call 2 (beat 2.5): A5(1/16) F5(1/16) D6(staccato 1/8)
  { midi: 81, start: 1.5, dur: 0.22 },   // A5
  { midi: 77, start: 1.75, dur: 0.22 },  // F5
  { midi: 86, start: 2.0, dur: 0.28 },   // D6 (staccato)
  // Beat 4: rapid ascending 5-note run A5-C6-D6-E6-F6 into Bar 2
  { midi: 81, start: 3.25, dur: 0.14 },  // A5
  { midi: 84, start: 3.4, dur: 0.14 },   // C6
  { midi: 86, start: 3.55, dur: 0.14 },  // D6
  { midi: 88, start: 3.7, dur: 0.14 },   // E6
  { midi: 89, start: 3.85, dur: 0.14 },  // F6
];

// Bar 2 LH accompaniment from the score (G2+G3 half, D3 quarter, D4-B3 eighths).
const SUNS_SONG_BASS = [
  { midi: 43, start: 4.0, dur: 2.4, gain: 0.18 }, // G2
  { midi: 55, start: 4.0, dur: 2.4, gain: 0.15 }, // G3
  { midi: 50, start: 6.0, dur: 1.2, gain: 0.15 }, // D3
  { midi: 62, start: 7.0, dur: 0.7, gain: 0.13 }, // D4
  { midi: 59, start: 7.5, dur: 1.4, gain: 0.13 }, // B3
];

// Prelude of Light: D6 -> A5 -> D6 -> A5 -> B5 -> D6 (Triangle -> Circle -> Triangle -> Circle -> Square -> Triangle)
// 4/4 (D major), matching the 4-stave score (Ocarina, Glockenspiel, Harp, Violins).
const PRELUDE_OF_LIGHT_PATTERN = [86, 81, 86, 81, 83, 86];
const PRELUDE_OF_LIGHT_HARP_OPENING = [
  { midi: 86, start: 0.0, dur: 0.8 },  // D6 (1/8)
  { midi: 81, start: 0.5, dur: 1.8 },  // A5 (dotted 1/4)
  { midi: 86, start: 2.0, dur: 0.8 },  // D6 (1/8)
  { midi: 81, start: 2.5, dur: 0.8 },  // A5 (1/8)
  { midi: 83, start: 3.0, dur: 0.8 },  // B5 (1/8)
  { midi: 86, start: 3.5, dur: 2.2 },  // D6 (1/8 ringing into bar 2)
];
const PRELUDE_OF_LIGHT_OCARINA = [
  { midi: 86, start: 8.0, dur: 0.48 },  // D6 (1/8)
  { midi: 81, start: 8.5, dur: 1.46 },  // A5 (dotted 1/4)
  { midi: 86, start: 10.0, dur: 0.48 }, // D6 (1/8)
  { midi: 81, start: 10.5, dur: 0.48 }, // A5 (1/8)
  { midi: 83, start: 11.0, dur: 0.48 }, // B5 (1/8)
  { midi: 86, start: 11.5, dur: 4.4 },  // D6 (1/8 tied to whole note in bar 4)
];
const PRELUDE_OF_LIGHT_VIOLINS = [
  { midi: 57, start: 0.0, dur: 4.0 },   // Bar 1: A3
  { midi: 59, start: 4.0, dur: 4.0 },   // Bar 2: B3
  { midi: 57, start: 8.0, dur: 4.0 },   // Bar 3: A3
  { midi: 59, start: 12.0, dur: 4.0 },  // Bar 4: B3
  { midi: 62, start: 16.0, dur: 4.0 },  // Bar 5: D4
  { midi: 62, start: 20.0, dur: 4.0 },  // Bar 6: D4
  { midi: 61, start: 24.0, dur: 5.5 },  // Bar 7-8: C#4 (tied whole + quarter)
];
const PRELUDE_OF_LIGHT_HARP_FINALE = [
  { midi: 62, start: 25.0 }, // D4
  { midi: 66, start: 25.5 }, // F#4
  { midi: 69, start: 26.0 }, // A4
  { midi: 74, start: 26.5 }, // D5
  { midi: 78, start: 27.0 }, // F#5
  { midi: 81, start: 27.5 }, // A5
  { midi: 74, start: 28.0 }, // D5 (bar 8, rit.)
  { midi: 78, start: 28.55 }, // F#5
  { midi: 81, start: 29.15 }, // A5
  { midi: 86, start: 29.8 }, // D6
];
const PRELUDE_OF_LIGHT_FINAL_CHORD = [74, 78, 81, 86, 90]; // D5-F#5-A5-D6-F#6 roll

// Bolero of Fire: F5 -> D5 -> F5 -> D5 -> A5 -> F5 -> A5 -> F5 (R1 -> L1 -> R1 -> L1 -> Circle -> R1 -> Circle -> R1)
// 3/4 (♩ = 120, D minor), matching the score (Ocarina, Concert Snare Drum, Harp, Strings, Pizz. Cellos).
const BOLERO_OF_FIRE_PATTERN = [77, 74, 77, 74, 81, 77, 81, 77];
const BOLERO_MOTIF_LOW = [65, 62, 65, 62, 69, 65, 69, 65];  // F4 D4 F4 D4 A4 F4 A4 F4
const BOLERO_MOTIF_HIGH = [77, 74, 77, 74, 81, 77, 81, 77]; // F5 D5 F5 D5 A5 F5 A5 F5
const BOLERO_BARS_7_8 = [
  67, 64, 67, 64, 72, 69, // Bar 7: G4 E4 G4 E4 C5 A4
  72, 69, 76, 74, 76, 74, // Bar 8: C5 A4 E5 D5 E5 D5
];
const BOLERO_BAR_9 = [81, 76, 81, 76, 79, 75]; // A5 E5 A5 E5 G5 Eb5
const BOLERO_BAR_10 = [79, 75, 77, 69, 65, 64]; // G5 Eb5 F5 A4 F4 E4 (rit. from beat 2)
const BOLERO_FINALE_ARP = [
  { midi: 62, offset: 0.0 },   // D4 (1/8)
  { midi: 66, offset: 0.5 },   // F#4 (1/16)
  { midi: 69, offset: 0.75 },  // A4 (1/16)
  { midi: 74, offset: 1.0 },   // D5 (1/16)
  { midi: 78, offset: 1.25 },  // F#5 (1/16)
  { midi: 81, offset: 1.5 },   // A5 (1/16)
  { midi: 86, offset: 1.75 },  // D6 (1/16)
  { midi: 90, offset: 2.0 },   // F#6
  { midi: 93, offset: 2.33 },  // A6
  { midi: 98, offset: 2.67 },  // D7
];

const MAX_PATTERN_LENGTH = Math.max(
  ZELDAS_LULLABY_PATTERN.length,
  SARIAS_SONG_PATTERN.length,
  EPONAS_SONG_PATTERN.length,
  SONG_OF_TIME_PATTERN.length,
  SONG_OF_STORMS_PATTERN.length,
  MINUET_OF_FOREST_PATTERN.length,
  SUNS_SONG_PATTERN.length,
  PRELUDE_OF_LIGHT_PATTERN.length,
  BOLERO_OF_FIRE_PATTERN.length
);

export class OcarinaSynth {
  /**
   * @param {Object} options
   * @param {() => AudioContext} options.getAudioContext
   * @param {() => Promise<AudioNode | null> | AudioNode | null} [options.getOutputNode]
   * @param {(songName: string) => void} [options.onSongTriggered]
   */
  constructor({ getAudioContext, getOutputNode = null, onSongTriggered = null }) {
    this.getAudioContext = getAudioContext;
    this.getOutputNode = getOutputNode;
    this.onSongTriggered = onSongTriggered;

    /** @type {Array<{ id: string, midi: number }>} */
    this._heldNotes = [];
    this._currentMidi = null;
    this._voice = null;
    this._voiceToken = 0;
    this._noiseBuffer = null;
    this._noiseBufferContext = null;

    /** @type {Array<{ midi: number, time: number }>} */
    this._recentNotes = [];
    this._queuedSongId = null;
    this._queuedTriggerButtonId = null;
    this._pendingSongTimer = null;
    this._activeSong = null;
  }

  _getNoiseBuffer(audioContext) {
    if (this._noiseBuffer && this._noiseBufferContext === audioContext) {
      return this._noiseBuffer;
    }
    const sampleRate = audioContext.sampleRate;
    const length = sampleRate * 2;
    const buffer = audioContext.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    this._noiseBuffer = buffer;
    this._noiseBufferContext = audioContext;
    return buffer;
  }

  _triggerChiff(audioContext, outputNode, freq, now, strength = 1.0) {
    const src = audioContext.createBufferSource();
    src.buffer = this._getNoiseBuffer(audioContext);
    src.loop = true;

    const bp = audioContext.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(Math.min(6000, freq * 1.8), now);
    bp.Q.value = 3.2;

    const gain = audioContext.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.11 * strength, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.048);

    src.connect(bp);
    bp.connect(gain);
    gain.connect(outputNode);

    const offset = Math.random() * 1.5;
    src.start(now, offset);
    src.stop(now + 0.055);
    src.onended = () => {
      try { src.disconnect(); } catch (e) {}
      try { bp.disconnect(); } catch (e) {}
      try { gain.disconnect(); } catch (e) {}
    };
  }

  async _startVoice(midi) {
    const token = ++this._voiceToken;
    const audioContext = this.getAudioContext();
    if (!audioContext) return;
    if (audioContext.state === 'suspended') {
      try {
        await audioContext.resume();
      } catch (e) {
        return;
      }
    }

    const outputNode = this.getOutputNode
      ? await this.getOutputNode()
      : audioContext.destination;
    if (!outputNode || token !== this._voiceToken || this._heldNotes.length === 0) return;

    const activeMidi = this._heldNotes[this._heldNotes.length - 1].midi;
    const freq = midiToFreq(activeMidi);
    const now = audioContext.currentTime;

    const masterGain = audioContext.createGain();
    masterGain.gain.setValueAtTime(0.0001, now);
    masterGain.gain.linearRampToValueAtTime(0.36, now + 0.028);
    masterGain.connect(outputNode);

    // Gentle low-pass to keep the ceramic vessel warmth.
    const bodyFilter = audioContext.createBiquadFilter();
    bodyFilter.type = 'lowpass';
    bodyFilter.frequency.setValueAtTime(Math.min(7500, freq * 3.8), now);
    bodyFilter.Q.value = 0.8;
    bodyFilter.connect(masterGain);

    // Delayed natural vibrato LFO.
    const vibOsc = audioContext.createOscillator();
    vibOsc.type = 'sine';
    vibOsc.frequency.setValueAtTime(5.5, now);
    const vibGain = audioContext.createGain();
    vibGain.gain.setValueAtTime(0, now);
    vibGain.gain.setValueAtTime(0, now + 0.14);
    vibGain.gain.linearRampToValueAtTime(14, now + 0.45);
    vibOsc.connect(vibGain);

    // Fundamental + soft 2nd & 3rd harmonics (Helmholtz resonator spectrum).
    const osc1 = audioContext.createOscillator();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(freq * 0.994, now);
    osc1.frequency.exponentialRampToValueAtTime(freq, now + 0.026);
    const gain1 = audioContext.createGain();
    gain1.gain.value = 0.84;

    const osc2 = audioContext.createOscillator();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(freq * 2 * 0.994, now);
    osc2.frequency.exponentialRampToValueAtTime(freq * 2, now + 0.026);
    const gain2 = audioContext.createGain();
    gain2.gain.value = 0.13;

    const osc3 = audioContext.createOscillator();
    osc3.type = 'sine';
    osc3.frequency.setValueAtTime(freq * 3 * 0.994, now);
    osc3.frequency.exponentialRampToValueAtTime(freq * 3, now + 0.026);
    const gain3 = audioContext.createGain();
    gain3.gain.value = 0.035;

    vibGain.connect(osc1.detune);
    vibGain.connect(osc2.detune);
    vibGain.connect(osc3.detune);

    osc1.connect(gain1);
    osc2.connect(gain2);
    osc3.connect(gain3);
    gain1.connect(bodyFilter);
    gain2.connect(bodyFilter);
    gain3.connect(bodyFilter);

    // Subtle continuous fipple breath stream tracking the pitch.
    const breathSrc = audioContext.createBufferSource();
    breathSrc.buffer = this._getNoiseBuffer(audioContext);
    breathSrc.loop = true;
    const breathBp = audioContext.createBiquadFilter();
    breathBp.type = 'bandpass';
    breathBp.frequency.setValueAtTime(freq, now);
    breathBp.Q.value = 6.5;
    const breathGain = audioContext.createGain();
    breathGain.gain.value = 0.045;
    breathSrc.connect(breathBp);
    breathBp.connect(breathGain);
    breathGain.connect(masterGain);

    // Tongued onset breath chiff.
    this._triggerChiff(audioContext, outputNode, freq, now, 1.0);

    osc1.start(now);
    osc2.start(now);
    osc3.start(now);
    vibOsc.start(now);
    breathSrc.start(now, Math.random() * 1.5);

    this._currentMidi = activeMidi;
    this._voice = {
      audioContext,
      outputNode,
      masterGain,
      bodyFilter,
      vibOsc,
      vibGain,
      osc1,
      osc2,
      osc3,
      breathSrc,
      breathBp,
      released: false,
    };
  }

  _glideVoiceTo(midi) {
    const v = this._voice;
    if (!v || v.released) return;
    const { audioContext } = v;
    const now = audioContext.currentTime;
    const freq = midiToFreq(midi);
    const glide = 0.022;

    v.osc1.frequency.cancelScheduledValues(now);
    v.osc1.frequency.setValueAtTime(v.osc1.frequency.value, now);
    v.osc1.frequency.exponentialRampToValueAtTime(freq, now + glide);

    v.osc2.frequency.cancelScheduledValues(now);
    v.osc2.frequency.setValueAtTime(v.osc2.frequency.value, now);
    v.osc2.frequency.exponentialRampToValueAtTime(freq * 2, now + glide);

    v.osc3.frequency.cancelScheduledValues(now);
    v.osc3.frequency.setValueAtTime(v.osc3.frequency.value, now);
    v.osc3.frequency.exponentialRampToValueAtTime(freq * 3, now + glide);

    v.bodyFilter.frequency.cancelScheduledValues(now);
    v.bodyFilter.frequency.setValueAtTime(v.bodyFilter.frequency.value, now);
    v.bodyFilter.frequency.exponentialRampToValueAtTime(Math.min(7500, freq * 3.8), now + glide);

    v.breathBp.frequency.cancelScheduledValues(now);
    v.breathBp.frequency.setValueAtTime(v.breathBp.frequency.value, now);
    v.breathBp.frequency.exponentialRampToValueAtTime(freq, now + glide);

    // Brief dip + re-tongue chiff for clean note articulation.
    v.masterGain.gain.cancelScheduledValues(now);
    v.masterGain.gain.setValueAtTime(Math.max(0.0001, v.masterGain.gain.value), now);
    v.masterGain.gain.linearRampToValueAtTime(0.24, now + 0.01);
    v.masterGain.gain.linearRampToValueAtTime(0.36, now + 0.032);

    // Reset delayed vibrato slightly on each new note.
    v.vibGain.gain.cancelScheduledValues(now);
    v.vibGain.gain.setValueAtTime(0, now);
    v.vibGain.gain.setValueAtTime(0, now + 0.12);
    v.vibGain.gain.linearRampToValueAtTime(14, now + 0.42);

    this._triggerChiff(audioContext, v.outputNode, freq, now, 0.7);
    this._currentMidi = midi;
  }

  _stopVoice(releaseSec = 0.11) {
    this._voiceToken++;
    const v = this._voice;
    this._voice = null;
    this._currentMidi = null;
    if (!v || v.released) return;
    v.released = true;

    const { audioContext } = v;
    const now = audioContext.currentTime;
    const rel = Math.max(0.02, releaseSec);
    try {
      v.masterGain.gain.cancelScheduledValues(now);
      v.masterGain.gain.setValueAtTime(Math.max(0.0001, v.masterGain.gain.value), now);
      v.masterGain.gain.exponentialRampToValueAtTime(0.0001, now + rel);
    } catch (e) {}

    const stopAt = now + rel + 0.015;
    for (const src of [v.osc1, v.osc2, v.osc3, v.vibOsc, v.breathSrc]) {
      try { src.stop(stopAt); } catch (e) {}
    }

    setTimeout(() => {
      try { v.masterGain.disconnect(); } catch (e) {}
      try { v.bodyFilter.disconnect(); } catch (e) {}
      try { v.vibGain.disconnect(); } catch (e) {}
    }, Math.ceil((rel + 0.05) * 1000));
  }

  _matchesPattern(pattern) {
    if (this._recentNotes.length < pattern.length) return false;
    const offset = this._recentNotes.length - pattern.length;
    for (let i = 0; i < pattern.length; i++) {
      if (this._recentNotes[offset + i].midi !== pattern[i]) return false;
    }
    return true;
  }

  _recordNoteAndCheckSongs(midi, buttonId) {
    const now = performance.now();
    if (
      this._recentNotes.length > 0 &&
      now - this._recentNotes[this._recentNotes.length - 1].time > PATTERN_MAX_GAP_MS
    ) {
      this._recentNotes = [];
    }
    this._recentNotes.push({ midi, time: now });
    if (this._recentNotes.length > MAX_PATTERN_LENGTH) {
      this._recentNotes.shift();
    }

    let matchedSong = null;
    if (this._matchesPattern(ZELDAS_LULLABY_PATTERN)) {
      matchedSong = 'zeldas-lullaby';
    } else if (this._matchesPattern(SARIAS_SONG_PATTERN)) {
      matchedSong = 'sarias-song';
    } else if (this._matchesPattern(EPONAS_SONG_PATTERN)) {
      matchedSong = 'eponas-song';
    } else if (this._matchesPattern(SONG_OF_TIME_PATTERN)) {
      matchedSong = 'song-of-time';
    } else if (this._matchesPattern(SONG_OF_STORMS_PATTERN)) {
      matchedSong = 'song-of-storms';
    } else if (this._matchesPattern(MINUET_OF_FOREST_PATTERN)) {
      matchedSong = 'minuet-of-forest';
    } else if (this._matchesPattern(SUNS_SONG_PATTERN)) {
      matchedSong = 'suns-song';
    } else if (this._matchesPattern(PRELUDE_OF_LIGHT_PATTERN)) {
      matchedSong = 'prelude-of-light';
    } else if (this._matchesPattern(BOLERO_OF_FIRE_PATTERN)) {
      matchedSong = 'bolero-of-fire';
    }

    if (matchedSong) {
      this._recentNotes = [];
      this._queuedSongId = matchedSong;
      this._queuedTriggerButtonId = buttonId;
    }
  }

  _scheduleSong(songId) {
    this.stopSong();
    this._pendingSongTimer = setTimeout(() => {
      this._pendingSongTimer = null;
      if (songId === 'zeldas-lullaby') {
        this._playZeldasLullaby();
      } else if (songId === 'sarias-song') {
        this._playSariasSong();
      } else if (songId === 'eponas-song') {
        this._playEponasSong();
      } else if (songId === 'song-of-time') {
        this._playSongOfTime();
      } else if (songId === 'song-of-storms') {
        this._playSongOfStorms();
      } else if (songId === 'minuet-of-forest') {
        this._playMinuetOfForest();
      } else if (songId === 'suns-song') {
        this._playSunsSong();
      } else if (songId === 'prelude-of-light') {
        this._playPreludeOfLight();
      } else if (songId === 'bolero-of-fire') {
        this._playBoleroOfFire();
      }
    }, 120);
  }

  _scheduleHarpNote(audioContext, dest, midi, startTime, durationSec, gainLevel, sources) {
    const freq = midiToFreq(midi);
    const osc1 = audioContext.createOscillator();
    osc1.type = 'triangle';
    osc1.frequency.setValueAtTime(freq, startTime);

    const osc2 = audioContext.createOscillator();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(freq * 2, startTime);

    const filter = audioContext.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(Math.min(9000, freq * 5.5), startTime);
    filter.frequency.exponentialRampToValueAtTime(Math.max(500, freq * 1.8), startTime + durationSec);

    const g1 = audioContext.createGain();
    g1.gain.value = 0.72;
    const g2 = audioContext.createGain();
    g2.gain.value = 0.28;

    const env = audioContext.createGain();
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(gainLevel, startTime + 0.006);
    env.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec);

    osc1.connect(g1);
    osc2.connect(g2);
    g1.connect(filter);
    g2.connect(filter);
    filter.connect(env);
    env.connect(dest);

    osc1.start(startTime);
    osc2.start(startTime);
    osc1.stop(startTime + durationSec + 0.03);
    osc2.stop(startTime + durationSec + 0.03);
    sources.push(osc1, osc2);
  }

  _scheduleOcarinaThemeNote(audioContext, dest, midi, startTime, durationSec, sources) {
    const freq = midiToFreq(midi);
    const attack = Math.min(0.04, durationSec * 0.18);
    const release = Math.min(0.14, durationSec * 0.28);
    const endTime = startTime + durationSec;

    const env = audioContext.createGain();
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(0.32, startTime + attack);
    env.gain.setValueAtTime(0.30, Math.max(startTime + attack, endTime - release));
    env.gain.exponentialRampToValueAtTime(0.0001, endTime + 0.04);

    const bodyFilter = audioContext.createBiquadFilter();
    bodyFilter.type = 'lowpass';
    bodyFilter.frequency.setValueAtTime(Math.min(7500, freq * 3.8), startTime);
    bodyFilter.connect(env);
    env.connect(dest);

    const vibOsc = audioContext.createOscillator();
    vibOsc.type = 'sine';
    vibOsc.frequency.setValueAtTime(5.4, startTime);
    const vibGain = audioContext.createGain();
    vibGain.gain.setValueAtTime(0, startTime);
    if (durationSec > 0.45) {
      vibGain.gain.setValueAtTime(0, startTime + 0.16);
      vibGain.gain.linearRampToValueAtTime(14, Math.min(endTime, startTime + 0.5));
    }
    vibOsc.connect(vibGain);

    const osc1 = audioContext.createOscillator();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(freq * 0.995, startTime);
    osc1.frequency.exponentialRampToValueAtTime(freq, startTime + 0.025);
    const g1 = audioContext.createGain();
    g1.gain.value = 0.84;

    const osc2 = audioContext.createOscillator();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(freq * 2, startTime);
    const g2 = audioContext.createGain();
    g2.gain.value = 0.13;

    const osc3 = audioContext.createOscillator();
    osc3.type = 'sine';
    osc3.frequency.setValueAtTime(freq * 3, startTime);
    const g3 = audioContext.createGain();
    g3.gain.value = 0.03;

    vibGain.connect(osc1.detune);
    vibGain.connect(osc2.detune);
    vibGain.connect(osc3.detune);

    osc1.connect(g1);
    osc2.connect(g2);
    osc3.connect(g3);
    g1.connect(bodyFilter);
    g2.connect(bodyFilter);
    g3.connect(bodyFilter);

    this._triggerChiff(audioContext, dest, freq, startTime, 0.55);

    const stopAt = endTime + 0.06;
    osc1.start(startTime);
    osc2.start(startTime);
    osc3.start(startTime);
    vibOsc.start(startTime);
    osc1.stop(stopAt);
    osc2.stop(stopAt);
    osc3.stop(stopAt);
    vibOsc.stop(stopAt);
    sources.push(osc1, osc2, osc3, vibOsc);
  }

  async _playZeldasLullaby() {
    const audioContext = this.getAudioContext();
    if (!audioContext) return;
    if (audioContext.state === 'suspended') {
      try {
        await audioContext.resume();
      } catch (e) {
        return;
      }
    }

    const outputNode = this.getOutputNode
      ? await this.getOutputNode()
      : audioContext.destination;
    if (!outputNode) return;

    this.stopSong();
    this._stopVoice(0.08);
    this._heldNotes = [];

    if (typeof this.onSongTriggered === 'function') {
      this.onSongTriggered("Zelda's Lullaby");
    }

    const songGain = audioContext.createGain();
    songGain.gain.value = 1.0;
    songGain.connect(outputNode);

    const sources = [];
    const now = audioContext.currentTime + 0.03;

    // Iconic OoT song-confirmed crystalline chime arpeggio.
    const chimeNotes = [74, 78, 81, 86, 90, 93, 98];
    chimeNotes.forEach((m, i) => {
      this._scheduleHarpNote(audioContext, songGain, m, now + i * 0.055, 0.65, 0.16, sources);
    });

    const themeStart = now + 0.72;
    const beatSec = 60 / 116; // Gentle 3/4 waltz tempo

    // Schedule harp 3/4 waltz arpeggios.
    for (const barDef of ZELDAS_LULLABY_HARP) {
      const barStart = themeStart + barDef.bar * 3 * beatSec;
      const isFinalBar = barDef.bar === ZELDAS_LULLABY_HARP.length - 1;
      if (isFinalBar) {
        barDef.notes.forEach((m, idx) => {
          this._scheduleHarpNote(
            audioContext,
            songGain,
            m,
            barStart + idx * 0.16,
            3.0,
            idx === 0 ? 0.18 : 0.12,
            sources
          );
        });
      } else {
        // Beat 1: warm bass root + beat 2/3 rolled chord tones
        this._scheduleHarpNote(audioContext, songGain, barDef.notes[0], barStart, 2.2, 0.17, sources);
        this._scheduleHarpNote(audioContext, songGain, barDef.notes[1], barStart + 0.5 * beatSec, 1.5, 0.10, sources);
        this._scheduleHarpNote(audioContext, songGain, barDef.notes[2], barStart + 1.0 * beatSec, 1.4, 0.11, sources);
        this._scheduleHarpNote(audioContext, songGain, barDef.notes[3], barStart + 1.5 * beatSec, 1.3, 0.10, sources);
        this._scheduleHarpNote(audioContext, songGain, barDef.notes[4], barStart + 2.0 * beatSec, 1.2, 0.11, sources);
      }
    }

    // Schedule ocarina melody.
    for (const note of ZELDAS_LULLABY_MELODY) {
      this._scheduleOcarinaThemeNote(
        audioContext,
        songGain,
        note.midi,
        themeStart + note.start * beatSec,
        note.dur * beatSec,
        sources
      );
    }

    const totalSec = 0.72 + 22.0 * beatSec;
    const song = {
      audioContext,
      songGain,
      sources,
      cleanupTimer: setTimeout(() => {
        if (this._activeSong === song) {
          this._activeSong = null;
        }
        try { songGain.disconnect(); } catch (e) {}
      }, Math.ceil((totalSec + 0.6) * 1000)),
    };
    this._activeSong = song;
  }

  async _playSariasSong() {
    const audioContext = this.getAudioContext();
    if (!audioContext) return;
    if (audioContext.state === 'suspended') {
      try {
        await audioContext.resume();
      } catch (e) {
        return;
      }
    }

    const outputNode = this.getOutputNode
      ? await this.getOutputNode()
      : audioContext.destination;
    if (!outputNode) return;

    this.stopSong();
    this._stopVoice(0.08);
    this._heldNotes = [];

    if (typeof this.onSongTriggered === 'function') {
      this.onSongTriggered("Saria's Song");
    }

    const songGain = audioContext.createGain();
    songGain.gain.value = 1.0;
    songGain.connect(outputNode);

    const sources = [];
    const now = audioContext.currentTime + 0.03;

    // Iconic OoT song-confirmed crystalline chime arpeggio.
    const chimeNotes = [72, 76, 79, 84, 88, 91, 96];
    chimeNotes.forEach((m, i) => {
      this._scheduleHarpNote(audioContext, songGain, m, now + i * 0.055, 0.65, 0.16, sources);
    });

    const themeStart = now + 0.70;
    const beatSec = 60 / 138; // Playful Lost Woods tempo

    // Schedule bouncy 4/4 accompaniment.
    for (const barDef of SARIAS_SONG_CHORDS) {
      const barStart = themeStart + barDef.bar * 4 * beatSec;
      const isFinalBar = barDef.bar === SARIAS_SONG_CHORDS.length - 1;
      if (isFinalBar) {
        this._scheduleHarpNote(audioContext, songGain, barDef.bass, barStart + beatSec, 2.4, 0.17, sources);
        barDef.chord.forEach((m, idx) => {
          this._scheduleHarpNote(
            audioContext,
            songGain,
            m,
            barStart + beatSec + idx * 0.14,
            2.3,
            0.11,
            sources
          );
        });
      } else {
        // Bouncy oom-pah-oom-pah bass & chord pulses
        this._scheduleHarpNote(audioContext, songGain, barDef.bass, barStart, 0.45, 0.17, sources);
        barDef.chord.forEach((m) => {
          this._scheduleHarpNote(audioContext, songGain, m, barStart + 1.0 * beatSec, 0.35, 0.08, sources);
        });
        this._scheduleHarpNote(audioContext, songGain, barDef.bass, barStart + 2.0 * beatSec, 0.45, 0.16, sources);
        barDef.chord.forEach((m) => {
          this._scheduleHarpNote(audioContext, songGain, m, barStart + 3.0 * beatSec, 0.35, 0.08, sources);
        });
      }
    }

    // Schedule ocarina melody.
    for (const note of SARIAS_SONG_MELODY) {
      this._scheduleOcarinaThemeNote(
        audioContext,
        songGain,
        note.midi,
        themeStart + note.start * beatSec,
        note.dur * beatSec,
        sources
      );
    }

    const totalSec = 0.70 + 13.0 * beatSec;
    const song = {
      audioContext,
      songGain,
      sources,
      cleanupTimer: setTimeout(() => {
        if (this._activeSong === song) {
          this._activeSong = null;
        }
        try { songGain.disconnect(); } catch (e) {}
      }, Math.ceil((totalSec + 0.6) * 1000)),
    };
    this._activeSong = song;
  }

  async _playEponasSong() {
    const audioContext = this.getAudioContext();
    if (!audioContext) return;
    if (audioContext.state === 'suspended') {
      try {
        await audioContext.resume();
      } catch (e) {
        return;
      }
    }

    const outputNode = this.getOutputNode
      ? await this.getOutputNode()
      : audioContext.destination;
    if (!outputNode) return;

    this.stopSong();
    this._stopVoice(0.08);
    this._heldNotes = [];

    if (typeof this.onSongTriggered === 'function') {
      this.onSongTriggered("Epona's Song");
    }

    const songGain = audioContext.createGain();
    songGain.gain.value = 1.0;
    songGain.connect(outputNode);

    const sources = [];
    const now = audioContext.currentTime + 0.03;

    // Iconic OoT song-confirmed crystalline chime arpeggio.
    const chimeNotes = [74, 78, 81, 86, 90, 93, 98];
    chimeNotes.forEach((m, i) => {
      this._scheduleHarpNote(audioContext, songGain, m, now + i * 0.055, 0.65, 0.16, sources);
    });

    const themeStart = now + 0.72;
    const beatSec = 60 / 88; // Gentle Lon Lon Ranch waltz tempo

    // Schedule 3/4 waltz harp accompaniment (oom-pah-pah) resolving to 4/4 D roll.
    for (const barDef of EPONAS_SONG_CHORDS) {
      const barStart = themeStart + barDef.start * beatSec;
      if (barDef.finalRoll) {
        const rollNotes = [barDef.bass, ...barDef.chord];
        rollNotes.forEach((m, idx) => {
          this._scheduleHarpNote(
            audioContext,
            songGain,
            m,
            barStart + idx * 0.16,
            3.0,
            idx === 0 ? 0.18 : 0.12,
            sources
          );
        });
      } else {
        this._scheduleHarpNote(audioContext, songGain, barDef.bass, barStart, 1.8, 0.17, sources);
        barDef.chord.forEach((m) => {
          this._scheduleHarpNote(audioContext, songGain, m, barStart + 1.0 * beatSec, 0.9, 0.08, sources);
        });
        const beat3 = barDef.beat3Chord || barDef.chord;
        beat3.forEach((m) => {
          this._scheduleHarpNote(audioContext, songGain, m, barStart + 2.0 * beatSec, 0.9, 0.08, sources);
        });
      }
    }

    // Schedule ocarina melody.
    for (const note of EPONAS_SONG_MELODY) {
      this._scheduleOcarinaThemeNote(
        audioContext,
        songGain,
        note.midi,
        themeStart + note.start * beatSec,
        note.dur * beatSec,
        sources
      );
    }

    const totalSec = 0.72 + 13.8 * beatSec;
    const song = {
      audioContext,
      songGain,
      sources,
      cleanupTimer: setTimeout(() => {
        if (this._activeSong === song) {
          this._activeSong = null;
        }
        try { songGain.disconnect(); } catch (e) {}
      }, Math.ceil((totalSec + 0.6) * 1000)),
    };
    this._activeSong = song;
  }

  async _playSongOfTime() {
    const audioContext = this.getAudioContext();
    if (!audioContext) return;
    if (audioContext.state === 'suspended') {
      try {
        await audioContext.resume();
      } catch (e) {
        return;
      }
    }

    const outputNode = this.getOutputNode
      ? await this.getOutputNode()
      : audioContext.destination;
    if (!outputNode) return;

    this.stopSong();
    this._stopVoice(0.08);
    this._heldNotes = [];

    if (typeof this.onSongTriggered === 'function') {
      this.onSongTriggered('Song of Time');
    }

    const songGain = audioContext.createGain();
    songGain.gain.value = 1.0;
    songGain.connect(outputNode);

    const sources = [];
    const now = audioContext.currentTime + 0.03;

    // Iconic OoT song-confirmed crystalline chime arpeggio.
    const chimeNotes = [74, 77, 81, 86, 89, 93, 98];
    chimeNotes.forEach((m, i) => {
      this._scheduleHarpNote(audioContext, songGain, m, now + i * 0.055, 0.65, 0.16, sources);
    });

    const themeStart = now + 0.72;
    const beatSec = 60 / 108; // Solemn Temple of Time tempo

    // Schedule solemn Temple of Time harp accompaniment.
    for (const chordDef of SONG_OF_TIME_CHORDS) {
      const chordStart = themeStart + chordDef.start * beatSec;
      if (chordDef.finalRoll) {
        chordDef.notes.forEach((m, idx) => {
          this._scheduleHarpNote(
            audioContext,
            songGain,
            m,
            chordStart + idx * 0.16,
            3.2,
            idx === 0 ? 0.19 : 0.12,
            sources
          );
        });
      } else {
        chordDef.notes.forEach((m, idx) => {
          this._scheduleHarpNote(
            audioContext,
            songGain,
            m,
            chordStart + idx * 0.04,
            1.9,
            idx === 0 ? 0.16 : 0.09,
            sources
          );
        });
      }
    }

    // Schedule ocarina melody.
    for (const note of SONG_OF_TIME_MELODY) {
      this._scheduleOcarinaThemeNote(
        audioContext,
        songGain,
        note.midi,
        themeStart + note.start * beatSec,
        note.dur * beatSec,
        sources
      );
    }

    const totalSec = 0.72 + 19.5 * beatSec;
    const song = {
      audioContext,
      songGain,
      sources,
      cleanupTimer: setTimeout(() => {
        if (this._activeSong === song) {
          this._activeSong = null;
        }
        try { songGain.disconnect(); } catch (e) {}
      }, Math.ceil((totalSec + 0.6) * 1000)),
    };
    this._activeSong = song;
  }

  async _playSongOfStorms() {
    const audioContext = this.getAudioContext();
    if (!audioContext) return;
    if (audioContext.state === 'suspended') {
      try {
        await audioContext.resume();
      } catch (e) {
        return;
      }
    }

    const outputNode = this.getOutputNode
      ? await this.getOutputNode()
      : audioContext.destination;
    if (!outputNode) return;

    this.stopSong();
    this._stopVoice(0.08);
    this._heldNotes = [];

    if (typeof this.onSongTriggered === 'function') {
      this.onSongTriggered('Song of Storms');
    }

    const songGain = audioContext.createGain();
    songGain.gain.value = 1.0;
    songGain.connect(outputNode);

    const sources = [];
    const now = audioContext.currentTime + 0.03;

    // Iconic OoT song-confirmed crystalline chime arpeggio.
    const chimeNotes = [74, 77, 81, 86, 89, 93, 98];
    chimeNotes.forEach((m, i) => {
      this._scheduleHarpNote(audioContext, songGain, m, now + i * 0.055, 0.65, 0.16, sources);
    });

    const themeStart = now + 0.72;
    const beatSec = 60 / 156; // Brisk Windmill Hut 3/4 waltz tempo

    // Schedule 3/4 Windmill Hut oom-pah-pah accompaniment.
    for (const barDef of SONG_OF_STORMS_CHORDS) {
      const barStart = themeStart + barDef.bar * 3 * beatSec;
      if (barDef.finalRoll) {
        const rollStart = barStart + beatSec; // Roll begins on A5 (beat 2 of bar 4)
        const rollNotes = [barDef.bass, ...barDef.chord];
        rollNotes.forEach((m, idx) => {
          this._scheduleHarpNote(
            audioContext,
            songGain,
            m,
            rollStart + idx * 0.14,
            2.4,
            idx === 0 ? 0.19 : 0.12,
            sources
          );
        });
      } else {
        this._scheduleHarpNote(audioContext, songGain, barDef.bass, barStart, 0.9, 0.17, sources);
        barDef.chord.forEach((m) => {
          this._scheduleHarpNote(audioContext, songGain, m, barStart + 1.0 * beatSec, 0.45, 0.08, sources);
          this._scheduleHarpNote(audioContext, songGain, m, barStart + 2.0 * beatSec, 0.45, 0.07, sources);
        });
      }
    }

    // Schedule ocarina melody.
    for (const note of SONG_OF_STORMS_MELODY) {
      this._scheduleOcarinaThemeNote(
        audioContext,
        songGain,
        note.midi,
        themeStart + note.start * beatSec,
        note.dur * beatSec,
        sources
      );
    }

    const totalSec = 0.72 + 13.5 * beatSec;
    const song = {
      audioContext,
      songGain,
      sources,
      cleanupTimer: setTimeout(() => {
        if (this._activeSong === song) {
          this._activeSong = null;
        }
        try { songGain.disconnect(); } catch (e) {}
      }, Math.ceil((totalSec + 0.6) * 1000)),
    };
    this._activeSong = song;
  }

  async _playMinuetOfForest() {
    const audioContext = this.getAudioContext();
    if (!audioContext) return;
    if (audioContext.state === 'suspended') {
      try {
        await audioContext.resume();
      } catch (e) {
        return;
      }
    }

    const outputNode = this.getOutputNode
      ? await this.getOutputNode()
      : audioContext.destination;
    if (!outputNode) return;

    this.stopSong();
    this._stopVoice(0.08);
    this._heldNotes = [];

    if (typeof this.onSongTriggered === 'function') {
      this.onSongTriggered('Minuet of Forest');
    }

    const songGain = audioContext.createGain();
    songGain.gain.value = 1.0;
    songGain.connect(outputNode);

    const sources = [];
    const now = audioContext.currentTime + 0.03;

    // Iconic OoT song-confirmed crystalline chime arpeggio.
    const chimeNotes = [74, 78, 81, 86, 90, 93, 98];
    chimeNotes.forEach((m, i) => {
      this._scheduleHarpNote(audioContext, songGain, m, now + i * 0.055, 0.65, 0.16, sources);
    });

    const themeStart = now + 0.72;
    const beatSec = 60 / 85; // Andante ♩ = 85

    // Schedule 3/4 minuet accompaniment (bass on beat 1, staccato chords on beats 2 & 3).
    for (const barDef of MINUET_OF_FOREST_HARP) {
      const barStart = themeStart + barDef.bar * 3 * beatSec;
      if (barDef.finalRoll) {
        this._scheduleHarpNote(audioContext, songGain, barDef.bass, barStart, 3.6, 0.18, sources);
        if (barDef.bassFifth) {
          this._scheduleHarpNote(audioContext, songGain, barDef.bassFifth, barStart, 3.6, 0.14, sources);
        }
        const arpStart = barStart + 1.0 * beatSec; // Beat 2 of bar 7
        (barDef.arp || []).forEach((m, idx) => {
          const isLast = idx === barDef.arp.length - 1;
          this._scheduleHarpNote(
            audioContext,
            songGain,
            m,
            arpStart + idx * (0.5 * beatSec),
            isLast ? 2.4 : 1.4,
            isLast ? 0.15 : 0.12,
            sources
          );
        });
      } else {
        this._scheduleHarpNote(audioContext, songGain, barDef.bass, barStart, 1.4, 0.17, sources);
        barDef.chord.forEach((m) => {
          this._scheduleHarpNote(audioContext, songGain, m, barStart + 1.0 * beatSec, 0.45, 0.08, sources);
          this._scheduleHarpNote(audioContext, songGain, m, barStart + 2.0 * beatSec, 0.45, 0.075, sources);
        });
      }
    }

    // Schedule ocarina melody.
    for (const note of MINUET_OF_FOREST_MELODY) {
      this._scheduleOcarinaThemeNote(
        audioContext,
        songGain,
        note.midi,
        themeStart + note.start * beatSec,
        note.dur * beatSec,
        sources
      );
    }

    const totalSec = 0.72 + 23.5 * beatSec;
    const song = {
      audioContext,
      songGain,
      sources,
      cleanupTimer: setTimeout(() => {
        if (this._activeSong === song) {
          this._activeSong = null;
        }
        try { songGain.disconnect(); } catch (e) {}
      }, Math.ceil((totalSec + 0.6) * 1000)),
    };
    this._activeSong = song;
  }

  async _playSunsSong() {
    const audioContext = this.getAudioContext();
    if (!audioContext) return;
    if (audioContext.state === 'suspended') {
      try {
        await audioContext.resume();
      } catch (e) {
        return;
      }
    }

    const outputNode = this.getOutputNode
      ? await this.getOutputNode()
      : audioContext.destination;
    if (!outputNode) return;

    this.stopSong();
    this._stopVoice(0.08);
    this._heldNotes = [];

    if (typeof this.onSongTriggered === 'function') {
      this.onSongTriggered("Sun's Song");
    }

    const songGain = audioContext.createGain();
    songGain.gain.value = 1.0;
    songGain.connect(outputNode);

    const sources = [];
    const now = audioContext.currentTime + 0.03;

    // Iconic OoT song-confirmed crystalline chime arpeggio.
    const chimeNotes = [74, 77, 81, 86, 89, 93, 98];
    chimeNotes.forEach((m, i) => {
      this._scheduleHarpNote(audioContext, songGain, m, now + i * 0.055, 0.65, 0.16, sources);
    });

    const themeStart = now + 0.72;
    const beatSec = 60 / 108; // 4/4 tempo matching the 16th-note bird call & G6 shimmer

    // Schedule bird-call ocarina melody & ascending run (Bar 1).
    for (const note of SUNS_SONG_MELODY) {
      this._scheduleOcarinaThemeNote(
        audioContext,
        songGain,
        note.midi,
        themeStart + note.start * beatSec,
        note.dur * beatSec,
        sources
      );
    }

    // Schedule Bar 2 shimmering 16th-note G6 pulses fading from mf -> ppp.
    const shimmerCount = 16;
    for (let i = 0; i < shimmerCount; i++) {
      const t = themeStart + (4.0 + i * 0.25) * beatSec;
      const fade = Math.pow(1 - i / shimmerCount, 1.5);
      const level = 0.02 + 0.16 * fade;
      this._scheduleHarpNote(audioContext, songGain, 91, t, 0.28 * beatSec, level, sources);
    }

    // Schedule Bar 2 LH bass line (G2+G3, D3, D4-B3).
    for (const b of SUNS_SONG_BASS) {
      this._scheduleHarpNote(
        audioContext,
        songGain,
        b.midi,
        themeStart + b.start * beatSec,
        b.dur * beatSec,
        b.gain,
        sources
      );
    }

    const totalSec = 0.72 + 9.2 * beatSec;
    const song = {
      audioContext,
      songGain,
      sources,
      cleanupTimer: setTimeout(() => {
        if (this._activeSong === song) {
          this._activeSong = null;
        }
        try { songGain.disconnect(); } catch (e) {}
      }, Math.ceil((totalSec + 0.6) * 1000)),
    };
    this._activeSong = song;
  }

  _scheduleGlockNote(audioContext, dest, midi, startTime, durationSec, gainLevel, sources) {
    const freq = midiToFreq(midi);
    const osc1 = audioContext.createOscillator();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(freq, startTime);

    const osc2 = audioContext.createOscillator();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(freq * 2.756, startTime); // subtle bell overtone

    const g2 = audioContext.createGain();
    g2.gain.setValueAtTime(0.14, startTime);
    g2.gain.exponentialRampToValueAtTime(0.0001, startTime + Math.min(0.12, durationSec));

    const env = audioContext.createGain();
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(gainLevel, startTime + 0.003);
    env.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec);

    osc1.connect(env);
    osc2.connect(g2);
    g2.connect(env);
    env.connect(dest);

    osc1.start(startTime);
    osc2.start(startTime);
    osc1.stop(startTime + durationSec + 0.02);
    osc2.stop(startTime + durationSec + 0.02);
    sources.push(osc1, osc2);
  }

  _scheduleViolinPadNote(audioContext, dest, midi, startTime, durationSec, gainLevel, sources) {
    const freq = midiToFreq(midi);
    const attack = Math.min(0.35, durationSec * 0.25);
    const release = Math.min(0.45, durationSec * 0.3);
    const endTime = startTime + durationSec;

    const osc1 = audioContext.createOscillator();
    osc1.type = 'sawtooth';
    osc1.frequency.setValueAtTime(freq, startTime);
    osc1.detune.setValueAtTime(-4, startTime);

    const osc2 = audioContext.createOscillator();
    osc2.type = 'sawtooth';
    osc2.frequency.setValueAtTime(freq, startTime);
    osc2.detune.setValueAtTime(4, startTime);

    const filter = audioContext.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(Math.min(1800, freq * 3.5), startTime);
    filter.Q.value = 0.6;

    const env = audioContext.createGain();
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(gainLevel, startTime + attack);
    env.gain.setValueAtTime(gainLevel * 0.9, Math.max(startTime + attack, endTime - release));
    env.gain.exponentialRampToValueAtTime(0.0001, endTime + 0.08);

    osc1.connect(filter);
    osc2.connect(filter);
    filter.connect(env);
    env.connect(dest);

    osc1.start(startTime);
    osc2.start(startTime);
    osc1.stop(endTime + 0.1);
    osc2.stop(endTime + 0.1);
    sources.push(osc1, osc2);
  }

  async _playPreludeOfLight() {
    const audioContext = this.getAudioContext();
    if (!audioContext) return;
    if (audioContext.state === 'suspended') {
      try {
        await audioContext.resume();
      } catch (e) {
        return;
      }
    }

    const outputNode = this.getOutputNode
      ? await this.getOutputNode()
      : audioContext.destination;
    if (!outputNode) return;

    this.stopSong();
    this._stopVoice(0.08);
    this._heldNotes = [];

    if (typeof this.onSongTriggered === 'function') {
      this.onSongTriggered('Prelude of Light');
    }

    const songGain = audioContext.createGain();
    songGain.gain.value = 1.0;
    songGain.connect(outputNode);

    const sources = [];
    const now = audioContext.currentTime + 0.03;

    // Iconic OoT song-confirmed crystalline chime arpeggio.
    const chimeNotes = [74, 78, 81, 86, 90, 93, 98];
    chimeNotes.forEach((m, i) => {
      this._scheduleHarpNote(audioContext, songGain, m, now + i * 0.055, 0.65, 0.16, sources);
    });

    const themeStart = now + 0.72;
    const beatSec = 60 / 108; // 4/4 graceful Temple of Time prelude

    // Glockenspiel pp repeating eighth-note pulse on D5 across bars 1-8 (with rit. in bar 8).
    let glockTime = themeStart;
    for (let i = 0; i < 63; i++) {
      const bar = Math.floor(i / 8);
      const stepFactor = bar === 7 ? 1 + (i - 56) * 0.07 : 1;
      const level = bar === 7 ? 0.045 * (1 - (i - 56) / 10) : 0.045;
      this._scheduleGlockNote(audioContext, songGain, 74, glockTime, 0.42, level, sources);
      glockTime += 0.5 * beatSec * stepFactor;
    }

    // Violins mp warm sustained bass notes (A3 -> B3 -> A3 -> B3 -> D4 -> D4 -> C#4).
    for (const v of PRELUDE_OF_LIGHT_VIOLINS) {
      this._scheduleViolinPadNote(
        audioContext,
        songGain,
        v.midi,
        themeStart + v.start * beatSec,
        v.dur * beatSec,
        0.09,
        sources
      );
    }

    // Harp opening motif in Bar 1.
    for (const h of PRELUDE_OF_LIGHT_HARP_OPENING) {
      this._scheduleHarpNote(
        audioContext,
        songGain,
        h.midi,
        themeStart + h.start * beatSec,
        h.dur * beatSec,
        0.18,
        sources
      );
    }

    // Ocarina echo in Bars 3-4 holding the tied D6.
    for (const note of PRELUDE_OF_LIGHT_OCARINA) {
      this._scheduleOcarinaThemeNote(
        audioContext,
        songGain,
        note.midi,
        themeStart + note.start * beatSec,
        note.dur * beatSec,
        sources
      );
    }

    // Harp ascending D-major flourish in Bars 7-8 + rolled final chord.
    for (const h of PRELUDE_OF_LIGHT_HARP_FINALE) {
      this._scheduleHarpNote(
        audioContext,
        songGain,
        h.midi,
        themeStart + h.start * beatSec,
        1.6,
        0.15,
        sources
      );
    }
    const finalChordStart = themeStart + 30.5 * beatSec;
    PRELUDE_OF_LIGHT_FINAL_CHORD.forEach((m, idx) => {
      this._scheduleHarpNote(
        audioContext,
        songGain,
        m,
        finalChordStart + idx * 0.14,
        3.2,
        idx === 0 ? 0.17 : 0.12,
        sources
      );
    });

    const totalSec = 0.72 + 34.5 * beatSec;
    const song = {
      audioContext,
      songGain,
      sources,
      cleanupTimer: setTimeout(() => {
        if (this._activeSong === song) {
          this._activeSong = null;
        }
        try { songGain.disconnect(); } catch (e) {}
      }, Math.ceil((totalSec + 0.6) * 1000)),
    };
    this._activeSong = song;
  }

  _scheduleSnareHit(audioContext, dest, startTime, accent, sources) {
    const noise = audioContext.createBufferSource();
    noise.buffer = this._getNoiseBuffer(audioContext);
    noise.loop = true;

    const hp = audioContext.createBiquadFilter();
    hp.type = 'bandpass';
    hp.frequency.setValueAtTime(2400, startTime);
    hp.Q.value = 0.9;

    const noiseEnv = audioContext.createGain();
    noiseEnv.gain.setValueAtTime(0.0001, startTime);
    noiseEnv.gain.linearRampToValueAtTime(0.14 * accent, startTime + 0.002);
    noiseEnv.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.06);

    noise.connect(hp);
    hp.connect(noiseEnv);
    noiseEnv.connect(dest);
    noise.start(startTime, Math.random() * 1.5);
    noise.stop(startTime + 0.065);

    const body = audioContext.createOscillator();
    body.type = 'triangle';
    body.frequency.setValueAtTime(220, startTime);
    body.frequency.exponentialRampToValueAtTime(140, startTime + 0.035);

    const bodyEnv = audioContext.createGain();
    bodyEnv.gain.setValueAtTime(0.0001, startTime);
    bodyEnv.gain.linearRampToValueAtTime(0.10 * accent, startTime + 0.002);
    bodyEnv.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.04);

    body.connect(bodyEnv);
    bodyEnv.connect(dest);
    body.start(startTime);
    body.stop(startTime + 0.045);

    sources.push(noise, body);
  }

  _schedulePizzNote(audioContext, dest, midi, startTime, gainLevel, sources) {
    const freq = midiToFreq(midi);
    const osc = audioContext.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq, startTime);

    const filter = audioContext.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(Math.min(1800, freq * 6), startTime);
    filter.frequency.exponentialRampToValueAtTime(Math.max(180, freq * 1.6), startTime + 0.28);

    const env = audioContext.createGain();
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(gainLevel, startTime + 0.005);
    env.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.34);

    osc.connect(filter);
    filter.connect(env);
    env.connect(dest);
    osc.start(startTime);
    osc.stop(startTime + 0.36);
    sources.push(osc);
  }

  async _playBoleroOfFire() {
    const audioContext = this.getAudioContext();
    if (!audioContext) return;
    if (audioContext.state === 'suspended') {
      try {
        await audioContext.resume();
      } catch (e) {
        return;
      }
    }

    const outputNode = this.getOutputNode
      ? await this.getOutputNode()
      : audioContext.destination;
    if (!outputNode) return;

    this.stopSong();
    this._stopVoice(0.08);
    this._heldNotes = [];

    if (typeof this.onSongTriggered === 'function') {
      this.onSongTriggered('Bolero of Fire');
    }

    const songGain = audioContext.createGain();
    songGain.gain.value = 1.0;
    songGain.connect(outputNode);

    const sources = [];
    const now = audioContext.currentTime + 0.03;

    // Iconic OoT song-confirmed crystalline chime arpeggio.
    const chimeNotes = [74, 77, 81, 86, 89, 93, 98];
    chimeNotes.forEach((m, i) => {
      this._scheduleHarpNote(audioContext, songGain, m, now + i * 0.055, 0.65, 0.16, sources);
    });

    const themeStart = now + 0.72;
    const beatSec = 60 / 120; // ♩ = 120, 3/4 Bolero

    // Concert Snare Drum ostinato across bars 1-8.
    for (let bar = 0; bar < 8; bar++) {
      const barStart = themeStart + bar * 3 * beatSec;
      const isOdd = bar % 2 === 0;
      const isRollBar = bar === 3 || bar === 7;
      if (isOdd) {
        // Quarter, triplet, 2 eighths
        this._scheduleSnareHit(audioContext, songGain, barStart, 1.0, sources);
        this._scheduleSnareHit(audioContext, songGain, barStart + 1.0 * beatSec, 0.6, sources);
        this._scheduleSnareHit(audioContext, songGain, barStart + (1 + 1 / 3) * beatSec, 0.55, sources);
        this._scheduleSnareHit(audioContext, songGain, barStart + (1 + 2 / 3) * beatSec, 0.6, sources);
        this._scheduleSnareHit(audioContext, songGain, barStart + 2.0 * beatSec, 0.85, sources);
        this._scheduleSnareHit(audioContext, songGain, barStart + 2.5 * beatSec, 0.7, sources);
      } else if (isRollBar) {
        // Three triplets across all 3 beats
        for (let b = 0; b < 3; b++) {
          for (let t = 0; t < 3; t++) {
            const accent = t === 0 ? 0.85 : 0.55;
            this._scheduleSnareHit(audioContext, songGain, barStart + (b + t / 3) * beatSec, accent, sources);
          }
        }
      } else {
        // Triplet, 2 eighths, quarter
        this._scheduleSnareHit(audioContext, songGain, barStart, 0.85, sources);
        this._scheduleSnareHit(audioContext, songGain, barStart + (1 / 3) * beatSec, 0.55, sources);
        this._scheduleSnareHit(audioContext, songGain, barStart + (2 / 3) * beatSec, 0.6, sources);
        this._scheduleSnareHit(audioContext, songGain, barStart + 1.0 * beatSec, 0.9, sources);
        this._scheduleSnareHit(audioContext, songGain, barStart + 1.5 * beatSec, 0.7, sources);
        this._scheduleSnareHit(audioContext, songGain, barStart + 2.0 * beatSec, 0.95, sources);
      }
    }

    // Pizzicato Violoncellos (every 2 bars: D2+A2 on beat 1, D3+A3 on beat 3, A2+F3 on bar+1 beat 2).
    for (let pair = 0; pair < 4; pair++) {
      const pStart = themeStart + pair * 6 * beatSec;
      this._schedulePizzNote(audioContext, songGain, 38, pStart, 0.24, sources); // D2
      this._schedulePizzNote(audioContext, songGain, 45, pStart, 0.18, sources); // A2
      this._schedulePizzNote(audioContext, songGain, 50, pStart + 2.0 * beatSec, 0.20, sources); // D3
      this._schedulePizzNote(audioContext, songGain, 57, pStart + 2.0 * beatSec, 0.16, sources); // A3
      this._schedulePizzNote(audioContext, songGain, 45, pStart + 4.0 * beatSec, 0.20, sources); // A2
      this._schedulePizzNote(audioContext, songGain, 53, pStart + 4.0 * beatSec, 0.16, sources); // F3
    }

    // Bars 1-2: Harp solo motif.
    BOLERO_MOTIF_LOW.forEach((m, i) => {
      this._scheduleHarpNote(audioContext, songGain, m, themeStart + i * 0.5 * beatSec, 0.55, 0.20, sources);
    });

    // Bars 3-4: Ocarina solo echo (octave up).
    BOLERO_MOTIF_HIGH.forEach((m, i) => {
      this._scheduleOcarinaThemeNote(
        audioContext,
        songGain,
        m,
        themeStart + (6.0 + i * 0.5) * beatSec,
        0.46 * beatSec,
        sources
      );
    });

    // Bars 5-6: Ocarina + Harp + Strings unison build.
    BOLERO_MOTIF_HIGH.forEach((m, i) => {
      this._scheduleOcarinaThemeNote(
        audioContext,
        songGain,
        m,
        themeStart + (12.0 + i * 0.5) * beatSec,
        0.46 * beatSec,
        sources
      );
    });
    BOLERO_MOTIF_LOW.forEach((m, i) => {
      const t = themeStart + (12.0 + i * 0.5) * beatSec;
      this._scheduleHarpNote(audioContext, songGain, m, t, 0.55, 0.17, sources);
      this._scheduleViolinPadNote(audioContext, songGain, m, t, 0.45 * beatSec, 0.08, sources);
    });

    // Bars 7-8: Harp + Strings rising phrase (G4 E4 G4 E4 C5 A4 | C5 A4 E5 D5 E5 D5).
    BOLERO_BARS_7_8.forEach((m, i) => {
      const t = themeStart + (18.0 + i * 0.5) * beatSec;
      this._scheduleHarpNote(audioContext, songGain, m, t, 0.55, 0.18, sources);
      this._scheduleViolinPadNote(audioContext, songGain, m, t, 0.45 * beatSec, 0.09, sources);
    });

    // Bar 9 (beats 24-27): A5 E5 A5 E5 G5 Eb5 + snare + pizzicato cello.
    const bar9Start = themeStart + 24.0 * beatSec;
    this._scheduleSnareHit(audioContext, songGain, bar9Start, 1.0, sources);
    this._scheduleSnareHit(audioContext, songGain, bar9Start + 1.0 * beatSec, 0.65, sources);
    this._scheduleSnareHit(audioContext, songGain, bar9Start + (1 + 1 / 3) * beatSec, 0.6, sources);
    this._scheduleSnareHit(audioContext, songGain, bar9Start + (1 + 2 / 3) * beatSec, 0.65, sources);
    this._scheduleSnareHit(audioContext, songGain, bar9Start + 2.0 * beatSec, 0.9, sources);
    this._schedulePizzNote(audioContext, songGain, 38, bar9Start, 0.24, sources);
    this._schedulePizzNote(audioContext, songGain, 45, bar9Start, 0.18, sources);
    this._schedulePizzNote(audioContext, songGain, 50, bar9Start + 2.0 * beatSec, 0.20, sources);
    this._schedulePizzNote(audioContext, songGain, 57, bar9Start + 2.0 * beatSec, 0.16, sources);
    BOLERO_BAR_9.forEach((m, i) => {
      const t = bar9Start + i * 0.5 * beatSec;
      this._scheduleHarpNote(audioContext, songGain, m, t, 0.55, 0.19, sources);
      this._scheduleViolinPadNote(audioContext, songGain, m, t, 0.45 * beatSec, 0.10, sources);
    });

    // Bar 10 (beats 27-30, rit. from beat 2): G5 Eb5 F5 A4 F4 E4.
    const bar10Start = themeStart + 27.0 * beatSec;
    const bar10Times = [0.0, 0.5, 1.0, 1.56, 2.18, 2.86];
    this._scheduleSnareHit(audioContext, songGain, bar10Start, 0.9, sources);
    this._scheduleSnareHit(audioContext, songGain, bar10Start + (1 / 3) * beatSec, 0.6, sources);
    this._scheduleSnareHit(audioContext, songGain, bar10Start + (2 / 3) * beatSec, 0.65, sources);
    this._scheduleSnareHit(audioContext, songGain, bar10Start + 1.0 * beatSec, 0.95, sources);
    this._scheduleSnareHit(audioContext, songGain, bar10Start + 2.18 * beatSec, 0.95, sources);
    this._schedulePizzNote(audioContext, songGain, 45, bar10Start + 1.0 * beatSec, 0.22, sources);
    this._schedulePizzNote(audioContext, songGain, 53, bar10Start + 1.0 * beatSec, 0.18, sources);
    BOLERO_BAR_10.forEach((m, i) => {
      const t = bar10Start + bar10Times[i] * beatSec;
      const dur = (i < 5 ? bar10Times[i + 1] - bar10Times[i] : 0.72) * beatSec;
      this._scheduleHarpNote(audioContext, songGain, m, t, Math.max(0.5, dur * 1.1), 0.19, sources);
      this._scheduleViolinPadNote(audioContext, songGain, m, t, dur * 0.95, 0.10, sources);
    });

    // Bar 11: Final D-major Picardie resolution — snare hit, sustained D3/A3/D4 strings, sweeping D-major harp flourish.
    const bar11Start = bar10Start + 3.6 * beatSec;
    this._scheduleSnareHit(audioContext, songGain, bar11Start, 1.0, sources);
    this._scheduleViolinPadNote(audioContext, songGain, 50, bar11Start, 3.6 * beatSec, 0.12, sources); // D3
    this._scheduleViolinPadNote(audioContext, songGain, 57, bar11Start, 3.6 * beatSec, 0.10, sources); // A3
    this._scheduleViolinPadNote(audioContext, songGain, 62, bar11Start, 3.6 * beatSec, 0.11, sources); // D4
    BOLERO_FINALE_ARP.forEach((n, idx) => {
      const isLast = idx === BOLERO_FINALE_ARP.length - 1;
      this._scheduleHarpNote(
        audioContext,
        songGain,
        n.midi,
        bar11Start + n.offset * beatSec * 1.1,
        isLast ? 2.6 : 1.5,
        isLast ? 0.18 : 0.14,
        sources
      );
    });

    const totalSec = (bar11Start - now) + 4.8 * beatSec;
    const song = {
      audioContext,
      songGain,
      sources,
      cleanupTimer: setTimeout(() => {
        if (this._activeSong === song) {
          this._activeSong = null;
        }
        try { songGain.disconnect(); } catch (e) {}
      }, Math.ceil((totalSec + 0.6) * 1000)),
    };
    this._activeSong = song;
  }

  /**
   * Stop any currently playing Easter egg song.
   */
  stopSong() {
    this._queuedSongId = null;
    this._queuedTriggerButtonId = null;
    if (this._pendingSongTimer !== null) {
      clearTimeout(this._pendingSongTimer);
      this._pendingSongTimer = null;
    }
    const song = this._activeSong;
    if (!song) return;
    this._activeSong = null;
    clearTimeout(song.cleanupTimer);
    const { audioContext, songGain, sources } = song;
    const now = audioContext.currentTime;
    try {
      songGain.gain.cancelScheduledValues(now);
      songGain.gain.setValueAtTime(Math.max(0.0001, songGain.gain.value), now);
      songGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.08);
    } catch (e) {}
    for (const src of sources) {
      try { src.stop(now + 0.1); } catch (e) {}
    }
    setTimeout(() => {
      try { songGain.disconnect(); } catch (e) {}
    }, 140);
  }

  /**
   * Press an ocarina button (monophonic with last-note priority).
   * @param {string} id - Button identifier (e.g. 'buttonL1').
   * @param {number} midi - MIDI note number.
   */
  pressNote(id, midi) {
    if (this._activeSong || this._pendingSongTimer !== null || this._queuedSongId) {
      this.stopSong();
    }
    this._heldNotes = this._heldNotes.filter((n) => n.id !== id);
    this._heldNotes.push({ id, midi });

    if (this._voice && !this._voice.released) {
      this._glideVoiceTo(midi);
    } else {
      this._startVoice(midi);
    }

    this._recordNoteAndCheckSongs(midi, id);
  }

  /**
   * Release an ocarina button; falls back to a still-held button if any.
   * @param {string} id
   */
  releaseNote(id) {
    const prevLen = this._heldNotes.length;
    this._heldNotes = this._heldNotes.filter((n) => n.id !== id);
    if (this._heldNotes.length === prevLen) return;

    if (this._queuedSongId && id === this._queuedTriggerButtonId) {
      const songId = this._queuedSongId;
      this._queuedSongId = null;
      this._queuedTriggerButtonId = null;
      this._heldNotes = [];
      this._stopVoice();
      this._scheduleSong(songId);
      return;
    }

    if (this._heldNotes.length === 0) {
      this._stopVoice();
    } else {
      const top = this._heldNotes[this._heldNotes.length - 1];
      if (top.midi !== this._currentMidi) {
        if (this._voice && !this._voice.released) {
          this._glideVoiceTo(top.midi);
        } else {
          this._startVoice(top.midi);
        }
      }
    }
  }

  /**
   * Immediately release all held notes and stop any active song playback.
   */
  stopAll() {
    this.stopSong();
    this._heldNotes = [];
    this._recentNotes = [];
    this._stopVoice(0.05);
  }
}
