# Implementation Tasks: vid2html (v1)

## Phase 0: Repo Scaffolding, Hardware Pinning & Security Harness
- [x] **T0.1** Initialize repo with `.specify/` docs and vendor `TongDucThanhNam/seek2mp4` (v0.2.9, Apache-2.0) into `vendor/seek2mp4/`.
- [x] **T0.2** Verify MSVC + Windows SDK + `node-gyp` build of `seek2mp4_gpu.node` on the Lenovo 16ACH6H (RTX 3060).
- [ ] **T0.3** Implement explicit DXGI `LUID` adapter matching in `seek2mp4_gpu.node` to guarantee NVIDIA dGPU binding over the AMD Radeon iGPU.
  - Implemented, and verified on the RTX 3060 (D3D11, Electron OSR, Media Foundation, NVOFA). Open: the check against a live AMD iGPU, which Windows does not list while the laptop runs in discrete-GPU-only mode. Switch to hybrid graphics and run `npm run test:gpu`.
- [x] **T0.4** Build the static `src/runtime/seek-runtime.js` (`window.seek(t)` declarative state toggler) and the strict HTML validator (blocks `<script>`, `on*=`, `data:image/` base64).
- [x] **T0.5** Wrap Electron 45 OSR in a Windows Job Object with offline CSP (`default-src 'none'`) and run a 100-iteration hot-reload leak test (verify 0 VRAM/handle leaks).

## Phase 1: Stage 1 Native GPU Ingestion & Scene Gate
- [x] **T1.1** Expose `openReferenceVideo(path)` in `seek2mp4_gpu.node` (reusing `IMFSourceReader` NVDEC for H.264/HEVC/AV1).
  - HEVC is decoded through the NVIDIA driver (`vendor/nv-codec-headers`), because Windows has no free HEVC decoder. 8-bit 4:2:0 only; 10-bit video is refused.
- [x] **T1.2** Author `csAnalyzeMotion.hlsl` (CS 5.0) to compute frame-to-frame L1 deltas, dirty-region bounding boxes, and static-pixel persistence from NV12 + `nvofapi64.dll` 4x4 flow vectors.
- [x] **T1.3** Implement `ingest/youtube.ts` (`yt-dlp` wrapper) and the Stage 1 Scene Gate classifier (`2d_structured` vs. `live_action`).
  - Checked on a 24-minute YouTube screencast with a presenter in the corner. `telemetry.json` lists such camera pictures as `insets`, and Stage 3 must keep them out of the DOM. Keyframes of a scrolled page overlap, so Stage 3 has to merge their text. The classifier still needs more kinds of video (T4.3).

## Phase 2: Stage 2 Local ML Worker & SceneIR
- [x] **T2.1** Define strict Zod schema for `scene-ir.json` in `src/ir/schema.ts`.
- [x] **T2.2** Build `ml_worker/run.py` (Whisper word-timed ASR + ONNX OCR + OmniParser v2 on `2d_structured` keyframes) with clean process exit for VRAM release.
  - Install: Python 3.11 in `ml_worker/.venv`, `pip install --no-deps -r ml_worker/requirements.txt`, then `python ml_worker/models.py` (about 3 GB, checked by hash). `runStage2()` in `src/ir/stage2.ts` runs the worker.
  - Text of scrolled pages is merged into `documents`: each line once, with the keyframes as views of it, and with the times at which it was added or removed. Run on a whole 24-minute YouTube screencast (300 keyframes): 5.7x fewer characters (176,606 to 31,134), 7.3 minutes, up to 3.5 GB of VRAM in use at the steps that the log measures, all of it free after the exit.
  - The icon captions are guesses of the model and are sometimes wrong. The text of `documents` is what Stage 3 should rely on.
- [x] **T2.3** Implement deterministic `cubic-bezier()` easing regression in `src/ir/easing.ts` from Stage 1 NVOF velocity vectors.

## Phase 3: Stage 3 Hybrid HTML Synthesis
- [ ] **T3.1** Implement OpenAI-compatible VLM client (`src/synthesis/vlm.ts`) supporting both local `127.0.0.1` and LAN RX 9060 XT `llama-server`.
- [ ] **T3.2** Build prompt templates for `2d_structured` (semantic DOM + verbatim OCR) and `live_action` (compact semantic `<section>` + `.webp` refs).
- [ ] **T3.3** Wire the HTML security validator and bundle writer (`index.html`, `seek-runtime.js`, `assets/*.webp`, `scene-ir.json`).

## Phase 4: Stage 4 GPU Verification Oracle & Benchmark
- [ ] **T4.1** Author `csVerifyFrameDiff.hlsl` (CS 5.0) to compute in-VRAM PSNR, 8x8 SSIM, PiP mask exclusion, and top-3 worst-tile error crops between Stage 1 NV12 and Electron BGRA8 shared textures.
- [ ] **T4.2** Connect warm Electron 45 daemon (`#__mk` marker sync) to `csVerifyFrameDiff` and wire the capped 2-loop surgical repair cycle back to Stage 3.
- [ ] **T4.3** Run the 10-video acceptance benchmark (checking <= 8,000 tokens/min, >= 95% OCR F1, >= 0.88 SSIM, < 5 s/loop, and 0 OOMs).
