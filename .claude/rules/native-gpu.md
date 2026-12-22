---
paths:
  - "**/*.cpp"
  - "**/*.h"
  - "**/*.hlsl"
  - "**/binding.gyp"
---

# Native GPU & Shader Rules (D3D11 / NVDEC / NVOF / HLSL)
- **Explicit LUID Pinning:** Never rely on default DXGI adapter index `0` (often the AMD Radeon iGPU on hybrid laptops). Enumerate DXGI adapters and match the discrete NVIDIA RTX 3060 `LUID` across Electron OSR, `IMFDXGIDeviceManager`, and `nvofapi64.dll`.
- **6 GB VRAM Discipline:** Explicitly `Release()` all COM interfaces, staging buffers, and shared NT handles. Never keep Stage 1 NVDEC/NVOF contexts alive after Stage 1 exits.
- **No Synchronous Readback Stalls:** Never call `Map(D3D11_MAP_READ)` on full-frame textures in the hot loop. Read back only compact scalar/tile summary buffers (~16 KB) via a staging ring.
- **HLSL CS 5.0:** Size thread groups to 64-256 threads and validate compilation with `fxc.exe /T cs_5_0`.
