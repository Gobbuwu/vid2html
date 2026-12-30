# Implementation Tasks: vid2html (v1)

> The first public release is **v1.0.0** and has everything below. The names v1.1, v1.2 and v1.3 in the headings of Phases 5 to 7 and in `spec.md`, and "v1.0" as the name of the state before Phase 5, were internal steps before that release.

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
- [x] **T3.1** Implement OpenAI-compatible VLM client (`src/synthesis/vlm.ts`) supporting both local `127.0.0.1` and LAN RX 9060 XT `llama-server`.
  - Tested with a mock server and with Qwen4-35B-A3B on the LAN PC (`--vlm-api-key` or the environment variable `VLM_API_KEY`). It accepts this computer and private network addresses only (law 4). Current `llama-server` builds listen on port 9931, so start it with `--port 8080` or pass `--vlm-url`.
  - A model server on this computer must be off during Stages 1 and 2 (law 3). `compile` stops with a message if it is running then, and a second run continues from `<out>.work`.
- [x] **T3.2** Build prompt templates for `2d_structured` (semantic DOM + verbatim OCR) and `live_action` (compact semantic `<section>` + `.webp` refs).
  - The model does not write the text of the screen. It answers with elements that have `data-lines="3-9"`, and `src/synthesis/fragment.ts` puts the OCR lines in, with their times. Lines that it leaves out are added. An answer that breaks a rule is asked for once more, and then the shot gets the default template.
  - Each line is in the first shot that shows it; a later shot names the document with `data-see`. So `seek(t)` does not show the text of a document again when the video comes back to it, which Stage 4 has to allow for. Fitted easing curves and icon captions are only in `scene-ir.json`.
  - Tried with Qwen4-35B-A3B (Q4) on 3 shots of the 24-minute video: all three were accepted at the first try, and the 2D shots have the same lines as without a model. The model gets one picture and the lines of that moment, because with several moments it wrote the page once for each. An answer took 80 to 130 s; the whole video needs 18 of them. Small mistakes remain, such as a date on the wrong card, or a gesture that the pictures do not show.
- [x] **T3.3** Wire the HTML security validator and bundle writer (`index.html`, `seek-runtime.js`, `assets/*.webp`, `scene-ir.json`).
  - 24-minute screencast, `--no-vlm`: about 40,400 tokens, 1,669 per minute; all 1,763 lines and all of the speech are in the page. A 60-second mixed clip through Stages 1 to 3: about 1,900 tokens, 62 s.
  - The transcript is in the sections (`p.speech`). The `<script id="transcript">` element of the specification has only the title, length and language, because a second copy would double the tokens of the speech. `report.json` comes with Phase 4.

## Phase 4: Stage 4 GPU Verification Oracle & Benchmark
- [x] **T4.1** Author `csVerifyFrameDiff.hlsl` (CS 5.0) to compute in-VRAM PSNR, 8x8 SSIM, PiP mask exclusion, and top-3 worst-tile error crops between Stage 1 NV12 and Electron BGRA8 shared textures.
  - Checked tile by tile against a CPU reference (`test/gpu/frame-diff.test.ts`). SSIM is on luma, in 8x8 windows that do not overlap; windows that touch a mask do not count.
- [x] **T4.2** Connect warm Electron 45 daemon (`#__mk` marker sync) to `csVerifyFrameDiff` and wire the capped 2-loop surgical repair cycle back to Stage 3.
  - `compile` runs Stage 4 on the 2D shots and writes `report.json`. The model answers with CSS for numbered elements; it cannot change text. The whole answer is tried first and then each line, and only what raises the SSIM and keeps all words readable stays.
  - `seek-runtime.js` changed: a scene with `data-see` now shows copies of the earlier documents that it names. This file has to be audited by a human (constitution law 2).
  - Stage 3 now sets the background of a 2D section to the main color of its keyframe. That raised dark shots from about 0.15 to about 0.8.
- [x] **T4.3** Run the 10-video acceptance benchmark (checking <= 8,000 tokens/min, >= 95% OCR F1, < 5 s/loop, and 0 OOMs, and reporting the SSIM).
  - The SSIM was a limit (>= 0.88) until 2026-12-23. The project owner made it a reported number, because most shots cannot reach it with flowing text. 0.88 stays the goal of the repair loop.
  - `npm run bench` (`bench/run.ts`) on ten 60-second clips of one 24-minute screencast, without a model, fresh from Stage 1: only 3 of 21 shots reach 0.88 (lowest 0.53, median 0.78). The other limits hold: at most 5,495 tokens per minute and at least 17.4x fewer than one picture per second, F1 1.0, at most 2.7 s for the check (no repair loops without a model), 10 videos without an error or a leak, all 61 injections refused, no network requests.
  - The page is flowing text and not a pixel layout (constitution law 1), so text in another place or font costs SSIM. With Qwen4-35B-A3B on the same ten clips (run as 2 and then 8 clips, 54 minutes, no errors or leaks): again 3 of 21 shots reach 0.88 (lowest 0.64, median 0.79). The repairs raised one shot from 0.51 to 0.64 and the others by at most 0.02. The other limits hold: at most 5,790 tokens per minute and at least 16.5x fewer than one picture per second, F1 1.0, at most 3.1 s per loop. Pages by the model need more tokens than pages without it: 3,352 against 2,782 per minute on average (+20%). The benchmark stops when the model server fails.
  - Limits of the test: all clips are from one video, and the F1 compares the page with the OCR text, so it does not show mistakes of the OCR.

