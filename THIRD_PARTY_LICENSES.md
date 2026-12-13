# Third-Party Licenses

This document lists the third-party software libraries and pretrained machine learning model weights bundled or referenced by this project, along with their copyright notices and license terms.

---

## JIT-MPE (`public/model/jit-mpe.onnx`, streaming implementation in `jit-mpe.js`)
- **Source:** https://github.com/Frieve-A/jit-mpe
- **Copyright:** Copyright (c) 2026 Yoshiyuki Kobayashi (Frieve-A)
- **License:** MIT License (covers both code and released model weights)
- **Training Data Note:** Upstream documents all training datasets as CC BY 4.0 / CC BY 3.0.

## SwiftF0 (`public/model/swift-f0.onnx`)
- **Source:** https://github.com/lars76/swift-f0
- **Copyright:** Copyright (c) 2025-2026 Lars Nieradzik
- **License:** MIT License

## FCPE (`public/model/fcpe.onnx`, optional on-demand download; streaming engine in `mel-f0-engine.js`)
- **Source:** https://github.com/CNChTu/FCPE (`torchfcpe/assets/fcpe_c_v001.pt`, exported to FP16-weight ONNX)
- **Copyright:** Copyright (c) 2023 CN_ChiTu
- **License:** MIT License (note: specifically uses the MIT-licensed `fcpe_c_v001.pt` checkpoint bundled in `CNChTu/FCPE`, NOT the separate CC-BY-NC-SA-4.0 `DDSP-200K` checkpoint)

## RMVPE (`public/model/rmvpe.onnx.part0`–`part2`, optional on-demand download; streaming engine in `mel-f0-engine.js`)
- **Architecture Source:** https://github.com/Dream-High/RMVPE (Apache-2.0 License, https://www.apache.org/licenses/LICENSE-2.0)
- **Pretrained Weights Source:** https://huggingface.co/lj1995/VoiceConversionWebUI (`rmvpe.pt`, from https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI, exported to weight-only INT8 ONNX)
- **License:** Apache-2.0 License (architecture) + MIT License (RVC pretrained weights)

## Basic Pitch (`@spotify/basic-pitch` and bundled model weights)
- **Source:** https://github.com/spotify/basic-pitch-ts
- **Copyright:** Copyright (c) Spotify AB
- **License:** Apache-2.0 License (https://www.apache.org/licenses/LICENSE-2.0)

## TensorFlow.js (`@tensorflow/tfjs`, transitive runtime dependency of `@spotify/basic-pitch`)
- **Source:** https://github.com/tensorflow/tfjs
- **Copyright:** Copyright (c) Google LLC / The TensorFlow Authors
- **License:** Apache-2.0 License (https://www.apache.org/licenses/LICENSE-2.0)

## Beat This! Live Zero (`public/model/beat_this_live_zero.onnx`, streaming implementation in `beat-this-live.js`)
- **Source:** https://github.com/CPJKU/beat_this_live
- **Copyright:** Copyright (c) 2026 Institute of Computational Perception, JKU Linz, Austria
- **License:** MIT License (covers both code and published model weights)
- **Training Data Note:** Per upstream README, some underlying training audio files are copyrighted or under limited Creative Commons licenses; users should assess whether this impacts their specific use case.

## libopus-wasm (`libopus-wasm`, wrapping `libopus`)
- **Source:** https://github.com/openclaw/libopus-wasm (wrapping https://opus-codec.org/)
- **Copyright:** Copyright (c) 2026 openclaw; `libopus` Copyright (c) Xiph.Org Foundation and contributors
- **License:** MIT License (`libopus` is licensed under BSD-3-Clause)

## ONNX Runtime Web (`onnxruntime-web`)
- **Source:** https://github.com/microsoft/onnxruntime
- **Copyright:** Copyright (c) Microsoft Corporation
- **License:** MIT License

---

## MIT License Permission Notice

Applies to the MIT-licensed components listed above:

> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.
