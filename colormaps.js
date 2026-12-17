/**
 * @fileoverview DualSense-optimized 8-stop cycling colormaps for the DullShark logo,
 * LED lightbar, 3D controller mosaic, and waterfall visualizer.
 *
 * Every colormap is a seamless 8-stop loop (`t = 0..1`, `stops[7][1] === stops[0][1]`)
 * tuned for vivid DualSense RGB lightbar output: high chroma (never gray or washed-out
 * white, even at linear RGB midpoints) and bright enough to read cleanly without muddy darks.
 */

export const DEFAULT_COLORMAP_STOPS = [
  [0.00, [0, 215, 255]],   // Electric cyan (beat 1 / downbeat)
  [0.14, [0, 96, 255]],    // Electric cobalt blue
  [0.28, [160, 0, 255]],   // Vivid violet
  [0.44, [255, 0, 132]],   // Hot DullShark pink
  [0.60, [232, 0, 44]],    // Neon ruby crimson
  [0.74, [32, 18, 128]],   // Deep abyssal ocean trough
  [0.87, [0, 224, 188]],   // Electric aqua-teal
  [1.00, [0, 215, 255]],   // Seamless wrap back to electric cyan
];

/**
 * Convert HSV (h in degrees, s in 0..1, v in 0..1) to [R, G, B] in 0..255.
 */
function hsvToRgb(hDeg, s, v) {
  const h = ((hDeg % 360) + 360) % 360;
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r = 0, g = 0, b = 0;
  if (h < 60)       { r = c; g = x; b = 0; }
  else if (h < 120) { r = x; g = c; b = 0; }
  else if (h < 180) { r = 0; g = c; b = x; }
  else if (h < 240) { r = 0; g = x; b = c; }
  else if (h < 300) { r = x; g = 0; b = c; }
  else              { r = c; g = 0; b = x; }
  return [
    Math.round((r + m) * 255),
    Math.round((g + m) * 255),
    Math.round((b + m) * 255),
  ];
}

/**
 * Build an 8-stop seamless loop from 7 [hDeg, s, v] specs (stop 7 wraps to stop 0).
 */
function makeHsvLoop(specs, positions = [0.00, 0.14, 0.28, 0.43, 0.57, 0.72, 0.86, 1.00]) {
  const colors = specs.map(([h, s, v]) => hsvToRgb(h, s, v));
  const stops = [];
  for (let i = 0; i < 7; i++) {
    stops.push([positions[i], colors[i]]);
  }
  stops.push([1.00, [...colors[0]]]);
  return stops;
}

/**
 * Build an 8-stop seamless loop from 7 [r, g, b] colors.
 */
function makeRgbLoop(colors, positions = [0.00, 0.14, 0.28, 0.43, 0.57, 0.72, 0.86, 1.00]) {
  const stops = [];
  for (let i = 0; i < 7; i++) {
    stops.push([positions[i], colors[i]]);
  }
  stops.push([1.00, [...colors[0]]]);
  return stops;
}

/**
 * Hand-crafted signature colormaps designed specifically for vivid DualSense LEDs.
 * Every consecutive stop stays within ~75 deg on the hue wheel so linear RGB
 * interpolation never passes through gray, white, or dark mud.
 */
