# Feature Specification: Local Video-to-HTML Compiler (v1)

## 1. User Workflow & CLI Contract
A local Windows CLI (`vid2html`) that accepts either a local video file (`.mp4`, `.mkv`, `.webm`) or a YouTube URL (ingested via `yt-dlp`).

```bash
vid2html compile <input_path_or_youtube_url> --out ./out/<name> [--max-repair-loops 2] [--vlm-mode auto|all|none] [--vlm-url http://127.0.0.1:8080/v1]
```

`--vlm-mode` (since v1.1) says which shots the local VLM works on, in Stage 3 and in the repair loop of Stage 4:
- `auto` (default): `live_action` shots, and `2d_structured` shots that show diagrams (at least three shapes with a text in their middle on at least half of the keyframes). Without such a shot, the server is not contacted. If the server cannot be reached or fails, `compile` warns and these shots get the default template.
- `all`: every shot, as in v1.0. A server that cannot be reached is an error.
- `none`, the same as `--no-vlm`: no shot.

`<out>.work` keeps what is finished. If a run is stopped, the same command goes on from there: Stage 1 after its analysis of the video, Stage 2 after each part of a step (speech, text, buttons, states, captions). The time limit of Stage 2 is twice the length of the video, and at least one hour.

## 2. Output Bundle Structure
- `index.html`: Pure semantic HTML5 + inline CSS + `<script type="application/ld+json" id="transcript">` + `<script src="./seek-runtime.js"></script>`.
- `seek-runtime.js`: Static, audited runtime exposing `window.seek(t)` to toggle active scenes/states.
- `scene-ir.json`: Intermediate representation (shot cuts, OCR boxes, UI elements, fitted easing curves, transcript) for debugging and re-synthesis.
- `assets/`: Full-resolution `.webp` keyframes (for live-action segments) and cropped raster sprites (for unvectorizable icons/PiP/photos inside 2D segments).
- `report.json`: Verification metrics (token count, compression ratio vs. 1 FPS video, OCR coverage %, Stage 4 SSIM/PSNR per 2D shot, total runtime).

## 3. Functional Requirements

### FR-1: Zero-Copy GPU Ingestion & Scene Routing (Stage 1)
- Decode H.264, HEVC, and AV1 video streams into VRAM NV12 via Media Foundation NVDEC.
- Extract 4x4 optical flow vectors via `nvofapi64.dll` (D3D11) to detect shot cuts, UI state transitions, and active dirty-region bounding boxes.
- Automatically classify each shot into `2d_structured` (screencast, slide, chart, 2D motion) or `live_action` (talking head, real-world footage) using static-pixel persistence and flow entropy.
- A keyframe of a `2d_structured` shot must not show two screens at once: the last picture of a shot is taken from before the fade to the next shot, a slow fade does not count as a still picture, and a shot that never holds still gives its calmest frame of the last second (since v1.3).

### FR-2: Local Vision Grounding & Audio Alignment (Stage 2)
- Extract audio track without FFmpeg (`extractMp4AudioTrack()` or `yt-dlp` audio stream) and generate word-level timestamped transcript via local Whisper (`faster-whisper` / `whisper.cpp`).
- Run local ONNX/TensorRT OCR on adaptive keyframes to extract verbatim text and bounding boxes (zero VLM text hallucination).
- For `2d_structured` shots, read from the pixels, without a model, what the text does not say: the state of checkboxes (`checked`, `mixed`, `unchecked`), the shape that a drawing program shows as selected (a frame with handles at its corners), and the one item of a list or menu that is highlighted (since v1.1). Cells of a table, buttons, icons and arrows are not states: a box needs a label at its side, and at least one other sign (a tick, or a group of three empty boxes).
- For `2d_structured` shots, find tables by the places of the OCR lines and read them row by row. Each line of a table has its `cell` (row, column) in `scene-ir.json` (since v1.3).
- For `2d_structured` shots in which a person writes on a board that fills the picture, keep one full `.webp` picture of each finished board (before it is wiped, and at the end) instead of the OCR of the handwriting. Clearly printed text, such as a name that is faded in, stays text.
- For `2d_structured` shots, extract UI widget hierarchy (local OmniParser / lightweight detector) and fit CSS `cubic-bezier()` easing curves from Stage 1 optical flow vectors.

