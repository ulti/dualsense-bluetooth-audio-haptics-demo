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
  { midi: 86, start: 18, dur: 2.95 }, // D6
];

// Canonical C-Lydian pedal-bass & chromatic walkdown 3/4 waltz harp accompaniment
// (Cmaj7 -> D/C -> Cmaj7 -> D/C -> Bm7 -> Bbdim7 -> Am7/Am11).
const ZELDAS_LULLABY_HARP = [
  { bar: 0, notes: [48, 55, 59, 64, 67] },         // Bar 1: Cmaj7
  { bar: 1, notes: [48, 57, 62, 66, 69] },         // Bar 2: D/C
  { bar: 2, notes: [48, 55, 59, 64, 67] },         // Bar 3: Cmaj7
  { bar: 3, notes: [48, 57, 62, 66, 69] },         // Bar 4: D/C
  { bar: 4, notes: [47, 54, 57, 62, 66] },         // Bar 5: Bm7
  { bar: 5, notes: [46, 52, 55, 61, 67] },         // Bar 6: Bbdim7
  { bar: 6, notes: [45, 52, 55, 60, 64, 67, 72] }, // Bar 7: Am7/Am11 resolving roll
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
// Strict 3/4 throughout: D(0.5) B(0.5) A(2) | D(0.5) B(0.5) A(2) | D(0.5) B(0.5) A(1) B(1) | A(3)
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
  // Bar 4 (3/4): A(dotted half)
  { midi: 81, start: 9.0, dur: 2.9 },  // A5
];

// Gentle 3/4 Lon Lon Ranch waltz accompaniment resolving into 3/4 D major roll.
const EPONAS_SONG_CHORDS = [
  { start: 0, bass: 55, chord: [62, 67, 71] },                               // Bar 1: G major
  { start: 3, bass: 50, chord: [57, 62, 66] },                               // Bar 2: D major
  { start: 6, bass: 55, chord: [62, 67, 71], beat3Chord: [57, 61, 64, 69] }, // Bar 3: G -> A major (with C#4)
  { start: 9, bass: 50, chord: [57, 62, 66, 69, 74, 78], finalRoll: true },  // Bar 4: D major slow roll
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
  // Bar 4: E6(½) C6(½) A5(2)
  { midi: 88, start: 9.0, dur: 0.45 },  // E6
  { midi: 84, start: 9.5, dur: 0.45 },  // C6
  { midi: 81, start: 10.0, dur: 1.95 }, // A5
];

// Brisk canonical 3/4 Windmill Hut Dorian ostinato (Dm -> Em -> F -> Em).
const SONG_OF_STORMS_CHORDS = [
  { bar: 0, bass: 50, chord: [57, 62, 65] }, // Bar 1: Dm
  { bar: 1, bass: 52, chord: [59, 64, 67] }, // Bar 2: Em (Dorian B-natural)
  { bar: 2, bass: 53, chord: [60, 65, 69] }, // Bar 3: F major
  { bar: 3, bass: 52, chord: [59, 64, 67] }, // Bar 4: Em
];

// Minuet of Forest: D5 -> D6 -> B5 -> A5 -> B5 -> A5 (L1 -> Triangle -> Square -> Circle -> Square -> Circle)
// 3/4 (♩ = 100), E minor / E Dorian resolving to E major Picardy third.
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
  // Bar 6: G5(¼) A5(¼) G5(½) F#5(2)
  { midi: 79, start: 15.0, dur: 0.23 },  // G5
  { midi: 81, start: 15.25, dur: 0.23 }, // A5
  { midi: 79, start: 15.5, dur: 0.45 },  // G5
  { midi: 78, start: 16.0, dur: 1.9 },   // F#5
  // Bar 7: E5 dotted half held over the ascending E-major Picardy harp arpeggio
  { midi: 76, start: 18.0, dur: 2.95 },  // E5
];

// Canonical 3/4 E-Dorian minuet accompaniment (E5 -> A -> E5 -> A -> C -> D -> E major Picardy arpeggio).
const MINUET_OF_FOREST_HARP = [
  { bar: 0, bass: 40, chord: [59, 64, 71] },                                           // Bar 1: E5 / Em
  { bar: 1, bass: 45, chord: [57, 61, 64] },                                           // Bar 2: A major
  { bar: 2, bass: 40, chord: [59, 64, 71] },                                           // Bar 3: E5 / Em
  { bar: 3, bass: 45, chord: [57, 61, 64] },                                           // Bar 4: A major
  { bar: 4, bass: 48, chord: [55, 60, 64] },                                           // Bar 5: C major
  { bar: 5, bass: 50, chord: [57, 62, 66] },                                           // Bar 6: D major (supports F#5)
  { bar: 6, bass: 40, bassFifth: 47, arp: [64, 68, 71, 76, 80, 83, 88], finalRoll: true }, // Bar 7-8: E major arpeggio
];

// Sun's Song: A5 -> F5 -> D6 x2 (Circle -> R1 -> Triangle x2)
// 4/4 (♩ = 120):
// A(1/16) F(1/16) D6(1/8) [rest] A(1/16) F(1/16) D6(1/8) [rest]
// Beat 4: 16th rest + four 32nd notes B5-C6-D6-E6 + 16th F6 -> 16 repeated 16th-note G6 pulses fading mf -> ppp.
const SUNS_SONG_PATTERN = [81, 77, 86, 81, 77, 86];
const SUNS_SONG_MELODY = [
  // Bird call 1 (beat 1): A5(1/16) F5(1/16) D6(staccato 1/8)
  { midi: 81, start: 0.0, dur: 0.22 },    // A5
  { midi: 77, start: 0.25, dur: 0.22 },   // F5
  { midi: 86, start: 0.5, dur: 0.34 },    // D6
  // Bird call 2 (beat 2.5): A5(1/16) F5(1/16) D6(staccato 1/8)
  { midi: 81, start: 1.5, dur: 0.22 },    // A5
  { midi: 77, start: 1.75, dur: 0.22 },   // F5
  { midi: 86, start: 2.0, dur: 0.34 },    // D6
  // Beat 4: canonical stepwise 32nd-note ascending run B5-C6-D6-E6 + 16th F6 into Bar 2
  { midi: 83, start: 3.25, dur: 0.115 },  // B5 (1/32)
  { midi: 84, start: 3.375, dur: 0.115 }, // C6 (1/32)
  { midi: 86, start: 3.5, dur: 0.115 },   // D6 (1/32)
  { midi: 88, start: 3.625, dur: 0.115 }, // E6 (1/32)
  { midi: 89, start: 3.75, dur: 0.23 },   // F6 (1/16)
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
// 4/4 (♩ = 120, D major): I - IV - I - IV - ii7 (Em7) - bIImaj7 (Ebmaj7) - Imaj7 (Dmaj7).
const PRELUDE_OF_LIGHT_PATTERN = [86, 81, 86, 81, 83, 86];
const PRELUDE_OF_LIGHT_HARP_OPENING = [
  { midi: 86, start: 0.0, dur: 0.8 },  // D6 (1/8)
  { midi: 81, start: 0.5, dur: 1.8 },  // A5 (dotted 1/4)
  { midi: 86, start: 2.0, dur: 0.8 },  // D6 (1/8)
  { midi: 81, start: 2.5, dur: 0.8 },  // A5 (1/8)
  { midi: 83, start: 3.0, dur: 0.8 },  // B5 (1/8)
  { midi: 86, start: 3.5, dur: 4.5 },  // D6 (1/8 tied to whole note in bar 2)
];
const PRELUDE_OF_LIGHT_OCARINA = [
  { midi: 86, start: 8.0, dur: 0.48 },  // D6 (1/8)
  { midi: 81, start: 8.5, dur: 1.46 },  // A5 (dotted 1/4)
  { midi: 86, start: 10.0, dur: 0.48 }, // D6 (1/8)
  { midi: 81, start: 10.5, dur: 0.48 }, // A5 (1/8)
  { midi: 83, start: 11.0, dur: 0.48 }, // B5 (1/8)
  { midi: 86, start: 11.5, dur: 4.4 },  // D6 (1/8 tied to whole note in bar 4)
];
const PRELUDE_OF_LIGHT_STRINGS = [
  { start: 0.0, dur: 4.0, notes: [50, 54, 57, 62] },  // Bar 1: D major
  { start: 4.0, dur: 4.0, notes: [55, 59, 62] },      // Bar 2: G major
  { start: 8.0, dur: 4.0, notes: [50, 54, 57, 62] },  // Bar 3: D major
  { start: 12.0, dur: 4.0, notes: [55, 59, 62] },     // Bar 4: G major
  { start: 16.0, dur: 4.0, notes: [52, 55, 59, 62] }, // Bar 5: Em7 (ii7)
  { start: 20.0, dur: 4.0, notes: [51, 55, 58, 62] }, // Bar 6: Ebmaj7 (bIImaj7)
  { start: 24.0, dur: 8.0, notes: [50, 54, 57, 61] }, // Bar 7-8: Dmaj7 (Imaj7)
];
const PRELUDE_OF_LIGHT_HARP_FINALE = [
  { midi: 62, start: 25.0 },  // D4
  { midi: 66, start: 25.5 },  // F#4
  { midi: 69, start: 26.0 },  // A4
  { midi: 73, start: 26.5 },  // C#5 (major 7th)
  { midi: 74, start: 27.0 },  // D5
  { midi: 78, start: 27.5 },  // F#5
  { midi: 81, start: 28.0 },  // A5 (bar 8, rit.)
  { midi: 85, start: 28.6 },  // C#6 (major 7th)
  { midi: 86, start: 29.25 }, // D6
];
const PRELUDE_OF_LIGHT_FINAL_CHORD = [62, 66, 69, 73, 74, 78, 81, 85, 86]; // Dmaj7 roll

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
  { midi: 90, offset: 2.0 },   // F#6 (1/16)
  { midi: 93, offset: 2.25 },  // A6 (1/16)
  { midi: 98, offset: 2.5 },   // D7 (1/8)
];