const SIGNATURE_COLORMAPS = [
  // Cyan / Synthwave / Ocean family
  {
    name: 'Cyber Miami',
    hueAnchor: 185,
    stops: makeRgbLoop([
      [0, 245, 228], [0, 168, 255], [96, 42, 255], [220, 12, 255],
      [255, 16, 148], [164, 18, 255], [0, 184, 255],
    ]),
  },
  {
    name: 'Arctic Plasma',
    hueAnchor: 195,
    stops: makeRgbLoop([
      [0, 238, 255], [8, 152, 255], [32, 72, 255], [124, 18, 255],
      [36, 118, 255], [0, 208, 238], [10, 248, 194],
    ]),
  },
  {
    name: 'Bioluminescence',
    hueAnchor: 172,
    stops: makeRgbLoop([
      [0, 255, 184], [0, 224, 245], [0, 132, 255], [52, 42, 255],
      [0, 148, 248], [0, 236, 172], [44, 255, 128],
    ]),
  },
  {
    name: 'Laser Reef',
    hueAnchor: 165,
    stops: makeRgbLoop([
      [0, 246, 164], [0, 212, 255], [48, 104, 255], [164, 18, 255],
      [255, 16, 172], [116, 36, 255], [0, 224, 218],
    ]),
  },
  {
    name: 'Deep Lagoon',
    hueAnchor: 190,
    stops: makeRgbLoop([
      [0, 218, 242], [0, 148, 255], [18, 82, 252], [0, 176, 224],
      [0, 238, 186], [28, 244, 142], [0, 230, 214],
    ]),
  },

  // Emerald / Acid / Aurora family
  {
    name: 'Aurora Borealis',
    hueAnchor: 145,
    stops: makeRgbLoop([
      [14, 255, 134], [0, 238, 204], [0, 168, 255], [104, 38, 255],
      [188, 16, 255], [0, 182, 255], [0, 246, 182],
    ]),
  },
  {
    name: 'Emerald Venom',
    hueAnchor: 132,
    stops: makeRgbLoop([
      [12, 255, 86], [0, 236, 152], [0, 228, 220], [0, 198, 168],
      [62, 252, 44], [164, 255, 12], [78, 255, 38],
    ]),
  },
  {
    name: 'Acid Lime',
    hueAnchor: 102,
    stops: makeRgbLoop([
      [172, 255, 8], [86, 255, 18], [8, 248, 118], [0, 232, 196],
      [48, 252, 76], [218, 255, 10], [255, 218, 8],
    ]),
  },
  {
    name: 'Jade Voltage',
    hueAnchor: 152,
    stops: makeRgbLoop([
      [0, 244, 136], [0, 218, 212], [0, 152, 255], [0, 224, 188],
      [42, 254, 104], [134, 255, 36], [16, 250, 120],
    ]),
  },
  {
    name: 'Toxic Mint',
    hueAnchor: 120,
    stops: makeRgbLoop([
      [44, 255, 68], [0, 250, 164], [0, 220, 250], [0, 246, 146],
      [118, 255, 22], [202, 255, 14], [92, 255, 42],
    ]),
  },

  // Solar / Gold / Citrus family
  {
    name: 'Solar Flare',
    hueAnchor: 38,
    stops: makeRgbLoop([
      [255, 212, 8], [255, 138, 0], [255, 42, 10], [248, 8, 68],
      [255, 82, 8], [255, 168, 4], [255, 236, 18],
    ]),
  },
  {
    name: 'Citrus Zest',
    hueAnchor: 68,
    stops: makeRgbLoop([
      [255, 228, 10], [192, 255, 12], [82, 254, 34], [180, 255, 16],
      [255, 196, 8], [255, 122, 8], [255, 182, 8],
    ]),
  },
  {
    name: 'Golden Hour',
    hueAnchor: 32,
    stops: makeRgbLoop([
      [255, 198, 14], [255, 124, 12], [255, 48, 38], [255, 20, 114],
      [255, 76, 32], [255, 154, 10], [255, 224, 20],
    ]),
  },
  {
    name: 'Mango Tango',
    hueAnchor: 46,
    stops: makeRgbLoop([
      [255, 186, 8], [255, 108, 10], [255, 28, 56], [255, 14, 134],
      [255, 72, 24], [255, 164, 8], [244, 234, 10],
    ]),
  },
  {
    name: 'Honeycomb Pulse',
    hueAnchor: 52,
    stops: makeRgbLoop([
      [255, 208, 10], [255, 148, 6], [248, 84, 8], [255, 132, 8],
      [255, 194, 8], [224, 248, 12], [255, 226, 14],
    ]),
  },

  // Magma / Crimson / Sunset family
  {
    name: 'Molten Lava',
    hueAnchor: 12,
    stops: makeRgbLoop([
      [255, 34, 8], [255, 98, 0], [255, 178, 6], [255, 92, 0],
      [242, 16, 18], [224, 8, 64], [250, 24, 20],
    ]),
  },
  {
    name: 'Synthwave Sunset',
    hueAnchor: 344,
    stops: makeRgbLoop([
      [255, 206, 10], [255, 102, 16], [255, 18, 94], [224, 10, 214],
      [134, 18, 255], [244, 16, 142], [255, 118, 14],
    ]),
  },
  {
    name: 'Crimson Gold',
    hueAnchor: 6,
    stops: makeRgbLoop([
      [248, 12, 44], [255, 64, 10], [255, 152, 8], [255, 216, 14],
      [255, 112, 10], [246, 18, 58], [232, 10, 96],
    ]),
  },
  {
    name: 'Tropical Coral',
    hueAnchor: 356,
    stops: makeRgbLoop([
      [255, 58, 44], [255, 132, 22], [255, 198, 18], [255, 110, 32],
      [255, 24, 104], [246, 26, 164], [255, 42, 78],
    ]),
  },
  {
    name: 'Ruby Ember',
    hueAnchor: 350,
    stops: makeRgbLoop([
      [246, 10, 56], [255, 46, 18], [255, 116, 10], [255, 38, 46],
      [236, 8, 112], [202, 12, 180], [242, 12, 84],
    ]),
  },

  // Hot Pink / Magenta / Neon Tokyo family
  {
    name: 'Neon Tokyo',
    hueAnchor: 320,
    stops: makeRgbLoop([
      [255, 12, 148], [224, 14, 255], [96, 32, 255], [0, 174, 255],
      [0, 244, 224], [64, 108, 255], [216, 16, 255],
    ]),
  },
  {
    name: 'Hyper Magenta',
    hueAnchor: 308,
    stops: makeRgbLoop([
      [255, 12, 192], [204, 16, 255], [116, 24, 255], [218, 14, 246],
      [255, 16, 124], [255, 52, 72], [255, 14, 158],
    ]),
  },
  {
    name: 'Electric Berry',
    hueAnchor: 328,
    stops: makeRgbLoop([
      [255, 16, 112], [255, 12, 186], [186, 18, 255], [98, 32, 255],
      [182, 14, 244], [255, 22, 144], [250, 34, 62],
    ]),
  },
  {
    name: 'Orchid Flame',
    hueAnchor: 300,
    stops: makeRgbLoop([
      [228, 18, 255], [255, 16, 162], [255, 48, 48], [255, 138, 10],
      [255, 32, 112], [186, 18, 255], [122, 32, 255],
    ]),
  },
  {
    name: 'Neon Cherry',
    hueAnchor: 338,
    stops: makeRgbLoop([
      [255, 16, 82], [255, 24, 146], [238, 14, 226], [255, 22, 122],
      [255, 64, 28], [255, 134, 12], [255, 26, 56],
    ]),
  },

  // Ultraviolet / Royal / Nebula family
  {
    name: 'Ultraviolet',
    hueAnchor: 274,
    stops: makeRgbLoop([
      [164, 18, 255], [88, 38, 255], [18, 126, 255], [0, 224, 255],
      [74, 52, 255], [212, 14, 255], [255, 16, 174],
    ]),
  },
  {
    name: 'Deep Nebula',
    hueAnchor: 262,
    stops: makeRgbLoop([
      [132, 24, 255], [208, 16, 255], [255, 16, 152], [192, 14, 248],
      [72, 48, 255], [12, 150, 255], [82, 38, 255],
    ]),
  },
  {
    name: 'Royal Sapphire',
    hueAnchor: 228,
    stops: makeRgbLoop([
      [18, 106, 255], [0, 198, 255], [0, 244, 212], [12, 164, 255],
      [78, 48, 255], [156, 22, 255], [56, 68, 255],
    ]),
  },
  {
    name: 'Cosmic Prism',
    hueAnchor: 248,
    stops: makeRgbLoop([
      [88, 38, 255], [0, 184, 255], [0, 250, 164], [164, 255, 16],
      [255, 166, 8], [255, 18, 118], [188, 18, 255],
    ]),
  },
  {
    name: 'Retro Arcade',
    hueAnchor: 210,
    stops: makeRgbLoop([
      [0, 192, 255], [0, 255, 148], [234, 255, 8], [255, 128, 6],
      [255, 16, 88], [212, 14, 255], [52, 82, 255],
    ]),
  },
  {
    name: 'Full Prism Warm',
    hueAnchor: 20,
    stops: makeRgbLoop([
      [255, 22, 38], [255, 148, 6], [236, 255, 8], [16, 254, 114],
      [0, 208, 255], [134, 28, 255], [255, 16, 148],
    ]),
  },
  {
    name: 'Full Prism Cool',
    hueAnchor: 178,
    stops: makeRgbLoop([
      [0, 232, 255], [32, 102, 255], [186, 16, 255], [255, 18, 124],
      [255, 142, 8], [198, 255, 10], [8, 250, 156],
    ]),
  },
  {
    name: 'Peacock Jewel',
    hueAnchor: 182,
    stops: makeRgbLoop([
      [0, 226, 212], [0, 156, 255], [68, 56, 255], [156, 18, 255],
      [0, 174, 252], [0, 240, 156], [84, 254, 72],
    ]),
  },
  {
    name: 'Fire & Ice',
    hueAnchor: 198,
    stops: makeRgbLoop([
      [0, 228, 255], [24, 112, 255], [168, 18, 255], [255, 16, 82],
      [255, 116, 8], [228, 255, 12], [0, 248, 184],
    ]),
  },
  {
    name: 'Electric Spring',
    hueAnchor: 112,
    stops: makeRgbLoop([
      [68, 255, 42], [0, 244, 168], [0, 202, 255], [0, 238, 192],
      [134, 255, 18], [246, 240, 10], [162, 255, 12],
    ]),
  },
  {
    name: 'Velvet Violet',
    hueAnchor: 286,
    stops: makeRgbLoop([
      [196, 16, 255], [124, 28, 255], [52, 78, 255], [148, 20, 255],
      [244, 14, 218], [255, 20, 130], [228, 14, 240],
    ]),
  },
];

