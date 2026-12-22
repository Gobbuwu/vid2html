---
trigger: glob
globs: "**/*.cpp, **/*.h, **/*.hlsl, **/binding.gyp"
description: "D3D11, DXGI LUID pinning, NVDEC, NVOF, and HLSL CS 5.0 rules for vid2html native addon."
---

# Native GPU & Shader Rules
1. **Explicit LUID Pinning:** Never rely on default DXGI adapter index `0` (often the AMD iGPU on hybrid laptops). Enumerate adapters and match the discrete NVIDIA `LUID` across Electron OSR, `IMFDXGIDeviceManager`, and `nvofapi64.dll`.
2. **6 GB VRAM Discipline:** Explicitly `Release()` all COM interfaces, staging buffers, and shared NT handles. Never keep Stage 1 NVDEC/NVOF contexts alive after Stage 1 exits.
3. **No Synchronous Readback Stalls:** Never call `Map(D3D11_MAP_READ)` on full-frame textures in the hot loop. Read back only compact scalar/tile summary buffers (~16 KB) via a staging ring.
4. **HLSL CS 5.0:** Size thread groups to 64–256 threads and validate compilation with `fxc.exe /T cs_5_0`.
