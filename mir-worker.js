/**
 * @fileoverview Dedicated Web Worker hosting the real-time MIR engines
 * (Speech VAD, Vocals, Chords/Key, Instruments/Events).
 */

if (typeof globalThis.window === 'undefined') {
  globalThis.window = globalThis;
}
if (typeof globalThis.document === 'undefined' && typeof OffscreenCanvas !== 'undefined') {
  globalThis.document = {
    createElement: (tag) => (tag === 'canvas' ? new OffscreenCanvas(1, 1) : {}),
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementsByTagName: () => [],
    currentScript: null,
  };
}

let mirEngine = null;
let readyPromise = null;

self.onmessage = async (e) => {
  const { action } = e.data || {};

  if (action === 'init') {
    const { sampleRate, config, modelUrls } = e.data;
    readyPromise = import('./mir-analyzers.js')
      .then(({ MirEngine }) => {
        mirEngine = new MirEngine({
          sampleRate,
          config,
          modelUrls,
          onFrame: (data) => {
            self.postMessage({ type: 'mir-frame', data });
          },
          onStatus: (status) => {
            self.postMessage({ type: 'mir-status', status });
          },
        });
      })
      .catch((err) => {
        console.error('[mir-worker] Failed to initialize MirEngine:', err);
        readyPromise = null;
      });
    await readyPromise;
    return;
  }

  if (action === 'process-audio') {
    try {
      if (mirEngine) {
        const { left, right, currentTime } = e.data;
        mirEngine.processAudio(left, right, currentTime);
      }
    } catch (err) {
      console.error('[mir-worker] processAudio error:', err);
    } finally {
      self.postMessage({ type: 'audio-ack' });
    }
    return;
  }

  if (action === 'set-config') {
    if (readyPromise) {
      try { await readyPromise; } catch {}
    }
    if (mirEngine && e.data.config) {
      mirEngine.setConfig(e.data.config);
    }
    return;
  }

  if (action === 'reset') {
    if (mirEngine) {
      mirEngine.reset();
    }
  }
};