/**
 * Generate a rich, pairwise-distinct procedural set of DualSense-safe 8-stop colormaps
 * across multiple color-harmony families so all 205 logo triangles feel unique and vivid.
 * Every adjacent hue transition stays <= 78 deg so linear RGB midpoints stay brightly
 * saturated (no muddy darks, no gray or washed-out white).
 */
function generateProceduralColormaps(neededCount) {
  const out = [];

  // Family 1: Full-spectrum 360-degree vivid sweeps (24 entries: 12 CW + 12 CCW)
  for (let dir = 0; dir < 2; dir++) {
    const sign = dir === 0 ? 1 : -1;
    for (let k = 0; k < 12; k++) {
      const startH = (k * 30 + (dir === 0 ? 8 : 23)) % 360;
      const sat = dir === 0 ? 0.98 : 0.92;
      const val = dir === 0 ? 1.00 : 0.95;
      const specs = [];
      for (let i = 0; i < 7; i++) {
        const h = startH + sign * (i * (360 / 7));
        const vMod = i % 2 === 0 ? val : Math.max(0.86, val - 0.08);
        specs.push([h, sat, vMod]);
      }
      out.push({
        name: `Spectrum ${dir === 0 ? 'Drift' : 'Reverse'} ${k + 1}`,
        hueAnchor: startH,
        stops: makeHsvLoop(specs),
      });
    }
  }

  // Family 2: Analogous tight, medium, and wide vivid ribbons (54 entries: 18 hues x 3 spans)
  const ribbonSpans = [48, 86, 136];
  for (let spanIdx = 0; spanIdx < ribbonSpans.length; spanIdx++) {
    const span = ribbonSpans[spanIdx];
    for (let k = 0; k < 18; k++) {
      const baseH = (k * 20 + spanIdx * 7) % 360;
      const offsets = [0, 0.34, 0.70, 1.0, 0.76, 0.42, 0.14];
      const satBase = spanIdx === 1 ? 0.92 : 0.98;
      const specs = offsets.map((f, i) => [
        baseH + (f - 0.35) * span,
        Math.max(0.86, satBase - (i % 3 === 1 ? 0.05 : 0)),
        i === 3 ? 1.0 : (i % 2 === 0 ? 0.97 : 0.87),
      ]);
      out.push({
        name: `Ribbon ${k + 1}-${spanIdx + 1}`,
        hueAnchor: baseH,
        stops: makeHsvLoop(specs),
      });
    }
  }

  // Family 3: Skewed 360-degree weighted loops (36 entries: emphasizes 2 hero hues while wrapping smoothly)
  const skewOffsets = [
    [0, 32, 74, 138, 206, 272, 320],
    [0, 58, 124, 186, 232, 268, 314],
    [0, -34, -76, -142, -210, -274, -322],
  ];
  for (let style = 0; style < skewOffsets.length; style++) {
    const offs = skewOffsets[style];
    for (let k = 0; k < 12; k++) {
      const h0 = (k * 30 + style * 11 + 4) % 360;
      const sat = style === 1 ? 0.92 : 0.98;
      const specs = offs.map((d, i) => [
        h0 + d,
        Math.max(0.86, sat - (i % 2 === 1 ? 0.04 : 0)),
        i === 0 || i === 3 ? 1.0 : 0.90,
      ]);
      out.push({
        name: `Prism Accent ${k + 1}-${style + 1}`,
        hueAnchor: h0,
        stops: makeHsvLoop(specs),
      });
    }
  }

  // Family 4: Warm-cool perimeter sweeps (36 entries: 170-210 deg sweeping back along the rim, max step <= 70 deg)
  const arcWidths = [165, 198, -182];
  for (let variant = 0; variant < arcWidths.length; variant++) {
    const arc = arcWidths[variant];
    const fracs = [0, 0.30, 0.65, 1.0, 0.72, 0.38, 0.12];
    for (let k = 0; k < 12; k++) {
      const h0 = (k * 30 + variant * 9 + 14) % 360;
      const sat = variant === 2 ? 0.90 : 0.98;
      const specs = fracs.map((f, i) => [
        h0 + f * arc,
        Math.max(0.86, sat - (i % 3 === 2 ? 0.04 : 0)),
        i % 2 === 0 ? 0.99 : 0.89,
      ]);
      out.push({
        name: `Horizon ${k + 1}-${variant + 1}`,
        hueAnchor: h0,
        stops: makeHsvLoop(specs),
      });
    }
  }

  // Family 5: Asymmetric pulse-paced 360-degree & wide-arc neon loops (36+ entries)
  const asymPositions = [0.00, 0.10, 0.24, 0.42, 0.56, 0.74, 0.88, 1.00];
  for (let pass = 0; pass < 3 && out.length < neededCount; pass++) {
    for (let k = 0; k < 12 && out.length < neededCount; k++) {
      const h0 = (k * 30 + pass * 13 + 19) % 360;
      let hues;
      if (pass === 0) {
        hues = [0, 44, 102, 168, 224, 280, 326].map((d) => h0 + d);
      } else if (pass === 1) {
        hues = [0, -48, -108, -172, -230, -286, -330].map((d) => h0 + d);
      } else {
        hues = [0, 38, 84, 134, 96, 52, 18].map((d) => h0 + d);
      }
      const sat = pass === 2 ? 0.90 : 0.97;
      const specs = hues.map((h, i) => [
        h,
        Math.max(0.86, sat - (i === 3 ? 0.04 : 0)),
        i === 0 || i === 3 ? 1.0 : 0.88 + (i % 2) * 0.08,
      ]);
      out.push({
        name: `Pulse Wave ${k + 1}-${pass + 1}`,
        hueAnchor: h0,
        stops: makeHsvLoop(specs, asymPositions),
      });
    }
  }

  return out;
}