// ============================================================================
// Additional OoT & Majora's Mask Ocarina Songs (3-subagent sheet-music consensus)
// ============================================================================

const CONSENSUS_SONGS = {
  // Serenade of Water (OoT): D5 -> F5 -> A5 -> A5 -> B5 (L1 -> R1 -> Circle -> Circle -> Square)
  // 3/4 (♩ = 90), D Dorian resolving to D major Picardy third.
  'serenade-of-water': {
    title: 'Serenade of Water',
    pattern: [74, 77, 81, 81, 83],
    bpm: 90,
    chime: [74, 77, 81, 86, 89, 93, 98],
    harpLeadBeforeBeat: 6, // Bars 1-2: Sheik's harp states motif; Bars 3-8: Ocarina enters
    melody: [
      { midi: 74, start: 0, dur: 1 }, { midi: 77, start: 1, dur: 1 }, { midi: 81, start: 2, dur: 1 },
      { midi: 81, start: 3, dur: 1 }, { midi: 83, start: 4, dur: 2 },
      { midi: 74, start: 6, dur: 1 }, { midi: 77, start: 7, dur: 1 }, { midi: 81, start: 8, dur: 1 },
      { midi: 81, start: 9, dur: 1 }, { midi: 83, start: 10, dur: 2 },
      { midi: 81, start: 12, dur: 1 }, { midi: 74, start: 13, dur: 1 }, { midi: 77, start: 14, dur: 1 },
      { midi: 79, start: 15, dur: 0.5 }, { midi: 77, start: 15.5, dur: 0.5 }, { midi: 76, start: 16, dur: 1 },
      { midi: 79, start: 17, dur: 1 }, { midi: 78, start: 18, dur: 6 },
    ],
    chords: [
      { start: 0, dur: 3, notes: [74, 69, 65, 62, 57, 53], style: 'harp-arp' },
      { start: 0, dur: 3, bass: 50, notes: [62, 65, 69, 74], style: 'pad' },
      { start: 3, dur: 3, notes: [71, 67, 62, 59, 55, 50], style: 'harp-arp' },
      { start: 3, dur: 3, bass: 50, notes: [55, 59, 62, 67, 71], style: 'pad' },
      { start: 6, dur: 3, notes: [74, 69, 65, 62, 57, 53], style: 'harp-arp' },
      { start: 6, dur: 3, bass: 50, notes: [62, 65, 69, 74], style: 'pad' },
      { start: 9, dur: 3, notes: [71, 67, 62, 59, 55, 50], style: 'harp-arp' },
      { start: 9, dur: 3, bass: 50, notes: [59, 62, 67, 71], style: 'pad' },
      { start: 12, dur: 3, bass: 58, notes: [58, 62, 65, 69], style: 'pad' },
      { start: 15, dur: 3, bass: 48, notes: [52, 55, 60, 64, 67], style: 'pad' },
      { start: 18, dur: 3, bass: 50, notes: [50, 54, 57, 62, 66], style: 'pad' },
      { start: 21, dur: 3, bass: 50, notes: [54, 57, 62, 66, 69, 74], style: 'roll' },
    ],
  },

  // Requiem of Spirit (OoT): D5 -> F5 -> D5 -> A5 -> F5 -> D5 (L1 -> R1 -> L1 -> Circle -> R1 -> L1)
  // 4/4 (♩ = 80), D minor -> D major Picardy third; staggered Harp -> Ocarina -> Glockenspiel canon + augmented Violin 1.
  'requiem-of-spirit': {
    title: 'Requiem of Spirit',
    pattern: [74, 77, 74, 81, 77, 74],
    bpm: 80,
    chime: [74, 77, 81, 86, 89, 93, 98],
    melody: [
      { midi: 74, start: 8, dur: 1 }, { midi: 77, start: 9, dur: 0.5 }, { midi: 74, start: 9.5, dur: 0.5 },
      { midi: 81, start: 10, dur: 1 }, { midi: 77, start: 11, dur: 1 }, { midi: 74, start: 12, dur: 3 },
    ],
    extraHarpLead: [
      // Bars 1-2: Sheik's harp solo entry
      { midi: 74, start: 0, dur: 1 }, { midi: 77, start: 1, dur: 0.5 }, { midi: 74, start: 1.5, dur: 0.5 },
      { midi: 81, start: 2, dur: 1 }, { midi: 77, start: 3, dur: 1 }, { midi: 74, start: 4, dur: 3 },
    ],
    extraGlockLead: [
      // Bars 5-6: Shimmering glockenspiel echo an octave up
      { midi: 86, start: 16, dur: 1 }, { midi: 89, start: 17, dur: 0.5 }, { midi: 86, start: 17.5, dur: 0.5 },
      { midi: 93, start: 18, dur: 1 }, { midi: 89, start: 19, dur: 1 }, { midi: 86, start: 20, dur: 4 },
    ],
    extraViolinLead: [
      // Bars 3-6: Violin 1 half-speed augmented counter-melody
      { midi: 74, start: 8, dur: 2 }, { midi: 77, start: 10, dur: 1 }, { midi: 74, start: 11, dur: 1 },
      { midi: 81, start: 12, dur: 2 }, { midi: 77, start: 14, dur: 2 }, { midi: 74, start: 16, dur: 8 },
    ],
    chords: [
      { start: 0, dur: 2, bass: 50, notes: [50, 53, 57, 62], style: 'pad' },
      { start: 2, dur: 2, bass: 52, notes: [52, 55, 62], style: 'pad' },
      { start: 4, dur: 2, bass: 53, notes: [53, 57, 62], style: 'pad' },
      { start: 6, dur: 2, bass: 52, notes: [52, 55, 58, 62], style: 'pad' },
      { start: 8, dur: 2, bass: 50, notes: [50, 53, 57, 62], style: 'pad' },
      { start: 10, dur: 2, bass: 52, notes: [52, 55, 62], style: 'pad' },
      { start: 12, dur: 2, bass: 53, notes: [53, 57, 62], style: 'pad' },
      { start: 14, dur: 2, bass: 52, notes: [52, 55, 58, 62], style: 'pad' },
      { start: 16, dur: 4, bass: 55, notes: [55, 58, 62, 65], style: 'pad' },
      { start: 20, dur: 2, bass: 50, notes: [50, 52, 57, 62], style: 'pad' },
      { start: 22, dur: 2, bass: 50, notes: [50, 54, 57, 62, 66, 69], style: 'pad' },
    ],
  },

  // Nocturne of Shadow (OoT): B5 -> A5 -> A5 -> D5 -> B5 -> A5 -> F5
  // 4/4 (♩ = 90), Solo Harp Bars 1-2 -> Ocarina Bars 3-8 over chromatic parallel-fourth strings.
  'nocturne-of-shadow': {
    title: 'Nocturne of Shadow',
    pattern: [83, 81, 81, 74, 83, 81, 77],
    bpm: 90,
    chime: [71, 74, 77, 81, 83, 86, 89],
    harpLeadBeforeBeat: 8, // Bars 1-2: Sheik's harp solo; Bars 3-8: Ocarina
    melody: [
      { midi: 83, start: 0, dur: 1 }, { midi: 81, start: 1, dur: 1 }, { midi: 81, start: 2, dur: 0.5 },
      { midi: 74, start: 2.5, dur: 0.5 }, { midi: 83, start: 3, dur: 0.5 }, { midi: 81, start: 3.5, dur: 0.5 },
      { midi: 77, start: 4, dur: 4 },
      { midi: 83, start: 8, dur: 1 }, { midi: 81, start: 9, dur: 1 }, { midi: 81, start: 10, dur: 0.5 },
      { midi: 74, start: 10.5, dur: 0.5 }, { midi: 83, start: 11, dur: 0.5 }, { midi: 81, start: 11.5, dur: 0.5 },
      { midi: 77, start: 12, dur: 4 },
      { midi: 79, start: 16, dur: 1 }, { midi: 77, start: 17, dur: 1 }, { midi: 77, start: 18, dur: 0.5 },
      { midi: 72, start: 18.5, dur: 0.5 }, { midi: 79, start: 19, dur: 0.5 }, { midi: 77, start: 19.5, dur: 0.5 },
      { midi: 80, start: 20, dur: 1 }, { midi: 78, start: 21, dur: 1 }, { midi: 78, start: 22, dur: 0.5 },
      { midi: 73, start: 22.5, dur: 0.5 }, { midi: 80, start: 23, dur: 0.5 }, { midi: 78, start: 23.5, dur: 0.5 },
      { midi: 77, start: 24, dur: 8 },
    ],
    chords: [
      { start: 0, dur: 2, notes: [54, 59], style: 'pad' },
      { start: 2, dur: 2, notes: [55, 60], style: 'pad' },
      { start: 4, dur: 2, notes: [56, 61], style: 'pad' },
      { start: 6, dur: 2, notes: [55, 60], style: 'pad' },
      { start: 8, dur: 2, notes: [54, 59], style: 'pad' },
      { start: 10, dur: 2, notes: [55, 60], style: 'pad' },
      { start: 12, dur: 2, notes: [56, 61], style: 'pad' },
      { start: 14, dur: 2, notes: [55, 60], style: 'pad' },
      { start: 16, dur: 2, notes: [44, 51], style: 'pad' },
      { start: 18, dur: 2, notes: [46, 53], style: 'pad' },
      { start: 20, dur: 2, notes: [45, 52], style: 'pad' },
      { start: 22, dur: 2, notes: [47, 54], style: 'pad' },
      { start: 24, dur: 8, notes: [49, 53, 56], style: 'pad' },
    ],
  },

  // Song of Healing (MM): B5 -> A5 -> F5 x2 (Square -> Circle -> R1 x2)
  // 3/4 (♩ = 96), Fmaj7(#11) harp arpeggios & strings resolving to Em9.
  'song-of-healing': {
    title: 'Song of Healing',
    pattern: [83, 81, 77, 83, 81, 77],
    bpm: 96,
    chime: [72, 76, 79, 83, 86, 91],
    melody: [
      { midi: 83, start: 0, dur: 1 }, { midi: 81, start: 1, dur: 1 }, { midi: 77, start: 2, dur: 1 },
      { midi: 83, start: 3, dur: 1 }, { midi: 81, start: 4, dur: 1 }, { midi: 77, start: 5, dur: 1 },
      { midi: 83, start: 6, dur: 1 }, { midi: 81, start: 7, dur: 1 },
      { midi: 76, start: 8, dur: 0.5 }, { midi: 74, start: 8.5, dur: 0.5 }, { midi: 76, start: 9, dur: 3 },
    ],
    chords: [
      { start: 0, dur: 3, bass: 53, notes: [60, 64, 69, 71], style: 'harp-arp' },
      { start: 0, dur: 3, notes: [60, 64, 69, 71], style: 'pad' },
      { start: 3, dur: 3, bass: 53, notes: [60, 64, 69, 71], style: 'harp-arp' },
      { start: 3, dur: 3, notes: [60, 64, 69, 71], style: 'pad' },
      { start: 6, dur: 3, bass: 53, notes: [60, 64, 69, 71], style: 'harp-arp' },
      { start: 6, dur: 3, notes: [60, 64, 69, 71], style: 'pad' },
      { start: 9, dur: 3, bass: 52, notes: [59, 64, 67, 71, 74, 76], style: 'roll' },
      { start: 9, dur: 3, notes: [59, 64, 67, 71, 74], style: 'pad' },
    ],
  },

  // Song of Soaring (MM): F5 -> B5 -> D6 x2 (R1 -> Square -> Triangle x2)
  // 2/4 with canonical Bar 1 61 BPM -> Bar 4 130 BPM accelerando & dissonant 3-ocarina warp climax.
  'song-of-soaring': {
    title: 'Song of Soaring',
    pattern: [77, 83, 86, 77, 83, 86],
    bpm: 61,
    tempoSegments: [
      { untilBeat: 2, bpm: 61 },
      { untilBeat: 3, bpm: 80 },
      { untilBeat: 4, bpm: 100 },
      { untilBeat: 5, bpm: 110 },
      { untilBeat: 6, bpm: 120 },
      { untilBeat: 99, bpm: 130 },
    ],
    chime: [77, 83, 86, 89, 95, 98],
    melody: [
      { midi: 77, start: 0, dur: 0.25 }, { midi: 83, start: 0.25, dur: 0.25 }, { midi: 86, start: 0.5, dur: 0.5 },
      { midi: 77, start: 1, dur: 0.25 }, { midi: 83, start: 1.25, dur: 0.25 }, { midi: 86, start: 1.5, dur: 0.5 },
      { midi: 77, start: 2, dur: 0.25 }, { midi: 83, start: 2.25, dur: 0.25 }, { midi: 86, start: 2.5, dur: 0.25 },
      { midi: 78, start: 2.75, dur: 0.25 }, { midi: 84, start: 3, dur: 0.25 }, { midi: 89, start: 3.25, dur: 0.25 },
      { midi: 81, start: 3.5, dur: 0.25 }, { midi: 87, start: 3.75, dur: 0.25 }, { midi: 89, start: 4, dur: 0.25 },
      { midi: 80, start: 4.25, dur: 0.25 }, { midi: 88, start: 4.5, dur: 0.25 }, { midi: 91, start: 4.75, dur: 0.25 },
      { midi: 81, start: 5, dur: 0.25 }, { midi: 85, start: 5.25, dur: 0.25 }, { midi: 90, start: 5.5, dur: 0.25 },
      { midi: 84, start: 5.75, dur: 0.25 }, { midi: 88, start: 6, dur: 0.25 }, { midi: 91, start: 6.25, dur: 0.25 },
      { midi: 90, start: 6.5, dur: 4.5 },
    ],
    extraOcarinaHarmony: [
      // Ocarinas 2 & 3 enter on the dissonant climax chord (D6 + B5 under F#6)
      { midi: 86, start: 6.5, dur: 4.5, gain: 0.20 },
      { midi: 83, start: 6.5, dur: 4.5, gain: 0.18 },
    ],
    extraDrums: [
      { midi: 55, start: 6.5, gain: 0.24 }, // Climax Timpani G3
    ],
    chords: [
      { start: 0, dur: 2.5, bass: 59, notes: [59, 65], style: 'pad' },
      { start: 2, dur: 0.5, notes: [64, 60], style: 'glock-arp' },
      { start: 2.5, dur: 0.5, bass: 58, notes: [58, 64], style: 'pad' },
      { start: 2.5, dur: 0.5, notes: [64, 60], style: 'glock-arp' },
      { start: 3, dur: 0.5, bass: 57, notes: [57, 63], style: 'pad' },
      { start: 3, dur: 0.5, notes: [64, 60], style: 'glock-arp' },
      { start: 3.5, dur: 0.5, bass: 56, notes: [56, 62], style: 'pad' },
      { start: 3.5, dur: 0.5, notes: [64, 60], style: 'glock-arp' },
      { start: 4, dur: 0.5, bass: 55, notes: [55, 61], style: 'pad' },
      { start: 4, dur: 0.5, notes: [64, 60], style: 'glock-arp' },
      { start: 4.5, dur: 0.5, bass: 54, notes: [54, 60], style: 'pad' },
      { start: 4.5, dur: 0.5, notes: [64, 60], style: 'glock-arp' },
      { start: 5, dur: 0.5, bass: 53, notes: [53, 59], style: 'pad' },
      { start: 5, dur: 0.5, notes: [64, 60], style: 'glock-arp' },
      { start: 5.5, dur: 0.5, bass: 52, notes: [52, 58], style: 'pad' },
      { start: 5.5, dur: 0.5, notes: [64, 60], style: 'glock-arp' },
      { start: 6, dur: 0.5, bass: 51, notes: [51, 57], style: 'pad' },
      { start: 6, dur: 0.5, notes: [64, 60], style: 'glock-arp' },
      { start: 6.5, dur: 4.5, bass: 50, notes: [50, 56, 71, 74, 78], style: 'pad' },
    ],
  },

  // Sonata of Awakening (MM): D6 -> B5 -> D6 -> B5 -> D5 -> A5 -> D5
  // 4/4 (♩ = 90), G -> Bb -> G -> Bb -> G -> Bb -> Am7/C -> D major resolution.
  'sonata-of-awakening': {
    title: 'Sonata of Awakening',
    pattern: [86, 83, 86, 83, 74, 81, 74],
    bpm: 90,
    chime: [74, 79, 83, 86, 91, 95, 98],
    melody: [
      { midi: 86, start: 0.5, dur: 0.5 }, { midi: 83, start: 1, dur: 0.5 }, { midi: 86, start: 1.5, dur: 0.5 },
      { midi: 83, start: 2, dur: 1 }, { midi: 74, start: 3, dur: 1 }, { midi: 81, start: 4, dur: 2 },
      { midi: 74, start: 6, dur: 2 },
      { midi: 86, start: 8.5, dur: 0.5 }, { midi: 83, start: 9, dur: 0.5 }, { midi: 86, start: 9.5, dur: 0.5 },
      { midi: 83, start: 10, dur: 1 }, { midi: 74, start: 11, dur: 1 }, { midi: 81, start: 12, dur: 4 },
      { midi: 86, start: 16.5, dur: 0.5 }, { midi: 83, start: 17, dur: 0.5 }, { midi: 86, start: 17.5, dur: 0.5 },
      { midi: 83, start: 18, dur: 1 }, { midi: 74, start: 19, dur: 1 }, { midi: 81, start: 20, dur: 2 },
      { midi: 74, start: 22, dur: 2 },
      { midi: 81, start: 24, dur: 2 }, { midi: 79, start: 26, dur: 1 }, { midi: 76, start: 27, dur: 1 },
      { midi: 78, start: 28, dur: 4 },
    ],
    chords: [
      { start: 0, dur: 4, bass: 55, notes: [55, 59, 62, 67, 71, 74, 79], style: 'harp-arp' },
      { start: 0, dur: 4, notes: [67, 71, 74], style: 'pad' },
      { start: 1, dur: 0.5, notes: [59, 62], style: 'pizz' },
      { start: 2, dur: 0.5, notes: [59, 62], style: 'pizz' },
      { start: 3, dur: 0.5, notes: [59, 62], style: 'pizz' },
      { start: 4, dur: 4, bass: 58, notes: [58, 62, 65, 70, 74, 77], style: 'harp-arp' },
      { start: 4, dur: 4, notes: [65, 70, 77], style: 'pad' },
      { start: 5, dur: 0.5, notes: [58, 62], style: 'pizz' },
      { start: 6, dur: 0.5, notes: [58, 62], style: 'pizz' },
      { start: 7, dur: 0.5, notes: [58, 62], style: 'pizz' },
      { start: 8, dur: 4, bass: 55, notes: [55, 59, 62, 67, 71, 74, 79], style: 'harp-arp' },
      { start: 8, dur: 4, notes: [67, 71, 74], style: 'pad' },
      { start: 9, dur: 0.5, notes: [59, 62], style: 'pizz' },
      { start: 10, dur: 0.5, notes: [59, 62], style: 'pizz' },
      { start: 11, dur: 0.5, notes: [59, 62], style: 'pizz' },
      { start: 12, dur: 4, bass: 58, notes: [58, 62, 65, 70, 74, 77], style: 'harp-arp' },
      { start: 12, dur: 4, notes: [65, 70, 77], style: 'pad' },
      { start: 13, dur: 0.5, notes: [58, 62], style: 'pizz' },
      { start: 14, dur: 0.5, notes: [58, 62], style: 'pizz' },
      { start: 15, dur: 0.5, notes: [58, 62], style: 'pizz' },
      { start: 16, dur: 4, bass: 55, notes: [55, 59, 62, 67, 71, 74, 79], style: 'harp-arp' },
      { start: 16, dur: 4, notes: [67, 71, 74], style: 'pad' },
      { start: 17, dur: 0.5, notes: [59, 62], style: 'pizz' },
      { start: 18, dur: 0.5, notes: [59, 62], style: 'pizz' },
      { start: 19, dur: 0.5, notes: [59, 62], style: 'pizz' },
      { start: 20, dur: 4, bass: 58, notes: [58, 62, 65, 70, 74, 77], style: 'harp-arp' },
      { start: 20, dur: 2, notes: [65, 70, 77], style: 'pad' },
      { start: 22, dur: 2, notes: [62, 65, 70], style: 'pad' },
      { start: 21, dur: 0.5, notes: [58, 62], style: 'pizz' },
      { start: 22, dur: 0.5, notes: [58, 62], style: 'pizz' },
      { start: 23, dur: 0.5, notes: [58, 62], style: 'pizz' },
      { start: 24, dur: 4, bass: 48, notes: [48, 57, 60, 64, 69, 72, 76], style: 'harp-arp' },
      { start: 24, dur: 3, notes: [60, 64, 69, 76], style: 'pad' },
      { start: 27, dur: 1, notes: [60, 64, 72, 79], style: 'pad' },
      { start: 25, dur: 0.5, notes: [60, 64], style: 'pizz' },
      { start: 26, dur: 0.5, notes: [60, 64], style: 'pizz' },
      { start: 27, dur: 0.5, notes: [60, 64], style: 'pizz' },
      { start: 28, dur: 4, bass: 50, notes: [50, 54, 57, 62, 66, 69, 74], style: 'roll' },
      { start: 28, dur: 4, bass: 50, notes: [62, 66, 69, 78], style: 'pad' },
    ],
  },

  // Goron Lullaby (MM): D5 -> A5 -> B5 -> D5 -> A5 -> B5 -> A5 -> D5 (Full 8-note song)
  // 3/4 (♩ = 90), D Dorian lullaby with warm low strings and gentle Goron conga pulse.
  'goron-lullaby': {
    title: 'Goron Lullaby',
    pattern: [74, 81, 83, 74, 81, 83, 81, 74],
    bpm: 90,
    chime: [74, 77, 81, 83, 86, 89, 93],
    melody: [
      { midi: 74, start: 0, dur: 1 }, { midi: 81, start: 1, dur: 1 }, { midi: 83, start: 2, dur: 1 },
      { midi: 74, start: 3, dur: 1 }, { midi: 81, start: 4, dur: 1 }, { midi: 83, start: 5, dur: 1 },
      { midi: 81, start: 6, dur: 1 }, { midi: 74, start: 7, dur: 2 },
    ],
    extraDrums: [
      { midi: 50, start: 0, gain: 0.17 }, { midi: 57, start: 1.5, gain: 0.11 },
      { midi: 50, start: 3, gain: 0.17 }, { midi: 57, start: 4.5, gain: 0.11 },
      { midi: 50, start: 6, gain: 0.15 }, { midi: 50, start: 7, gain: 0.18 },
    ],
    chords: [
      { start: 0, dur: 2, bass: 50, notes: [57, 62, 65, 69], style: 'pad' },
      { start: 2, dur: 1, bass: 50, notes: [62, 65, 69, 71], style: 'pad' },
      { start: 3, dur: 2, bass: 50, notes: [62, 65, 69], style: 'pad' },
      { start: 5, dur: 1, bass: 50, notes: [67, 71, 74], style: 'pad' },
      { start: 6, dur: 1, bass: 57, notes: [64, 67, 69, 72], style: 'pad' },
      { start: 7, dur: 3, bass: 50, notes: [62, 65, 69, 74], style: 'pad' },
    ],
  },

  // New Wave Bossa Nova (MM): B5 -> D6 -> B5 -> A5 -> F5 -> B5 -> A5
  // 4/4 (♩ = 140), Fmaj7 -> Em7 syncopated bossa nova groove.
  'new-wave-bossa-nova': {
    title: 'New Wave Bossa Nova',
    pattern: [83, 86, 83, 81, 77, 83, 81],
    bpm: 140,
    chime: [72, 76, 77, 81, 83, 86, 88],
    melody: [
      { midi: 83, start: 0, dur: 2.5 }, { midi: 86, start: 2.5, dur: 0.5 }, { midi: 83, start: 3, dur: 0.5 },
      { midi: 81, start: 3.5, dur: 3 }, { midi: 77, start: 6.5, dur: 0.5 }, { midi: 83, start: 7, dur: 0.5 },
      { midi: 81, start: 7.5, dur: 4.5 },
    ],
    chords: [
      { start: 0, dur: 4, bass: 53, notes: [60, 64, 65, 69], style: 'bossa' },
      { start: 4, dur: 4, bass: 53, notes: [60, 64, 65, 69], style: 'bossa' },
      { start: 8, dur: 4, bass: 52, notes: [59, 62, 64, 67], style: 'bossa' },
      { start: 12, dur: 4, bass: 52, notes: [59, 62, 64, 67], style: 'bossa' },
    ],
  },

  // Elegy of Emptiness (MM): A5 -> B5 -> A5 -> F5 -> A5 -> D6 -> B5
  // 4/4 (♩ = 84), French Horn & Ocarina antiphony over eerie chromatic tremolo strings and harp arpeggios.
  'elegy-of-emptiness': {
    title: 'Elegy of Emptiness',
    pattern: [81, 83, 81, 77, 81, 86, 83],
    bpm: 84,
    chime: [71, 76, 79, 81, 83, 88],
    hornLeadRanges: [[0, 8], [16, 32]], // Bars 1-2 & 5-8: French Horn; Bars 3-4 & 9-11: Ocarina
    extraHornNotes: [
      { midi: 64, start: 32, dur: 12, gain: 0.14 }, // Sustained Horn E4 pedal across Bars 9-11
    ],
    melody: [
      { midi: 69, start: 0, dur: 2 }, { midi: 71, start: 2, dur: 1 }, { midi: 69, start: 3, dur: 1 },
      { midi: 65, start: 4, dur: 0.5 }, { midi: 69, start: 4.5, dur: 0.5 }, { midi: 74, start: 5, dur: 1 },
      { midi: 71, start: 6, dur: 2 },
      { midi: 81, start: 8, dur: 2 }, { midi: 83, start: 10, dur: 1 }, { midi: 81, start: 11, dur: 1 },
      { midi: 77, start: 12, dur: 0.5 }, { midi: 81, start: 12.5, dur: 0.5 }, { midi: 86, start: 13, dur: 1 },
      { midi: 83, start: 14, dur: 2 },
      { midi: 69, start: 16, dur: 2 }, { midi: 71, start: 18, dur: 1 }, { midi: 69, start: 19, dur: 1 },
      { midi: 66, start: 20, dur: 4 },
      { midi: 69, start: 24, dur: 2 }, { midi: 71, start: 26, dur: 1 }, { midi: 69, start: 27, dur: 1 },
      { midi: 66, start: 28, dur: 2 }, { midi: 63, start: 30, dur: 2 },
      { midi: 79, start: 32, dur: 2 }, { midi: 78, start: 34, dur: 2 }, { midi: 76, start: 36, dur: 8 },
    ],
    chords: [
      { start: 0, dur: 2, bass: 47, notes: [59, 64], style: 'pad' },
      { start: 2, dur: 2, bass: 46, notes: [58, 65], style: 'pad' },
      { start: 4, dur: 2, bass: 44, notes: [56, 62], style: 'pad' },
      { start: 6, dur: 2, bass: 43, notes: [55, 61], style: 'pad' },
      { start: 6.75, dur: 0.25, notes: [71], style: 'harp-chord' },
      { start: 7, dur: 1, notes: [83], style: 'harp-chord' },
      { start: 8, dur: 2, bass: 47, notes: [59, 64], style: 'pad' },
      { start: 10, dur: 2, bass: 46, notes: [58, 65], style: 'pad' },
      { start: 12, dur: 2, bass: 44, notes: [56, 62], style: 'pad' },
      { start: 14, dur: 2, bass: 43, notes: [55, 61], style: 'pad' },
      { start: 14.75, dur: 0.25, notes: [71], style: 'harp-chord' },
      { start: 15, dur: 1, notes: [83], style: 'harp-chord' },
      { start: 16, dur: 4, bass: 48, notes: [60, 64], style: 'pad' },
      { start: 20, dur: 4, bass: 47, notes: [59, 63], style: 'pad' },
      { start: 20, dur: 4, notes: [83, 78, 75, 71, 59, 63, 66, 71], style: 'harp-arp' },
      { start: 24, dur: 4, bass: 48, notes: [60, 64], style: 'pad' },
      { start: 28, dur: 4, bass: 47, notes: [59, 63], style: 'pad' },
      { start: 28, dur: 4, notes: [83, 78, 75, 71, 59, 63, 66, 71], style: 'harp-arp' },
      { start: 32, dur: 4, bass: 52, notes: [59, 64], style: 'pad' },
      { start: 32, dur: 4, notes: [76, 71, 67, 64, 71, 67, 64, 59], style: 'harp-arp' },
      { start: 36, dur: 4, bass: 52, notes: [59, 64], style: 'pad' },
      { start: 36, dur: 4, notes: [47, 59, 64, 59, 64, 68, 71, 76], style: 'harp-arp' },
      { start: 40, dur: 4, bass: 52, notes: [59, 64], style: 'pad' },
      { start: 40, dur: 4, notes: [80, 83, 88], style: 'roll' },
    ],
  },

  // Oath to Order (MM): A5 -> F5 -> D5 -> F5 -> A5 -> D6 (Circle -> R1 -> L1 -> R1 -> Circle -> Triangle)
  // 4/4 (♩ = 66), Solemn Dm <-> EbMaj7 Giants' theme with warm low brass/strings and harp chimes.
  'oath-to-order': {
    title: 'Oath to Order',
    pattern: [81, 77, 74, 77, 81, 86],
    bpm: 66,
    chime: [74, 77, 81, 86, 89, 93],
    melody: [
      { midi: 81, start: 0, dur: 2 }, { midi: 77, start: 2, dur: 1 }, { midi: 74, start: 3, dur: 1 },
      { midi: 77, start: 4, dur: 1 }, { midi: 81, start: 5, dur: 1 }, { midi: 86, start: 6, dur: 2 },
      { midi: 81, start: 8, dur: 2 }, { midi: 77, start: 10, dur: 1 }, { midi: 74, start: 11, dur: 1 },
      { midi: 77, start: 12, dur: 1 }, { midi: 81, start: 13, dur: 1 }, { midi: 86, start: 14, dur: 2 },
      { midi: 74, start: 16, dur: 2 }, { midi: 75, start: 18, dur: 2 }, { midi: 74, start: 20, dur: 4 },
    ],
    chords: [
      { start: 0, dur: 4, bass: 50, notes: [50, 53, 57, 62], style: 'pad' },
      { start: 4, dur: 4, bass: 51, notes: [51, 55, 58, 62, 65], style: 'pad' },
      { start: 6.5, dur: 1.5, notes: [62, 65, 69], style: 'harp-arp' },
      { start: 8, dur: 4, bass: 48, notes: [50, 53, 57, 62], style: 'pad' },
      { start: 8, dur: 0.5, notes: [74], style: 'harp-chord' },
      { start: 12, dur: 4, bass: 51, notes: [51, 55, 58, 62, 65], style: 'pad' },
      { start: 14.5, dur: 1.5, notes: [62, 65, 69], style: 'harp-arp' },
      { start: 16, dur: 2, bass: 50, notes: [50, 53, 57, 62], style: 'pad' },
      { start: 16, dur: 0.5, notes: [69], style: 'harp-chord' },
      { start: 18, dur: 2, bass: 51, notes: [51, 55, 58, 62, 65], style: 'pad' },
      { start: 18.5, dur: 1.5, notes: [69, 62, 69], style: 'harp-arp' },
      { start: 20, dur: 4, bass: 50, notes: [50, 53, 57, 62], style: 'pad' },
      { start: 20, dur: 3.5, notes: [62, 69, 62, 69, 62, 69, 62], style: 'harp-arp' },
    ],
  },

  // Inverted Song of Time (MM): F5 -> D5 -> A5 x2 (R1 -> L1 -> Circle x2)
  // 4/4 (♩ = 110), Haunting solo ocarina with ethereal echo & subtle low string whisper.
  'inverted-song-of-time': {
    title: 'Inverted Song of Time',
    pattern: [77, 74, 81, 77, 74, 81],
    bpm: 110,
    chime: [86, 81, 77, 74, 69, 65],
    echoDelaySec: 0.27,
    echoGain: 0.08,
    padGainScale: 0.45,
    melody: [
      { midi: 77, start: 0, dur: 1 }, { midi: 74, start: 1, dur: 2 }, { midi: 81, start: 3, dur: 1 },
      { midi: 77, start: 4, dur: 1 }, { midi: 74, start: 5, dur: 2 }, { midi: 81, start: 7, dur: 1 },
      { midi: 76, start: 8, dur: 1.5 }, { midi: 75, start: 9.5, dur: 0.5 }, { midi: 74, start: 10, dur: 0.5 },
      { midi: 73, start: 10.5, dur: 0.5 }, { midi: 72, start: 11, dur: 1 }, { midi: 71, start: 12, dur: 4 },
    ],
    chords: [
      { start: 0, dur: 4, bass: 50, notes: [50, 53, 57], style: 'pad' },
      { start: 4, dur: 4, bass: 50, notes: [50, 53, 57], style: 'pad' },
      { start: 8, dur: 2, bass: 52, notes: [52, 55, 59], style: 'pad' },
      { start: 10, dur: 1, bass: 57, notes: [52, 55, 57, 61], style: 'pad' },
      { start: 11, dur: 1, bass: 57, notes: [52, 57, 60], style: 'pad' },
      { start: 12, dur: 4, bass: 59, notes: [55, 59, 62], style: 'pad' },
    ],
  },

  // Song of Double Time (MM): A5 -> A5 -> D5 -> D5 -> F5 -> F5 (Circle x2 -> L1 x2 -> R1 x2)
  // 3/4 (♩ = 100), Brisk repeating eighths climbing chromatically into F6.
  'song-of-double-time': {
    title: 'Song of Double Time',
    pattern: [81, 81, 74, 74, 77, 77],
    bpm: 100,
    chime: [74, 77, 81, 86, 89, 93],
    echoDelaySec: 0.22,
    echoGain: 0.06,
    melody: [
      { midi: 81, start: 0, dur: 0.5 }, { midi: 81, start: 0.5, dur: 0.5 },
      { midi: 74, start: 1, dur: 0.5 }, { midi: 74, start: 1.5, dur: 0.5 },
      { midi: 77, start: 2, dur: 0.5 }, { midi: 77, start: 2.5, dur: 0.5 },
      { midi: 81, start: 3, dur: 0.5 }, { midi: 81, start: 3.5, dur: 0.5 },
      { midi: 74, start: 4, dur: 0.5 }, { midi: 74, start: 4.5, dur: 0.5 },
      { midi: 77, start: 5, dur: 0.5 }, { midi: 77, start: 5.5, dur: 0.5 },
      { midi: 82, start: 6, dur: 0.5 }, { midi: 82, start: 6.5, dur: 0.5 },
      { midi: 76, start: 7, dur: 0.5 }, { midi: 76, start: 7.5, dur: 0.5 },
      { midi: 79, start: 8, dur: 0.5 }, { midi: 79, start: 8.5, dur: 0.5 },
      { midi: 85, start: 9, dur: 0.5 }, { midi: 85, start: 9.5, dur: 0.5 },
      { midi: 82, start: 10, dur: 0.5 }, { midi: 82, start: 10.5, dur: 0.5 },
      { midi: 88, start: 11, dur: 0.5 }, { midi: 88, start: 11.5, dur: 0.5 },
      { midi: 89, start: 12, dur: 3 },
    ],
    chords: [
      { start: 0, dur: 3, bass: 57, notes: [57, 62, 65, 69], style: 'harp-chord' },
      { start: 3, dur: 3, bass: 57, notes: [57, 62, 65, 69], style: 'harp-chord' },
      { start: 6, dur: 3, bass: 58, notes: [58, 64, 67, 70], style: 'harp-chord' },
      { start: 9, dur: 2, bass: 49, notes: [49, 58, 61, 64], style: 'harp-chord' },
      { start: 11, dur: 1, bass: 52, notes: [52, 58, 61, 64], style: 'harp-chord' },
      { start: 12, dur: 3, bass: 53, notes: [53, 60, 65, 69], style: 'roll' },
    ],
  },
};