## Phase 5: v1.1, States of the Screen & Fewer Calls of the Model
- [x] **T5.1** Detect ticked checkboxes, selected shapes and highlighted list items in `ml_worker/states.py` without a model, and write them into `scene-ir.json` and `index.html`.
  - Rules on pixels with OpenCV, 0.4 to 0.9 s per picture, no graphics memory. `scene-ir.json` has version 2 (`states`, and `diagram` for each shot). Stage 2 repeats itself for a file of version 1; Stage 1 does not.
  - What it cannot see is left out or marked with `?`, not guessed. A frame without handles, such as the rectangle that is drawn while someone selects with the mouse, is not a selection.
  - `seek-runtime.js` is unchanged; the states use the same `data-t-start` and `data-t-end` as other elements.
- [x] **T5.2** Add `--vlm-mode auto|all|none`, with `auto` as the default (see the CLI contract in `spec.md`).
  - Tested with a mock server only: which shots it gets, the fallback when it is off or fails midway, a wrong key, and no contact if no shot needs it.
- [x] **T5.3** Build the ten benchmark pages again without a model, and repeat the reading test with its 70 questions.
  - 59 of 70 points (84%), against 54 (77%) for the pages of v1.0 without a model; half an answer counts half. Old and new answers were graded side by side without knowing which was which. The tokens of the ten pages went from 27,827 to 29,174 (+4.8%). All limits of the benchmark hold, and the SSIM is the same as before.
  - The gain is 5 points on six questions about ticked boxes and selected shapes. This work began with those questions, so the score on another video may rise less. Two other answers changed by half a point, one up and one down, although their pages did not change in that place: each page was read once, and all clips are from one video.
  - Still missed: diagrams (which box belongs to which heading, colors), what a camera filmed, and state changes between two keyframes, whose times can be off by about 2 seconds.

## Phase 6: v1.2, Long Videos & Boards
- [x] **T6.1** Scale the time limit of Stage 2 with the length of the video, and let a run that was stopped go on.
  - `workerLimitMs()` in `src/ir/stage2.ts`: twice the length of the video, at least 60 minutes (it was always 60). A 4.5-hour video gets 9 hours; by the five test videos (9 to 34 s per minute of video) it needs about 80 minutes. `runStage2()` takes another limit as `timeoutMs`.
  - Stage 2 (`ml_worker/checkpoint.py`) keeps the result of each part of a step in `<out>.work/checkpoint/` until `scene-ir.json` is written. Another video or a change of the worker's code starts from zero. The worker was killed twice on the IBM video, and its files were the same bytes as those of a run without a stop.
  - Stage 1 writes `telemetry.partial.json` after its analysis, and then only the keyframes that are missing. A finished download is not repeated.
  - The recognizer now gets the lines of 200 pictures at a time, not of all. In a video with more pictures, a few blurred lines are read differently (8 of 124 documents in an 18-minute video, some better, some worse). The pages of three shorter videos are the same as before.
  - `merge()` with the text of an 18-minute video copied to 4.6 hours: 25 s; dense code takes some minutes.
  - Not divided: the analysis of the video (Stage 1) and the speech (Stage 2). If a run is stopped in one of them, that step starts again.
- [x] **T6.2** Keep a picture of each finished board, instead of the OCR of the handwriting, when a person writes on a board that fills the picture.
  - `ml_worker/boards.py`, with rules on pixels: strokes that stay in place while the person moves. A board is finished when most of its strokes go away for good, and at the end. `scene-ir.json` has version 3 (`boards` for each shot); Stage 2 repeats itself for an older file.
  - IBM video (10 minutes, a glass board): two pictures, the complete diagram at 530 s and the curve that was drawn after a part was wiped. The page had 47 lines of text, most of them misread handwriting, and four pictures of which none shows the finished diagram. Now it has the names that were faded in, three words that were read without doubt, and the two pictures.
  - Limits: this is the only video with a board that was tested. A board in a shot that Stage 1 takes for live action keeps the pictures of that path, and its OCR text.