/**
 * Sample any 8-stop colormap at normalized phase in [0, 1).
 * @param {Array<[number, [number, number, number]]>} stops
 * @param {number} phase
 * @returns {[number, number, number]}
 */
export function sampleColormapStops(stops, phase) {
  const list = stops && stops.length >= 2 ? stops : DEFAULT_COLORMAP_STOPS;
  const t = ((phase % 1) + 1) % 1;
  for (let i = 0; i < list.length - 1; i++) {
    const [t0, c0] = list[i];
    const [t1, c1] = list[i + 1];
    if (t <= t1 || i === list.length - 2) {
      const f = Math.max(0, Math.min(1, (t - t0) / Math.max(1e-6, t1 - t0)));
      return [
        c0[0] + (c1[0] - c0[0]) * f,
        c0[1] + (c1[1] - c0[1]) * f,
        c0[2] + (c1[2] - c0[2]) * f,
      ];
    }
  }
  return [...list[0][1]];
}

/**
 * Build an ordered catalog of `tris.length` distinct colormaps mapped 1:1 onto the
 * DullShark logo triangles, with `DEFAULT_COLORMAP_STOPS` pinned to `defaultIndex`
 * (the lower-left corner triangle).
 *
 * Remaining colormaps are sorted by hue family and mapped spatially across the logo
 * so sweeping across the letters explores a rich, intuitive landscape of palettes.
 */
