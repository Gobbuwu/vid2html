# Project Constitution: vid2html

## Core Purpose
Compile structured 2D videos (screencasts, slides, charts, 2D motion) and mixed live-action videos (e.g., YouTube) into compact, deterministic, AI-first semantic HTML bundles using 100% local Windows/NVIDIA hardware.

## Non-Negotiable Architectural Laws

1. **AI-First Semantic Fidelity Over Pixel Perfection**
   - When token efficiency and pixel parity conflict, semantic DOM structure (`<nav>`, `<code>`, `<table>`, `<section>`) and 100% verbatim OCR text take priority.
   - Live-action/photorealistic segments MUST NOT be vectorized into SVG/DOM; they route to compact semantic timeline blocks + indexed `.webp` keyframes.

2. **Zero LLM-Generated JavaScript (Security Law)**
   - The local VLM is strictly forbidden from emitting `<script>` tags, inline event handlers (`onclick=`), or JavaScript.
   - All temporal state transitions MUST be declarative (`data-t-start`, `data-t-end`, CSS classes/keyframes, and JSON metadata) driven by a single, static, human-audited `seek-runtime.js`.
   - Electron 45 OSR MUST enforce a strict offline CSP (`default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; script-src 'self'`) and run inside a Windows Job Object with hard RAM/timeout limits.

3. **Strict 6 GB VRAM Time-Slicing & LUID Pinning**
   - Target baseline hardware: Windows 10/11, NVIDIA RTX 3060 Laptop (6 GB VRAM), 40 GB System RAM, hybrid iGPU/dGPU.
   - Stages MUST NOT share VRAM concurrently. Every stage must explicitly release GPU contexts/models before the next stage allocates.
   - All D3D11 devices (`Electron OSR`, `IMFSourceReader` NVDEC, `nvofapi64.dll` NVOFA) MUST bind to the discrete NVIDIA adapter via explicit DXGI `LUID` matching.

4. **100% Local Execution & Zero Base64 Token Bloat**
   - No cloud APIs, telemetry, or external inference calls. Local VLM inference must communicate over a standard local OpenAI-compatible HTTP endpoint (`llama.cpp` server / Ollama).
   - Output MUST be a folder bundle (`index.html` + `assets/*.webp`). Base64 image inlining in `index.html` is forbidden by default.

5. **Deterministic Verification Contract**
   - Every compiled `index.html` must implement `window.seek(t)` deterministically (no wall-clock timers, no `requestAnimationFrame` drift).
   - Stage 4 GPU visual diffing (`seek2mp4` Electron 45 OSR + HLSL `csVerifyFrameDiff`) runs ONLY on 2D/UI/Slide segments; live-action segments are verified via deterministic schema, timestamp, and OCR coverage checks.