// All 21 OoT & Majora's Mask song patterns sorted longest-first for unambiguous matching.
const ALL_SONG_PATTERNS = [
  { id: 'zeldas-lullaby', pattern: ZELDAS_LULLABY_PATTERN },
  { id: 'sarias-song', pattern: SARIAS_SONG_PATTERN },
  { id: 'eponas-song', pattern: EPONAS_SONG_PATTERN },
  { id: 'song-of-time', pattern: SONG_OF_TIME_PATTERN },
  { id: 'song-of-storms', pattern: SONG_OF_STORMS_PATTERN },
  { id: 'minuet-of-forest', pattern: MINUET_OF_FOREST_PATTERN },
  { id: 'suns-song', pattern: SUNS_SONG_PATTERN },
  { id: 'prelude-of-light', pattern: PRELUDE_OF_LIGHT_PATTERN },
  { id: 'bolero-of-fire', pattern: BOLERO_OF_FIRE_PATTERN },
  ...Object.entries(CONSENSUS_SONGS).map(([id, spec]) => ({ id, pattern: spec.pattern })),
].sort((a, b) => b.pattern.length - a.pattern.length);

const MAX_PATTERN_LENGTH = Math.max(...ALL_SONG_PATTERNS.map((s) => s.pattern.length));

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
    for (const entry of ALL_SONG_PATTERNS) {
      if (this._matchesPattern(entry.pattern)) {
        matchedSong = entry.id;
        break;
      }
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
      } else if (songId in CONSENSUS_SONGS) {
        this._playConsensusSong(CONSENSUS_SONGS[songId]);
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

  _scheduleOcarinaThemeNote(audioContext, dest, midi, startTime, durationSec, sources, gainLevel = 0.32) {
    const freq = midiToFreq(midi);
    const attack = Math.min(0.04, durationSec * 0.18);
    const release = Math.min(0.14, durationSec * 0.28);
    const endTime = startTime + durationSec;

    const env = audioContext.createGain();
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(gainLevel, startTime + attack);
    env.gain.setValueAtTime(gainLevel * 0.94, Math.max(startTime + attack, endTime - release));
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
    const beatSec = 60 / 104; // Canonical gentle 3/4 waltz tempo (♩ = 104)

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

    // Schedule 3/4 waltz harp accompaniment (oom-pah-pah) resolving to 3/4 D roll.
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

    const totalSec = 0.72 + 12.8 * beatSec;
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
    const beatSec = 60 / 176; // Canonical brisk Windmill Hut 3/4 tempo (♩ = 176)

    // Schedule 3/4 Windmill Hut oom-pah-pah accompaniment (Dm -> Em -> F -> Em).
    for (const barDef of SONG_OF_STORMS_CHORDS) {
      const barStart = themeStart + barDef.bar * 3 * beatSec;
      this._scheduleHarpNote(audioContext, songGain, barDef.bass, barStart, 0.9, 0.17, sources);
      barDef.chord.forEach((m) => {
        this._scheduleHarpNote(audioContext, songGain, m, barStart + 1.0 * beatSec, 0.45, 0.08, sources);
        this._scheduleHarpNote(audioContext, songGain, m, barStart + 2.0 * beatSec, 0.45, 0.07, sources);
      });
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
    const beatSec = 60 / 100; // Canonical Minuet of Forest tempo (♩ = 100)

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
    const beatSec = 60 / 120; // Canonical 4/4 tempo (♩ = 120) matching 32nd-note run & G6 shimmer

    // Schedule bird-call ocarina melody & ascending stepwise run (Bar 1).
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

    // Schedule Bar 2 repeated 16th-note G6 ocarina pulses fading from mf -> ppp.
    const shimmerCount = 16;
    for (let i = 0; i < shimmerCount; i++) {
      const t = themeStart + (4.0 + i * 0.25) * beatSec;
      const fade = Math.pow(1 - i / shimmerCount, 1.4);
      const level = 0.025 + 0.21 * fade;
      this._scheduleOcarinaThemeNote(audioContext, songGain, 91, t, 0.21 * beatSec, sources, level);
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
    const beatSec = 60 / 120; // Canonical 4/4 Temple of Time prelude tempo (♩ = 120)

    // Glockenspiel pp repeating eighth-note pulse on D5 across bars 1-8 (with rit. in bar 8).
    let glockTime = themeStart;
    for (let i = 0; i < 63; i++) {
      const bar = Math.floor(i / 8);
      const stepFactor = bar === 7 ? 1 + (i - 56) * 0.07 : 1;
      const level = bar === 7 ? 0.045 * (1 - (i - 56) / 10) : 0.045;
      this._scheduleGlockNote(audioContext, songGain, 74, glockTime, 0.42, level, sources);
      glockTime += 0.5 * beatSec * stepFactor;
    }

    // Warm string chords: D -> G -> D -> G -> Em7 -> Ebmaj7 -> Dmaj7.
    for (const ch of PRELUDE_OF_LIGHT_STRINGS) {
      const perNoteGain = 0.11 / Math.sqrt(ch.notes.length);
      for (const midi of ch.notes) {
        this._scheduleViolinPadNote(
          audioContext,
          songGain,
          midi,
          themeStart + ch.start * beatSec,
          ch.dur * beatSec,
          perNoteGain,
          sources
        );
      }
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

    // Pizzicato Violoncellos per strayraven score:
    // Bars 1-4 (pairs 0-1): D2+F2, D3+A3, A2+F3; Bars 5-6 (pair 2): E2+G2, E3+Bb3, Bb2+G3; Bars 7-8 (pair 3): F2+A2, D3+A3, A2+F3.
    for (let pair = 0; pair < 4; pair++) {
      const pStart = themeStart + pair * 6 * beatSec;
      if (pair === 2) {
        this._schedulePizzNote(audioContext, songGain, 40, pStart, 0.24, sources); // E2
        this._schedulePizzNote(audioContext, songGain, 43, pStart, 0.18, sources); // G2
        this._schedulePizzNote(audioContext, songGain, 52, pStart + 2.0 * beatSec, 0.20, sources); // E3
        this._schedulePizzNote(audioContext, songGain, 58, pStart + 2.0 * beatSec, 0.16, sources); // Bb3
        this._schedulePizzNote(audioContext, songGain, 46, pStart + 4.0 * beatSec, 0.20, sources); // Bb2
        this._schedulePizzNote(audioContext, songGain, 55, pStart + 4.0 * beatSec, 0.16, sources); // G3
      } else if (pair === 3) {
        this._schedulePizzNote(audioContext, songGain, 41, pStart, 0.24, sources); // F2
        this._schedulePizzNote(audioContext, songGain, 45, pStart, 0.18, sources); // A2
        this._schedulePizzNote(audioContext, songGain, 50, pStart + 2.0 * beatSec, 0.20, sources); // D3
        this._schedulePizzNote(audioContext, songGain, 57, pStart + 2.0 * beatSec, 0.16, sources); // A3
        this._schedulePizzNote(audioContext, songGain, 45, pStart + 4.0 * beatSec, 0.20, sources); // A2
        this._schedulePizzNote(audioContext, songGain, 53, pStart + 4.0 * beatSec, 0.16, sources); // F3
      } else {
        this._schedulePizzNote(audioContext, songGain, 38, pStart, 0.24, sources); // D2
        this._schedulePizzNote(audioContext, songGain, 41, pStart, 0.18, sources); // F2
        this._schedulePizzNote(audioContext, songGain, 50, pStart + 2.0 * beatSec, 0.20, sources); // D3
        this._schedulePizzNote(audioContext, songGain, 57, pStart + 2.0 * beatSec, 0.16, sources); // A3
        this._schedulePizzNote(audioContext, songGain, 45, pStart + 4.0 * beatSec, 0.20, sources); // A2
        this._schedulePizzNote(audioContext, songGain, 53, pStart + 4.0 * beatSec, 0.16, sources); // F3
      }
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
    this._schedulePizzNote(audioContext, songGain, 40, bar9Start, 0.24, sources); // E2
    this._schedulePizzNote(audioContext, songGain, 43, bar9Start, 0.18, sources); // G2
    this._schedulePizzNote(audioContext, songGain, 52, bar9Start + 2.0 * beatSec, 0.20, sources); // E3
    this._schedulePizzNote(audioContext, songGain, 58, bar9Start + 2.0 * beatSec, 0.16, sources); // Bb3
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
    this._schedulePizzNote(audioContext, songGain, 46, bar10Start + 1.0 * beatSec, 0.22, sources); // Bb2
    this._schedulePizzNote(audioContext, songGain, 55, bar10Start + 1.0 * beatSec, 0.18, sources); // G3
    BOLERO_BAR_10.forEach((m, i) => {
      const t = bar10Start + bar10Times[i] * beatSec;
      const dur = (i < 5 ? bar10Times[i + 1] - bar10Times[i] : 0.72) * beatSec;
      this._scheduleHarpNote(audioContext, songGain, m, t, Math.max(0.5, dur * 1.1), 0.19, sources);
      this._scheduleViolinPadNote(audioContext, songGain, m, t, dur * 0.95, 0.10, sources);
    });

    // Bar 11: Final D-major Picardie resolution — snare hit, sustained D3/D4 strings, sweeping D-major harp flourish.
    const bar11Start = bar10Start + 3.6 * beatSec;
    this._scheduleSnareHit(audioContext, songGain, bar11Start, 1.0, sources);
    this._scheduleViolinPadNote(audioContext, songGain, 50, bar11Start, 3.6 * beatSec, 0.12, sources); // D3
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

  _scheduleHornNote(audioContext, dest, midi, startTime, durationSec, gainLevel, sources) {
    const freq = midiToFreq(midi);
    const attack = Math.min(0.065, durationSec * 0.2);
    const release = Math.min(0.18, durationSec * 0.25);
    const endTime = startTime + durationSec;

    const osc1 = audioContext.createOscillator();
    osc1.type = 'sawtooth';
    osc1.frequency.setValueAtTime(freq, startTime);

    const osc2 = audioContext.createOscillator();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(freq, startTime);

    const g1 = audioContext.createGain();
    g1.gain.value = 0.48;
    const g2 = audioContext.createGain();
    g2.gain.value = 0.52;

    const filter = audioContext.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(Math.min(2200, freq * 2.1), startTime);
    filter.frequency.linearRampToValueAtTime(Math.min(2800, freq * 3.1), startTime + attack * 1.4);
    filter.frequency.exponentialRampToValueAtTime(Math.max(420, freq * 1.65), endTime + 0.05);
    filter.Q.value = 0.9;

    const env = audioContext.createGain();
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(gainLevel, startTime + attack);
    env.gain.setValueAtTime(gainLevel * 0.88, Math.max(startTime + attack, endTime - release));
    env.gain.exponentialRampToValueAtTime(0.0001, endTime + 0.06);

    osc1.connect(g1);
    osc2.connect(g2);
    g1.connect(filter);
    g2.connect(filter);
    filter.connect(env);
    env.connect(dest);

    osc1.start(startTime);
    osc2.start(startTime);
    osc1.stop(endTime + 0.08);
    osc2.stop(endTime + 0.08);
    sources.push(osc1, osc2);
  }

  _scheduleBossaPluck(audioContext, dest, midi, startTime, durationSec, gainLevel, sources) {
    const freq = midiToFreq(midi);
    const osc1 = audioContext.createOscillator();
    osc1.type = 'triangle';
    osc1.frequency.setValueAtTime(freq, startTime);

    const osc2 = audioContext.createOscillator();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(freq * 2, startTime);

    const g2 = audioContext.createGain();
    g2.gain.value = 0.22;

    const filter = audioContext.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(Math.min(3600, freq * 4.5), startTime);
    filter.frequency.exponentialRampToValueAtTime(Math.max(380, freq * 1.4), startTime + durationSec);

    const env = audioContext.createGain();
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(gainLevel, startTime + 0.006);
    env.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec);

    osc1.connect(filter);
    osc2.connect(g2);
    g2.connect(filter);
    filter.connect(env);
    env.connect(dest);

    osc1.start(startTime);
    osc2.start(startTime);
    osc1.stop(startTime + durationSec + 0.03);
    osc2.stop(startTime + durationSec + 0.03);
    sources.push(osc1, osc2);
  }

  _scheduleShakerTick(audioContext, dest, startTime, accent, sources) {
    const noise = audioContext.createBufferSource();
    noise.buffer = this._getNoiseBuffer(audioContext);
    noise.loop = true;

    const hp = audioContext.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.setValueAtTime(5200, startTime);

    const env = audioContext.createGain();
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(0.038 * accent, startTime + 0.003);
    env.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.035);

    noise.connect(hp);
    hp.connect(env);
    env.connect(dest);
    noise.start(startTime, Math.random() * 1.5);
    noise.stop(startTime + 0.042);
    sources.push(noise);
  }

  _scheduleWarmDrumHit(audioContext, dest, midi, startTime, gainLevel, sources) {
    const freq = midiToFreq(midi);
    const osc = audioContext.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq * 1.25, startTime);
    osc.frequency.exponentialRampToValueAtTime(freq * 0.96, startTime + 0.12);

    const env = audioContext.createGain();
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(gainLevel, startTime + 0.006);
    env.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.34);

    osc.connect(env);
    env.connect(dest);
    osc.start(startTime);
    osc.stop(startTime + 0.36);
    sources.push(osc);
  }

  async _playConsensusSong(spec) {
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
      this.onSongTriggered(spec.title);
    }

    const songGain = audioContext.createGain();
    songGain.gain.value = 1.0;
    songGain.connect(outputNode);

    const sources = [];
    const now = audioContext.currentTime + 0.03;

    // Song-confirmed crystalline chime arpeggio
    const chimeNotes = spec.chime || [74, 77, 81, 86, 89, 93];
    chimeNotes.forEach((m, i) => {
      this._scheduleHarpNote(audioContext, songGain, m, now + i * 0.055, 0.65, 0.15, sources);
    });

    const themeStart = now + 0.72;
    const beatToSec = (beat) => {
      if (!spec.tempoSegments) {
        return beat * (60 / spec.bpm);
      }
      let sec = 0;
      let prev = 0;
      for (const seg of spec.tempoSegments) {
        if (beat <= prev) break;
        const end = Math.min(beat, seg.untilBeat);
        sec += (end - prev) * (60 / seg.bpm);
        prev = end;
      }
      return sec;
    };

    const noteTime = (beat) => themeStart + beatToSec(beat);
    const noteDurSec = (start, dur) => Math.max(0.06, beatToSec(start + dur) - beatToSec(start));
    const isHornBeat = (start) =>
      Array.isArray(spec.hornLeadRanges) &&
      spec.hornLeadRanges.some(([lo, hi]) => start >= lo && start < hi);

    let maxEndSec = 0;
    const trackEnd = (tSec) => {
      if (tSec > maxEndSec) maxEndSec = tSec;
    };

    // 1. Lead melody (with instrument handoffs where canonical score calls for harp or French horn)
    for (let i = 0; i < spec.melody.length; i++) {
      const n = spec.melody[i];
      const next = spec.melody[i + 1];
      const t = noteTime(n.start);
      const fullDur = noteDurSec(n.start, n.dur);
      const isRepeatedPitch = next && next.midi === n.midi && Math.abs((n.start + n.dur) - next.start) < 0.08;
      const articulatedDur = isRepeatedPitch ? Math.max(0.05, fullDur * 0.88) : Math.max(0.05, fullDur - 0.025);
      trackEnd(t - themeStart + fullDur + 0.35);

      if (typeof spec.harpLeadBeforeBeat === 'number' && n.start < spec.harpLeadBeforeBeat) {
        this._scheduleHarpNote(audioContext, songGain, n.midi, t, Math.max(0.55, fullDur * 1.15), 0.22, sources);
      } else if (isHornBeat(n.start)) {
        this._scheduleHornNote(audioContext, songGain, n.midi, t, articulatedDur, 0.21, sources);
      } else {
        this._scheduleOcarinaThemeNote(audioContext, songGain, n.midi, t, articulatedDur, sources, 0.30);
        if (spec.echoDelaySec && spec.echoGain) {
          this._scheduleOcarinaThemeNote(
            audioContext,
            songGain,
            n.midi,
            t + spec.echoDelaySec,
            Math.max(0.08, articulatedDur * 0.9),
            sources,
            spec.echoGain
          );
          trackEnd(t - themeStart + spec.echoDelaySec + articulatedDur + 0.3);
        }
      }
    }

    // 2. Optional extra canonical counter-lines (Requiem harp/glock/violin canon, Song of Soaring harmony, Elegy horn pedal)
    if (Array.isArray(spec.extraHarpLead)) {
      for (const n of spec.extraHarpLead) {
        const t = noteTime(n.start);
        const dur = noteDurSec(n.start, n.dur);
        this._scheduleHarpNote(audioContext, songGain, n.midi, t, Math.max(0.6, dur * 1.2), 0.21, sources);
        trackEnd(t - themeStart + dur + 0.5);
      }
    }
    if (Array.isArray(spec.extraGlockLead)) {
      for (const n of spec.extraGlockLead) {
        const t = noteTime(n.start);
        const dur = noteDurSec(n.start, n.dur);
        this._scheduleGlockNote(audioContext, songGain, n.midi, t, Math.max(0.55, dur * 1.1), 0.14, sources);
        trackEnd(t - themeStart + dur + 0.5);
      }
    }
    if (Array.isArray(spec.extraViolinLead)) {
      for (const n of spec.extraViolinLead) {
        const t = noteTime(n.start);
        const dur = noteDurSec(n.start, n.dur);
        this._scheduleViolinPadNote(audioContext, songGain, n.midi, t, dur, 0.08, sources);
        trackEnd(t - themeStart + dur + 0.4);
      }
    }
    if (Array.isArray(spec.extraOcarinaHarmony)) {
      for (const n of spec.extraOcarinaHarmony) {
        const t = noteTime(n.start);
        const dur = noteDurSec(n.start, n.dur);
        this._scheduleOcarinaThemeNote(audioContext, songGain, n.midi, t, dur, sources, n.gain ?? 0.2);
        trackEnd(t - themeStart + dur + 0.3);
      }
    }
    if (Array.isArray(spec.extraHornNotes)) {
      for (const n of spec.extraHornNotes) {
        const t = noteTime(n.start);
        const dur = noteDurSec(n.start, n.dur);
        this._scheduleHornNote(audioContext, songGain, n.midi, t, dur, n.gain ?? 0.14, sources);
        trackEnd(t - themeStart + dur + 0.3);
      }
    }
    if (Array.isArray(spec.extraDrums)) {
      for (const d of spec.extraDrums) {
        const t = noteTime(d.start);
        this._scheduleWarmDrumHit(audioContext, songGain, d.midi, t, d.gain ?? 0.18, sources);
        trackEnd(t - themeStart + 0.5);
      }
    }

    // 3. Accompaniment chords & grooves
    const padScale = spec.padGainScale ?? 1.0;
    for (const ch of spec.chords || []) {
      const t0 = noteTime(ch.start);
      const durSec = noteDurSec(ch.start, ch.dur);
      const notes = ch.notes || [];
      trackEnd(t0 - themeStart + durSec + 0.5);

      if (ch.style === 'pad') {
        const padNotes = typeof ch.bass === 'number' && !notes.includes(ch.bass)
          ? [ch.bass, ...notes]
          : notes;
        const perNoteGain = (0.14 / Math.max(1.8, Math.sqrt(padNotes.length))) * padScale;
        for (const m of padNotes) {
          this._scheduleViolinPadNote(audioContext, songGain, m, t0, durSec, perNoteGain, sources);
        }
      } else if (ch.style === 'harp-arp') {
        if (typeof ch.bass === 'number' && !notes.includes(ch.bass)) {
          this._scheduleHarpNote(audioContext, songGain, ch.bass, t0, Math.max(0.9, durSec * 0.9), 0.14, sources);
        }
        const stepBeats = notes.length > 0 ? ch.dur / notes.length : 0.5;
        notes.forEach((m, idx) => {
          const nt = noteTime(ch.start + idx * stepBeats);
          this._scheduleHarpNote(audioContext, songGain, m, nt, Math.max(0.55, durSec * 0.55), 0.11, sources);
        });
      } else if (ch.style === 'glock-arp') {
        const stepBeats = notes.length > 0 ? ch.dur / notes.length : 0.25;
        notes.forEach((m, idx) => {
          const nt = noteTime(ch.start + idx * stepBeats);
          this._scheduleGlockNote(audioContext, songGain, m, nt, 0.22, 0.08, sources);
        });
      } else if (ch.style === 'harp-chord') {
        const all = typeof ch.bass === 'number' && !notes.includes(ch.bass) ? [ch.bass, ...notes] : notes;
        all.forEach((m, idx) => {
          this._scheduleHarpNote(audioContext, songGain, m, t0 + idx * 0.018, Math.max(0.65, durSec * 0.95), 0.11, sources);
        });
      } else if (ch.style === 'roll') {
        const all = typeof ch.bass === 'number' && !notes.includes(ch.bass) ? [ch.bass, ...notes] : notes;
        all.forEach((m, idx) => {
          this._scheduleHarpNote(audioContext, songGain, m, t0 + idx * 0.09, Math.max(2.2, durSec * 1.1), idx === 0 ? 0.16 : 0.12, sources);
        });
        trackEnd(t0 - themeStart + all.length * 0.09 + 2.2);
      } else if (ch.style === 'pizz') {
        for (const m of notes) {
          this._schedulePizzNote(audioContext, songGain, m, t0, 0.11, sources);
        }
      } else if (ch.style === 'bossa') {
        const bass = typeof ch.bass === 'number' ? ch.bass : (notes[0] ? notes[0] - 12 : 53);
        const fifth = bass + 7;
        // Root-fifth dotted-quarter / eighth bossa bass
        this._schedulePizzNote(audioContext, songGain, bass, noteTime(ch.start), 0.22, sources);
        this._schedulePizzNote(audioContext, songGain, fifth, noteTime(ch.start + 1.5), 0.17, sources);
        this._schedulePizzNote(audioContext, songGain, bass, noteTime(ch.start + 2.0), 0.20, sources);
        this._schedulePizzNote(audioContext, songGain, fifth, noteTime(ch.start + 3.5), 0.16, sources);
        // Syncopated bossa nova chord comping (beats 0, 1.5, 3.0)
        for (const [offset, gainMul] of [[0, 1.0], [1.5, 0.85], [3.0, 0.8]]) {
          const ct = noteTime(ch.start + offset);
          notes.forEach((m, idx) => {
            this._scheduleBossaPluck(audioContext, songGain, m, ct + idx * 0.012, 0.42, 0.075 * gainMul, sources);
          });
        }
        // Light eighth-note brushed shaker across the 4-beat bar
        for (let s = 0; s < 8; s++) {
          this._scheduleShakerTick(audioContext, songGain, noteTime(ch.start + s * 0.5), s % 2 === 0 ? 1.0 : 0.55, sources);
        }
      }
    }

    const totalSec = 0.72 + maxEndSec + 0.6;
    const song = {
      audioContext,
      songGain,
      sources,
      cleanupTimer: setTimeout(() => {
        if (this._activeSong === song) {
          this._activeSong = null;
        }
        try { songGain.disconnect(); } catch (e) {}
      }, Math.ceil((totalSec + 0.5) * 1000)),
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
