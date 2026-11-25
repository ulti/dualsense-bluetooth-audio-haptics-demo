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
      enablePitchYin,
      enableBasicPitch,
      enableHarmonicSalience,
      enableSwiftF0,
      yinFrameSize,
      yinMinFreq,
      yinMaxFreq,
      yinBand,
      yinConfidenceThreshold,
      swiftF0ConfidenceThreshold,
    } = e.data;
    detectorReadyPromise = import('./pitch-detector.js').then(({ PitchDetector }) => {
      pitchDetector = new PitchDetector({
        sampleRate,
        modelUrl,
        swiftF0ModelUrl,
        enablePitchYin,
        enableBasicPitch,
        enableHarmonicSalience,
        enableSwiftF0,
        yinFrameSize,
        yinMinFreq,
        yinMaxFreq,
        yinBand,
        yinConfidenceThreshold,
        swiftF0ConfidenceThreshold,
        onPitchYinFrame: (frame) => {
          self.postMessage({ type: 'pitch-yin-frame', frame });
        },
        onBasicPitchFrame: (frame) => {
          self.postMessage({ type: 'basic-pitch-frame', frame });
        },
        onHarmonicSalienceFrame: (frame) => {
          self.postMessage({ type: 'harmonic-salience-frame', frame });
        },
        onSwiftF0Frame: (frame) => {
          self.postMessage({ type: 'swift-f0-frame', frame });
        },
      });
    });
    await detectorReadyPromise;
    return;
  }

  if (action === 'process-audio') {
    if (pitchDetector) {
      const { samples, currentTime } = e.data;
      pitchDetector.processAudio(samples, currentTime);
    }
    self.postMessage({ type: 'audio-ack' });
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
      await detectorReadyPromise;
    }
    if (!pitchDetector) return;
    if (typeof e.data.enableBasicPitch === 'boolean') {
      pitchDetector.enableBasicPitch = e.data.enableBasicPitch;
      if (e.data.enableBasicPitch) pitchDetector.initBasicPitch();
    }
    if (typeof e.data.enablePitchYin === 'boolean') {
      pitchDetector.enablePitchYin = e.data.enablePitchYin;
      if (e.data.enablePitchYin) pitchDetector.initEssentia();
    }
    if (typeof e.data.enableHarmonicSalience === 'boolean') {
      pitchDetector.enableHarmonicSalience = e.data.enableHarmonicSalience;
    }
    if (typeof e.data.enableSwiftF0 === 'boolean') {
      pitchDetector.enableSwiftF0 = e.data.enableSwiftF0;
      if (e.data.enableSwiftF0) pitchDetector.initSwiftF0();
    }
  }
};
