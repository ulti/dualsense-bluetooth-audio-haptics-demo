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

let pitchDetector = null;
let detectorReadyPromise = null;

self.onmessage = async (e) => {
  const { action } = e.data;

  if (action === 'init') {
    const {
      sampleRate,
      modelUrl,
      swiftF0ModelUrl,
      jitMpeModelUrl,
      enableBasicPitch,
      enableHarmonicSalience,
      enableSwiftF0,
      enableFcpe,
      enableRmvpe,
      enableJitMpe,
      swiftF0ConfidenceThreshold,
    } = e.data;
    detectorReadyPromise = import('./pitch-detector.js')
      .then(({ PitchDetector }) => {
        pitchDetector = new PitchDetector({
          sampleRate,
          modelUrl,
          swiftF0ModelUrl,
          jitMpeModelUrl,
          enableBasicPitch,
          enableHarmonicSalience,
          enableSwiftF0,
          enableFcpe,
          enableRmvpe,
          enableJitMpe,
          swiftF0ConfidenceThreshold,
          onBasicPitchFrame: (frame) => {
            self.postMessage({ type: 'basic-pitch-frame', frame });
          },
          onHarmonicSalienceFrame: (frame) => {
            self.postMessage({ type: 'harmonic-salience-frame', frame });
          },
          onSwiftF0Frame: (frame) => {
            self.postMessage({ type: 'swift-f0-frame', frame });
          },
          onFcpeFrame: (frame) => {
            self.postMessage({ type: 'fcpe-frame', frame });
          },
          onRmvpeFrame: (frame) => {
            self.postMessage({ type: 'rmvpe-frame', frame });
          },
          onJitMpeFrame: (frame) => {
            self.postMessage({ type: 'jit-mpe-frame', frame });
          },
        });
      })
      .catch((err) => {
        console.error('[pitch-worker] Failed to initialize PitchDetector:', err);
        detectorReadyPromise = null;
      });
    await detectorReadyPromise;
    return;
  }

  if (action === 'process-audio') {
    try {
      if (pitchDetector) {
        const { samples, currentTime } = e.data;
        pitchDetector.processAudio(samples, currentTime);
      }
    } catch (err) {
      console.error('[pitch-worker] processAudio error:', err);
    } finally {
      self.postMessage({ type: 'audio-ack' });
    }
    return;
  }

  if (action === 'reset') {
    if (pitchDetector) {
      pitchDetector.reset();
    }
    return;
  }

  if (action === 'set-enabled') {
    if (detectorReadyPromise) {
      try { await detectorReadyPromise; } catch {}
    }
    if (!pitchDetector) return;
    if (typeof e.data.enableBasicPitch === 'boolean') {
      pitchDetector.enableBasicPitch = e.data.enableBasicPitch;
      if (e.data.enableBasicPitch) {
        pitchDetector.initBasicPitch();
      } else {
        pitchDetector.resetBasicPitch();
      }
    }
    if (typeof e.data.enableHarmonicSalience === 'boolean') {
      pitchDetector.enableHarmonicSalience = e.data.enableHarmonicSalience;
      if (!e.data.enableHarmonicSalience) {
        pitchDetector.resetHarmonicSalience();
      }
    }
    if (typeof e.data.enableSwiftF0 === 'boolean') {
      pitchDetector.enableSwiftF0 = e.data.enableSwiftF0;
      if (e.data.enableSwiftF0) {
        pitchDetector.initSwiftF0();
      } else {
        pitchDetector.resetSwiftF0();
      }
    }
    if (typeof e.data.enableFcpe === 'boolean') {
      pitchDetector.enableFcpe = e.data.enableFcpe;
      if (!e.data.enableFcpe && pitchDetector.fcpe) pitchDetector.fcpe.reset();
    }
    if (typeof e.data.enableRmvpe === 'boolean') {
      pitchDetector.enableRmvpe = e.data.enableRmvpe;
      if (!e.data.enableRmvpe && pitchDetector.rmvpe) pitchDetector.rmvpe.reset();
    }
    if (typeof e.data.enableJitMpe === 'boolean') {
      pitchDetector.enableJitMpe = e.data.enableJitMpe;
      if (e.data.enableJitMpe) {
        pitchDetector.initJitMpe();
      } else if (pitchDetector.jitMpe) {
        pitchDetector.jitMpe.reset();
      }
    }
    return;
  }

  if (action === 'load-f0-model') {
    if (detectorReadyPromise) {
      try { await detectorReadyPromise; } catch {}
    }
    if (!pitchDetector) return;
    const { mode, modelBytes } = e.data;
    try {
      const provider = await pitchDetector.initMelF0Model(mode, modelBytes);
      self.postMessage({ type: 'f0-model-ready', mode, provider });
    } catch (err) {
      self.postMessage({
        type: 'f0-model-error',
        mode,
        error: err && err.message ? err.message : String(err),
      });
    }
  }
};