export function buildLogoColormapCatalog(tris, defaultIndex) {
  const count = tris.length;
  const neededOthers = Math.max(0, count - 1);

  const pool = [...SIGNATURE_COLORMAPS, ...generateProceduralColormaps(neededOthers + 16)];
  const others = pool.slice(0, neededOthers);

  // Order other colormaps around the color wheel starting near cyan (~190 deg)
  // so exploring rightward from the default DullShark lower-left triangle flows smoothly.
  const hueKey = (h) => (((h - 190) % 360) + 360) % 360;
  others.sort((a, b) => hueKey(a.hueAnchor) - hueKey(b.hueAnchor));

  // Order non-default triangles primarily left-to-right (tx) and bottom-to-top (-ty)
  const otherTriIndices = [];
  for (let i = 0; i < count; i++) {
    if (i !== defaultIndex) otherTriIndices.push(i);
  }
  otherTriIndices.sort((a, b) => {
    const ta = tris[a];
    const tb = tris[b];
    if (Math.abs(ta.tx - tb.tx) > 0.004) return ta.tx - tb.tx;
    return (tb.p0y + tb.p1y + tb.p2y) - (ta.p0y + ta.p1y + ta.p2y);
  });

  const catalog = new Array(count);
  catalog[defaultIndex] = {
    name: 'DullShark',
    stops: DEFAULT_COLORMAP_STOPS,
  };
  for (let k = 0; k < otherTriIndices.length; k++) {
    const entry = others[k];
    catalog[otherTriIndices[k]] = {
      name: entry.name,
      stops: entry.stops,
    };
  }
  return catalog;
}