### FR-3: Hybrid Semantic HTML Synthesis (Stage 3)
- Query the local VLM (via OpenAI-compatible API) using `SceneIR` + keyframe contact sheets to synthesize:
  - **For `2d_structured` shots:** Semantic DOM (`<header>`, `<nav>`, `<main>`, `<code>`, `<table>`, `<svg>`) with exact verbatim OCR text and `data-t-start` / `data-t-end` attributes.
  - **For `live_action` shots:** Compact `<section data-scene="live" data-t-start="..." data-t-end="...">` containing aligned transcript, on-screen OCR, dense semantic description, and `<img>` references to `assets/*.webp`.
- The compiler writes the states of FR-2 itself, after the content of the shot, as `class="state"` with `data-t-start` / `data-t-end`: a table with ☑, ☐, ⊟ and `?` (not recognized) for checkboxes, and `Selected: …` or `Highlighted: …` lines. They do not count as OCR text in Stage 4 and are hidden for the SSIM.
- Tables of FR-2 become `<table>`, with an empty `<td>` where nothing was read.
- Spend as few tokens as possible on markup (since v1.3): a row of `live_action` shots is one `<section class="shots">`, in which each picture has the start time of its shot and what follows belongs to it; a shot on which nothing was read or said has no section, except at the end of the video; `index.html` leaves out what HTML makes optional (end tags such as `</td>` and `</li>`, quotes around simple values, empty `alt`). The parsed document has the same elements, text and times as with them.
- Enforce a strict HTML validator that rejects any `<script>` tags, inline JS handlers, or base64 data URIs before Stage 4.

### FR-4: Closed-Loop GPU Verification & Surgical Repair (Stage 4)
- Launch warm `seek2mp4` Electron 45.0.0 OSR daemon (pinned to NVIDIA `LUID`) and render `2d_structured` verification timestamps into D3D11 shared textures using `#__mk` marker sync.
- Run HLSL `csVerifyFrameDiff` in VRAM against Stage 1 NV12 reference frames to compute PSNR, 8x8 SSIM, and worst-tile error crops (masking any PiP webcam boxes).
- Electron is ended when one command takes longer than 15 s plus 1 s for each 10 kB of `index.html`. The page is then kept, and `report.json` says that it was not checked.
- If a `2d_structured` shot that `--vlm-mode` gives to the VLM is below 0.88 SSIM (the goal of the repair loop, not an acceptance limit), pass only the top 3 worst-error crops + diff diagnostics back to the local VLM for targeted declarative HTML/CSS repair (capped at `--max-repair-loops`, default 2).

## 4. Acceptance Criteria (Definition of Done for v1)
1. **Token Compression:** On a 60-second 1080p mixed YouTube tutorial (screencast + talking head), `index.html` must be **<= 8,000 tokens** (>= 15x reduction vs. 1 FPS frame-based vision APIs).
2. **Verbatim Text Accuracy:** >= 95% exact-match F1 between Stage 2 OCR text and rendered `index.html` text content on `2d_structured` shots.
3. **Visual Layout Verification:** The SSIM of every `2d_structured` shot (outside masked PiP regions) after <= 2 repair loops is measured and reported, without a pass/fail limit, because pages are made for reading by AI and not for visual likeness (changed 2026-12-23; it was >= 0.88). Stage 4 render+diff completes in **< 5 seconds per loop** on the RTX 3060 Laptop.
4. **Stability & Memory:** Zero VRAM OOM crashes and zero leaked D3D11/NT handles across a 10-video sequential batch on the 6 GB RTX 3060 Laptop.
5. **Security:** HTML validator rejects 100% of injected `<script>` / `on*=` payloads in automated tests; Electron OSR makes zero outbound network requests.
