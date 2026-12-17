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

## Silero VAD v5 (`public/model/silero_vad.onnx`, streaming implementation in `mir-analyzers.js`)
- **Source:** https://github.com/snakers4/silero-vad
- **Copyright:** Copyright (c) 2020–present Silero Team
- **License:** MIT License

## FireRedVAD AED (`public/model/fireredvad_aed.onnx`, `public/model/fireredvad_cmvn.ark`, streaming implementation in `mir-analyzers.js`)
- **Source:** https://github.com/FireRedTeam/FireRedVAD (https://huggingface.co/FireRedTeam/FireRedVAD)
- **Copyright:** Copyright (c) 2026 Xiaohongshu / FireRedTeam
- **License:** Apache-2.0 License (https://www.apache.org/licenses/LICENSE-2.0)

## YAMNet (`public/model/yamnet.onnx`, `public/model/yamnet_class_map.csv`, streaming implementation in `mir-analyzers.js`)
- **Upstream Source:** https://github.com/tensorflow/models/tree/master/research/audioset/yamnet (ONNX export from https://huggingface.co/audiomagic/yamnet-onnx)
- **Copyright:** Copyright (c) Google LLC / The TensorFlow Authors
- **License:** Apache-2.0 License (https://www.apache.org/licenses/LICENSE-2.0)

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

---

## BSD-3-Clause License Notice (`libopus`)

Applies to `libopus` (wrapped by `libopus-wasm`):

> Copyright 2001-2026 Xiph.Org, Skype Limited, Octasic, Jean-Marc Valin, Timothy B. Terriberry, CSIRO, Gregory Maxwell, Mark Borgerding, Erik de Castro Lopo
>
> Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:
>
> - Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
> - Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.
> - Neither the name of Internet Society, IETF or IETF Trust, nor the names of specific contributors, may be used to endorse or promote products derived from this software without specific prior written permission.
>
> THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

---

## Apache License, Version 2.0

Applies to the Apache-2.0-licensed components listed above:

```text
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by or on behalf of the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the Licensor as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated into the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granting to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Work; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Work, in at least one of the
          following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices are normally displayed. The
          contents of the NOTICE file are for informational purposes
          only and do not modify the License. You may add Your own
          attribution notices within Derivative Works that You distribute,
          along with or as an addendum to the NOTICE file from the Work,
          excluding those notices that do not pertain to any part of
          the Work, provided that such additional notices cannot be
          construed as modifying the License.

      You may add Your own copyright notices to Your own copyright
      statements and may provide additional or different licensing
      terms and conditions for use, reproduction, or distribution of
      Your own modifications, or for any such Derivative Works as a
      whole, provided that Your use, reproduction, or distribution of
      the Work otherwise complies with the conditions stated in this
      License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor for inclusion in the Work shall be under
      the terms and conditions of the License, without terms or
      conditions. Notwithstanding the above, nothing herein shall supersede
      or modify the terms of any separate license agreement you may have
      executed with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, logos, or product names of the Licensor, except as
      required for reasonable and customary use in describing the origin of
      the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contribution) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including but not limited to any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for any damages, including any direct, indirect,
      special, incidental, or consequential damages of any character arising
      as a result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Liability. While redistributing the Work or
      Derivative Works thereof, You may choose to offer, and to separate
      acceptance of, additional warranty, support, or liability obligations
      and/or rights consistent with this License. However, in accepting such
      obligations, You may act only on Your own behalf and on Your own
      responsibility, and not on behalf of any other Contributor, and only
      if You agree to indemnify, defend, and hold each Contributor
      harmless for any liability incurred by, or claims asserted against,
      such Contributor by reason of your accepting any such warranty or
      liability.

   END OF TERMS AND CONDITIONS
```
