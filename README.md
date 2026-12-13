# DullShark

Browser-based **PlayStation DualSense Bluetooth WebHID** audio streaming, HD haptics, beat/pitch waterfall visualizer, and 3D motion telemetry app.

## Features

- **Bluetooth Audio & HD Haptics over WebHID:** Streams Opus-encoded stereo audio and low-pass filtered HD haptics directly to a Bluetooth-connected DualSense (speaker or 3.5 mm headset output) with adjustable volume, haptic gain, and interactive low-pass cutoff filter (with 150 Hz detent).
- **Audio & Beat-Reactive LEDs:** Real-time lightbar, player LEDs, and mute indicator synced to audio energy and detected beats/downbeats.
- **Full-Screen Spectral Waterfall & 88-Key Interactive Piano:**
  - **FFT:** DullShark-gradient log-frequency spectrum.
  - **Beats:** *Beat This! Live Zero* (ONNX) or *SuperFlux + PLL* with live BPM readout.
  - **Polyphonic Notes:** *JIT-MPE*, *Spotify Basic Pitch*, or *Harmonic Salience*.
  - **Fundamental Frequency (F0):** *SwiftF0* built in, plus optional on-demand cached *FCPE* and *RMVPE* (WebGPU/WASM).
- **3D Motion & Input Visualizer:** Live WebGL tessellated DualSense reflecting 6-axis IMU orientation, sticks, triggers, buttons, multi-touch touchpad triangles, and scrolling audio/haptic triangle waveforms.
- **DualSense Virtual Cursor & UI Haptics:** Navigate sliders, dropdowns, resize handles, and the piano keyboard directly from the DualSense left stick, touchpad, D-pad, and Cross button with tactile haptics.
- **Built-in Ocarina Synth Easter Egg:** Play all **21 canonical *Ocarina of Time* & *Majora's Mask* songs** using `L1` (D5), `R1` (F5), `Circle` (A5), `Square` (B5), and `Triangle` (D6).
- **Persistent Settings & Performance HUD:** Settings persist automatically in `localStorage`; right-click anywhere on the page to toggle the Performance HUD.

## Requirements

- A Chromium-based browser with **WebHID** support (Chrome or Edge on desktop).
- A **DualSense** controller paired over **Bluetooth**.
- Serve over `https://` or `http://localhost` (required by WebHID and `getDisplayMedia`).

## Development

```bash
npm ci
npm run dev
```

Type-check and build for production:

```bash
npm run type-check
npm run build
npm run preview
```

## Third-Party Licenses

See [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md) for all bundled libraries and pretrained model weights.