- [x] **T6.3** Keep the keyframes in the order of their times when a shot ends while its picture moves.
  - `pick2d()` in `src/ingest/scene-gate.ts` takes the last still picture of a shot, and that could be a few frames before the latest keyframe. The schema refused the result after the whole of Stage 2. The still picture now goes before that keyframe.
  - Found with a 4.5-hour video: 2 of its 5,126 keyframes. Its analysis was repeated for the first 7,400 s, which hold both places: the same pictures as before, now in order.
- [x] **T6.4** Scale the time limit of a command in Stage 4 with the size of the page.
  - `commandLimitMs()` in `src/verify/stage4.ts`: 15 s, and 1 s more for each 10 kB of HTML (it was always 15 s). The page of the 4.5-hour video (1.8 MB) gets 197 s; it loads in 19 s, and its text is collected in 23 s.
  - Stage 3 and 4 on the saved results of that video: 306 s, 1,461 shots and 2,673 pictures compared, F1 0.9987 between the page and the OCR text, 559 MiB of graphics memory, no blocked requests. 96 shots reach an SSIM of 0.88.

## Phase 7: v1.3, Accuracy & Compactness
- [x] **T7.1** Cut the HTML markup, and leave out screens without content.
  - `src/synthesis/compact.ts` writes only the markup that HTML needs. `pageSections()` in `page.ts` puts a row of live shots in one section and leaves out empty shots. The rules are in FR-3 of `spec.md`.
  - Tokens: the 4.5-hour video 873,452 to 678,140 (-22%; with the tokenizer of Whisper 723,461 to 603,031, -17%), five varied videos 105,497 to 84,644 (-20%), the ten benchmark clips 29,174 to 27,270 (-7%; they are mostly text). These numbers include T7.2 to T7.4. Markup is now 45% of the tokens of the long page (it was 56%), and it has 2,044 sections (3,584).
  - A shot that only shows an earlier screen again keeps its section with `data-see`, because it says when the screen was there.
  - `seek-runtime.js` is unchanged. If a section without `data-t-end` ended where the next one begins, 3 to 4% more could go; that would need a change of that file and its audit.
- [x] **T7.2** Read tables row by row, and write them as `<table>`.
  - `ml_worker/tables.py`: rules on the places of the OCR lines. Code, running text side by side and numbered lists are not tables. `scene-ir.json` has an optional `cell` for a line; the version stays 3. To get tables for a video that was compiled before, delete its `scene-ir.json`.
  - 82 tables in the 4.5-hour video. A sample of 22 was read: price lists and income statements are right; a few are panels of a program or a calendar, which are no real tables but lose no text.
- [x] **T7.3** Stop table cells, buttons and icons from giving false states.
  - In the 4.5-hour video: "selected" 513 to 2, "unchecked" 231 to 22, "checked" 85 to 60. The states of the ten benchmark clips are the same as before.
  - Still wrong now and then: a highlighted table cell or value (about 10 in the 4.5-hour video). Some empty boxes with very little contrast are missed.
- [x] **T7.4** Take no keyframes in the middle of a fade.
  - `fadeStart()` in `src/ingest/scene-gate.ts` finds the end of a shot in which the change grows and stays high. It counts as a fade only if the last picture is a mix of the one before and the next shot; a page that slides in keeps its picture. In the 4.5-hour video, 65 last pictures of a shot moved to before the fade or were left out. The ten clips have the same keyframes as before.
  - To get the new keyframes for a video that was compiled before, delete its `telemetry.json` and `scene-ir.json`.
- [x] **T7.5** Repeat the checks.
  - `npm run bench -- --fresh` without a model: all limits hold (at most 5,318 tokens per minute, at least 18.0x fewer than one picture per second, F1 1.0, at most 2.7 s for the check, no leaks). The 4.5-hour page: F1 1.0 (it was 0.9987), 289 s for Stage 3 and 4; 82 of 1,461 shots reach an SSIM of 0.88 (96 before).
  - The 70 questions of T5.3 were not asked again. The pages of the ten clips have the same words, states and pictures as those of v1.1, so what was in them to answer with is still there.

## Phase 8: Release v1.0.0
- [x] **T8.1** Install from a fresh clone with the commands of the README, fix what breaks, and pin all versions.
- [x] **T8.2** Put two demo pages from CC BY videos and a landing page into `docs/`.
- [x] **T8.3** Document the reading test and its lost points in `eval/`.
- [ ] **T8.4** Write `DESIGN.md`.
- [ ] **T8.5** Run the tests that need no graphics card on GitHub.
- [ ] **T8.6** Write `README.md`, `LICENSE` and the draft of the release notes, and set the version.
