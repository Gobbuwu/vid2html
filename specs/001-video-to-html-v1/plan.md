# Technical Implementation Plan: vid2html (v1)

## 1. Tech Stack & Runtime Architecture
- **Orchestrator & CLI:** Node.js 22+ / TypeScript (matches `seek2mp4`'s runtime and N-API addon directly).
- **Native GPU Engine:** C++17 N-API addon (`vendor/seek2mp4/native/seek2mp4_gpu.node`) compiled via `node-gyp` / MSVC (Visual Studio 2022 Build Tools) + Windows SDK (D3D11, DXGI, Media Foundation, `nvofapi64.dll`, HLSL `fxc.exe` CS 5.0).
- **Stage 4 Renderer:** Vendored `seek2mp4` pinned to **Electron 45.0.0** (`offscreen: { useSharedTexture: true }`), wrapped in a Windows Job Object.
- **Stage 2 Local ML Worker (Python sidecar):** Isolated Python 3.11 venv invoked as a short-lived subprocess per stage (so exiting the process guarantees 100% VRAM release):
  - **ASR:** `faster-whisper` (`small.en` / `medium`, INT8 on CPU or CUDA)
  - **OCR:** `RapidOCR` / `PP-OCRv4/v5` (ONNX Runtime CUDA/DirectML)
  - **UI Grounding:** `OmniParser v2` (`icon_detect` YOLO + lightweight captioner)
- **Stage 3 Local VLM:** `llama.cpp` server (`llama-server`) exposing OpenAI-compatible `/v1/chat/completions`.
  - *Single-machine (RTX 3060 6 GB + 40 GB RAM):* 7B-8B Q4_K_M VLM (e.g., Qwen2.5-VL-7B / Qwen3-VL-8B) with partial GPU layer offload (`-ngl`).
  - *Optional LAN offload (RX 9060 XT PC):* Point `--vlm-url` to `llama-server` running Vulkan/ROCm on the desktop.
- **YouTube Ingestion:** `yt-dlp` binary invoked via child process (downloads best MP4/AV1/H.264 + audio stream).

## 2. Strict VRAM Time-Slicing Lifecycle (6 GB Ceiling)
1. **Stage 1 (C++ N-API):** Allocate D3D11 device (NVIDIA `LUID`) -> NVDEC + NVOF scan -> dump keyframes + `telemetry.json` -> **Destroy D3D11/NVDEC/NVOF contexts**.
2. **Stage 2 (Python subprocess):** Run Whisper + OCR + OmniParser -> write `scene-ir.json` + `assets/*.webp` -> **Exit Python process (0 MB VRAM left)**.
3. **Stage 3 (VLM HTTP):** Query `llama-server` -> generate candidate `index.html` -> run strict HTML security validator -> *(if single-machine, unload/stop `llama-server` or keep KV cache minimal before Stage 4)*.
4. **Stage 4 (Electron 45 + C++ N-API):** Launch warm Electron OSR daemon (NVIDIA `LUID`) -> load `index.html` + `seek-runtime.js` -> run `csVerifyFrameDiff` on `2d_structured` shots -> if repair needed, export top 3 worst-error crops -> loop back to Stage 3 (max 2 loops).

## 3. Repository Structure
```text
vid2html/
├── CLAUDE.md
├── .claude/rules/native-gpu.md
├── .specify/memory/constitution.md
├── specs/001-video-to-html-v1/
│   ├── spec.md
│   ├── plan.md
│   └── tasks.md
├── vendor/seek2mp4/              # Vendored Apache-2.0 source (pinned Electron 45.0.0)
│   └── native/                   # Modified C++ N-API + new HLSL shaders
├── src/
│   ├── cli.ts                    # `vid2html compile` entrypoint
│   ├── ingest/                   # yt-dlp wrapper + Stage 1 N-API bridge
│   ├── ir/                       # SceneIR Zod schema + cubic-bezier curve fitter
│   ├── synthesis/                # VLM prompt builder + HTML/CSP security validator
│   ├── verify/                   # Stage 4 Electron daemon + Job Object wrapper
│   └── runtime/seek-runtime.js   # Static, audited deterministic seek(t) runtime
├── ml_worker/                    # Short-lived Python subprocess (Whisper, OCR, OmniParser)
└── bench/                        # 10-video local test suite + token/SSIM reporter
```
