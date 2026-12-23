# Changes made for vid2html

This folder is [seek2mp4](https://github.com/TongDucThanhNam/seek2mp4) v0.2.9 (commit
`15b069ec21604b6d3e8f2c4e8d1d35154e7f8bf8`, Apache-2.0) without its `.git` folder. `LICENSE` and
`NOTICE` are unchanged, and Electron stays pinned to 45.0.0.

Modified files:

- `native/seek2mp4_gpu.cpp`: every D3D11 device is created on the pinned adapter
  (`native/adapter_luid.h`); the Media Foundation device manager, the decoded surfaces and the NVOF
  device are checked against its LUID; new exports from `native/osr_host.h` and `native/reference_video.h`
  and `native/frame_diff.h`.
- `src/env.ts`: Electron is started with `--use-adapter-luid=<pinned LUID>`. One upstream test in
  `test/cpu-backend.test.mjs` expects no launch arguments on Windows and fails because of this.

Added files:

- `native/adapter_luid.h`: adapter selection. `VID2HTML_ADAPTER_LUID="high,low"` overrides it.
- `native/osr_host.h`: Job Object processes, shared texture reader, handle and VRAM statistics.
- `native/reference_video.h`: Stage 1 reference video (`openReferenceVideo` and three more exports): NVDEC
  into VRAM, NVOF flow, tile summaries, single frames for keyframes, full release. A decode-only mode serves
  the comparison.
- `native/frame_diff.h`: Stage 4 comparison (`openFrameDiff` and three more exports) of a video frame with
  Electron's shared texture. Only tile sums and small crops leave the VRAM.
- `native/mp4_edit_list.h`: lets Media Foundation read YouTube's fragmented MP4 files.
- `native/nvdec_hevc.h`: HEVC decoding with the NVIDIA driver, declared by `../nv-codec-headers`.
- `native/shaders/csAnalyzeMotion.hlsl`, `native/shaders/csCopyPlane.hlsl`,
  `native/shaders/csVerifyFrameDiff.hlsl`: their CS 5.0 shaders.
- `native/binding.gyp`, `scripts/build-native-gyp.mjs`: node-gyp build (`npm run build:native` in the
  repository root).

Not in git because of the repository's ignore rules: the prebuilt `native/seek2mp4_gpu.node` (build
it as above) and the 22 MB test video `test/fixtures/reel.mp4` (upstream has it).
