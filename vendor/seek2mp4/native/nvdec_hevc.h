// vid2html addition: HEVC decoding for reference_video.h.
//
// Windows has no free HEVC decoder, but the NVIDIA driver has one: nvcuvid.dll, declared by
// vendor/nv-codec-headers. The IMFSourceReader still reads the file; its compressed samples go through the
// cuvid parser and NVDEC, and every frame is copied inside VRAM into an NV12 texture of the pinned D3D11
// device: CUDA writes the two planes to two shared textures, shaders/csCopyPlane.hlsl moves them into the NV12
// one, and a shared fence orders the two. The CUDA device is the one behind that adapter, checked by LUID.
//
// The textures are shared as external memory. cuGraphicsD3D11RegisterResource would be shorter, but with
// driver 621.47 it leaves 1 to 1.5 MB of VRAM behind for every D3D11 device until the process ends.
#pragma once
#include <ffnvcodec/dynlink_cuda.h>
#define TIMECODE CUVID_TIMECODE // the Windows headers have another TIMECODE
#include <ffnvcodec/dynlink_nvcuvid.h>
#undef TIMECODE

struct CuvidApi {
#define VID2HTML_CUDA(X) \
  X(cuInit, tcuInit, "cuInit") X(cuD3D11GetDevice, tcuD3D11GetDevice, "cuD3D11GetDevice") \
  X(cuDeviceGetLuid, tcuDeviceGetLuid, "cuDeviceGetLuid") \
  X(cuCtxCreate, tcuCtxCreate_v2, "cuCtxCreate_v2") X(cuCtxDestroy, tcuCtxDestroy_v2, "cuCtxDestroy_v2") \
  X(cuCtxPushCurrent, tcuCtxPushCurrent_v2, "cuCtxPushCurrent_v2") X(cuCtxPopCurrent, tcuCtxPopCurrent_v2, "cuCtxPopCurrent_v2") \
  X(cuMemcpy2D, tcuMemcpy2D_v2, "cuMemcpy2D_v2") \
  X(cuImportExternalMemory, tcuImportExternalMemory, "cuImportExternalMemory") \
  X(cuDestroyExternalMemory, tcuDestroyExternalMemory, "cuDestroyExternalMemory") \
  X(cuExternalMemoryGetMappedMipmappedArray, tcuExternalMemoryGetMappedMipmappedArray, "cuExternalMemoryGetMappedMipmappedArray") \
  X(cuMipmappedArrayGetLevel, tcuMipmappedArrayGetLevel, "cuMipmappedArrayGetLevel") \
  X(cuMipmappedArrayDestroy, tcuMipmappedArrayDestroy, "cuMipmappedArrayDestroy") \
  X(cuImportExternalSemaphore, tcuImportExternalSemaphore, "cuImportExternalSemaphore") \
  X(cuDestroyExternalSemaphore, tcuDestroyExternalSemaphore, "cuDestroyExternalSemaphore") \
  X(cuSignalExternalSemaphoresAsync, tcuSignalExternalSemaphoresAsync, "cuSignalExternalSemaphoresAsync") \
  X(cuWaitExternalSemaphoresAsync, tcuWaitExternalSemaphoresAsync, "cuWaitExternalSemaphoresAsync")
#define VID2HTML_CUVID(X) \
  X(cuvidGetDecoderCaps, tcuvidGetDecoderCaps, "cuvidGetDecoderCaps") \
  X(cuvidCreateDecoder, tcuvidCreateDecoder, "cuvidCreateDecoder") X(cuvidDestroyDecoder, tcuvidDestroyDecoder, "cuvidDestroyDecoder") \
  X(cuvidDecodePicture, tcuvidDecodePicture, "cuvidDecodePicture") \
  X(cuvidMapVideoFrame, tcuvidMapVideoFrame, "cuvidMapVideoFrame64") X(cuvidUnmapVideoFrame, tcuvidUnmapVideoFrame, "cuvidUnmapVideoFrame64") \
  X(cuvidCreateVideoParser, tcuvidCreateVideoParser, "cuvidCreateVideoParser") \
  X(cuvidParseVideoData, tcuvidParseVideoData, "cuvidParseVideoData") X(cuvidDestroyVideoParser, tcuvidDestroyVideoParser, "cuvidDestroyVideoParser")
#define X(name, type, symbol) type* name = nullptr;
  VID2HTML_CUDA(X) VID2HTML_CUVID(X)
#undef X
  bool loaded = false;

  // Both DLLs belong to the driver and stay loaded, like nvofapi64.dll.
  bool load(std::string& err) {
    static std::mutex m; std::lock_guard<std::mutex> lk(m);
    if (loaded) return true;
    const HMODULE cuda = LoadLibraryExW(L"nvcuda.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    const HMODULE cuvid = LoadLibraryExW(L"nvcuvid.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!cuda || !cuvid) { err = "nvcuda.dll or nvcuvid.dll of the NVIDIA driver is missing"; return false; }
#define X(name, type, symbol) if (!(name = (type*)GetProcAddress(cuda, symbol))) { err = "The NVIDIA driver is too old: no " symbol; return false; }
    VID2HTML_CUDA(X)
#undef X
#define X(name, type, symbol) if (!(name = (type*)GetProcAddress(cuvid, symbol))) { err = "The NVIDIA driver is too old: no " symbol; return false; }
    VID2HTML_CUVID(X)
#undef X
    const CUresult r = cuInit(0);
    if (r != CUDA_SUCCESS) { err = "cuInit failed (CUDA error " + std::to_string(r) + ")"; return false; }
    return loaded = true;
  }
};
static CuvidApi gCuvid;

// Values of cuda.h that nv-codec-headers leaves out.
static const auto kCuMemoryD3D11Resource = (CUexternalMemoryHandleType)6;
static const auto kCuSemaphoreD3D11Fence = (CUexternalSemaphoreHandleType)5;
static const unsigned int kCuMemoryDedicated = 1;

struct NvdecHevc {
  struct Slot { ID3D11Texture2D* tex = nullptr; ID3D11UnorderedAccessView* uav[2] = {}; bool used = false; };
  struct Plane {
    ID3D11Texture2D* tex = nullptr; ID3D11ShaderResourceView* srv = nullptr;
    CUexternalMemory mem = nullptr; CUmipmappedArray mip = nullptr; CUarray arr = nullptr;
  };
  struct Ready { int slot; int64_t pts; };

  ID3D11Device* dev = nullptr; ID3D11DeviceContext* ctx = nullptr; // owned by ReferenceVideo
  ID3D11ComputeShader* copyPlane = nullptr; Plane planes[2];        // luma, chroma
  ID3D11DeviceContext4* ctx4 = nullptr; ID3D11Fence* fence = nullptr; CUexternalSemaphore sem = nullptr; uint64_t fenceValue = 0;
  CUcontext cuda = nullptr; CUvideoparser parser = nullptr; CUvideodecoder decoder = nullptr;
  std::vector<Slot> slots; std::deque<Ready> ready;
  std::vector<uint8_t> header; // VPS, SPS and PPS; MP4 keeps them outside the samples
  bool atStart = true, drained = false;
  CUVIDEOFORMAT format = {};
  std::string error;

  struct Current { // makes the CUDA context current on this thread
    explicit Current(CUcontext c) { gCuvid.cuCtxPushCurrent(c); }
    ~Current() { CUcontext c = nullptr; gCuvid.cuCtxPopCurrent(&c); }
  };

  ~NvdecHevc() { close(); }

  void close() {
    if (cuda) {
      {
        Current current(cuda);
        if (parser) gCuvid.cuvidDestroyVideoParser(parser);
        if (decoder) gCuvid.cuvidDestroyDecoder(decoder);
        for (auto& p : planes) {
          if (p.mip) gCuvid.cuMipmappedArrayDestroy(p.mip);
          if (p.mem) gCuvid.cuDestroyExternalMemory(p.mem);
        }
        if (sem) gCuvid.cuDestroyExternalSemaphore(sem);
      }
      gCuvid.cuCtxDestroy(cuda);
    }
    for (auto& p : planes) { safe_release(p.srv); safe_release(p.tex); p = Plane(); }
    for (auto& s : slots) { safe_release(s.uav[0]); safe_release(s.uav[1]); safe_release(s.tex); }
    safe_release(copyPlane); safe_release(fence); safe_release(ctx4); sem = nullptr;
    slots.clear(); ready.clear();
    parser = nullptr; decoder = nullptr; cuda = nullptr;
  }

  bool fail(const std::string& what, CUresult r = CUDA_SUCCESS) {
    if (error.empty()) error = what + (r == CUDA_SUCCESS ? std::string() : " failed (CUDA error " + std::to_string(r) + ")");
    return false;
  }

  bool open(ID3D11Device* device, ID3D11DeviceContext* context, const LUID& luid, std::vector<uint8_t> sequenceHeader, std::string& err) {
    dev = device; ctx = context; header = std::move(sequenceHeader);
    if (!gCuvid.load(err) || !create_cs_dxbc(dev, csCopyPlaneDxbc, sizeof(csCopyPlaneDxbc), &copyPlane, err)) return false;
    IDXGIDevice* dx = nullptr; IDXGIAdapter* ad = nullptr; CUdevice cd = 0;
    CUresult r = CUDA_ERROR_UNKNOWN;
    if (SUCCEEDED(dev->QueryInterface(__uuidof(IDXGIDevice), (void**)&dx)) && SUCCEEDED(dx->GetAdapter(&ad))) r = gCuvid.cuD3D11GetDevice(&cd, ad);
    if (ad) ad->Release();
    if (dx) dx->Release();
    LUID have = {}; unsigned int node = 0;
    if (r == CUDA_SUCCESS) r = gCuvid.cuDeviceGetLuid((char*)&have, &node, cd);
    if (r == CUDA_SUCCESS && !luid_equal(have, luid)) { err = "The CUDA device is on adapter " + luid_to_string(have) + ", expected " + luid_to_string(luid); return false; }
    if (r == CUDA_SUCCESS) r = gCuvid.cuCtxCreate(&cuda, CU_CTX_SCHED_BLOCKING_SYNC, cd);
    if (r != CUDA_SUCCESS) { cuda = nullptr; fail("Creating the CUDA context", r); err = error; return false; }
    Current current(cuda);
    CUVIDPARSERPARAMS p = {};
    p.CodecType = cudaVideoCodec_HEVC;
    p.ulMaxNumDecodeSurfaces = 1; // onSequence returns the real number
    p.ulMaxDisplayDelay = 0;
    p.pUserData = this;
    p.pfnSequenceCallback = [](void* u, CUVIDEOFORMAT* f) -> int { return ((NvdecHevc*)u)->onSequence(*f); };
    p.pfnDecodePicture = [](void* u, CUVIDPICPARAMS* pic) -> int { return ((NvdecHevc*)u)->onDecode(pic); };
    p.pfnDisplayPicture = [](void* u, CUVIDPARSERDISPINFO* d) -> int { return !d || ((NvdecHevc*)u)->onDisplay(*d); };
    r = gCuvid.cuvidCreateVideoParser(&parser, &p);
    if (r != CUDA_SUCCESS) { parser = nullptr; fail("cuvidCreateVideoParser", r); err = error; return false; }
    return true;
  }

  int width() const { return format.display_area.right - format.display_area.left; }
  int height() const { return format.display_area.bottom - format.display_area.top; }

  // Called with the first sequence header and again after every seek. Returns the number of decode surfaces.
  int onSequence(const CUVIDEOFORMAT& f) {
    if (decoder) {
      if (f.coded_width != format.coded_width || f.coded_height != format.coded_height || f.bit_depth_luma_minus8 != format.bit_depth_luma_minus8 ||
          f.chroma_format != format.chroma_format || memcmp(&f.display_area, &format.display_area, sizeof(f.display_area)) != 0)
        return fail("The video changes its frame size or format, which is not supported");
      if (f.min_num_decode_surfaces > format.min_num_decode_surfaces) return fail("The video changes its reference frame count, which is not supported");
      return format.min_num_decode_surfaces;
    }
    if (f.chroma_format != cudaVideoChromaFormat_420 || f.bit_depth_luma_minus8 || f.bit_depth_chroma_minus8)
      return fail("Only 8-bit 4:2:0 HEVC is supported, this video has " + std::to_string(8 + f.bit_depth_luma_minus8) + " bits" +
                  (f.chroma_format == cudaVideoChromaFormat_420 ? "" : " and another chroma format"));
    CUVIDDECODECAPS caps = {}; caps.eCodecType = f.codec; caps.eChromaFormat = f.chroma_format;
    CUresult r = gCuvid.cuvidGetDecoderCaps(&caps);
    if (r != CUDA_SUCCESS) return fail("cuvidGetDecoderCaps", r);
    if (!caps.bIsSupported || f.coded_width > caps.nMaxWidth || f.coded_height > caps.nMaxHeight || f.coded_width < caps.nMinWidth || f.coded_height < caps.nMinHeight)
      return fail("NVDEC on this GPU cannot decode HEVC at " + std::to_string(f.coded_width) + "x" + std::to_string(f.coded_height));
    format = f;
    format.min_num_decode_surfaces = (unsigned char)std::min(32, f.min_num_decode_surfaces + 3); // keeps NVDEC busy while a frame is copied
    CUVIDDECODECREATEINFO c = {};
    c.ulWidth = c.ulMaxWidth = f.coded_width; c.ulHeight = c.ulMaxHeight = f.coded_height;
    c.ulNumDecodeSurfaces = format.min_num_decode_surfaces; c.ulNumOutputSurfaces = 1;
    c.CodecType = f.codec; c.ChromaFormat = f.chroma_format; c.OutputFormat = cudaVideoSurfaceFormat_NV12;
    c.ulCreationFlags = cudaVideoCreate_PreferCUVID; c.DeinterlaceMode = cudaVideoDeinterlaceMode_Weave;
    c.display_area.left = (short)f.display_area.left; c.display_area.top = (short)f.display_area.top;
    c.display_area.right = (short)f.display_area.right; c.display_area.bottom = (short)f.display_area.bottom;
    c.ulTargetWidth = width(); c.ulTargetHeight = height(); // same size as the display area: cropped, not scaled
    r = gCuvid.cuvidCreateDecoder(&decoder, &c);
    if (r != CUDA_SUCCESS) { decoder = nullptr; return fail("cuvidCreateDecoder", r); }
    if (!share()) return 0;
    return format.min_num_decode_surfaces;
  }

  // Creates the plane textures and the fence, and opens them in CUDA.
  bool share() {
    ID3D11Device5* dev5 = nullptr; HANDLE h = nullptr;
    HRESULT hr = dev->QueryInterface(__uuidof(ID3D11Device5), (void**)&dev5);
    if (SUCCEEDED(hr)) hr = ctx->QueryInterface(__uuidof(ID3D11DeviceContext4), (void**)&ctx4);
    if (SUCCEEDED(hr)) hr = dev5->CreateFence(0, D3D11_FENCE_FLAG_SHARED, __uuidof(ID3D11Fence), (void**)&fence);
    if (SUCCEEDED(hr)) hr = fence->CreateSharedHandle(nullptr, GENERIC_ALL, nullptr, &h);
    safe_release(dev5);
    if (FAILED(hr)) return fail(hr_error("Creating a shared fence", hr));
    CUDA_EXTERNAL_SEMAPHORE_HANDLE_DESC sd = {}; sd.type = kCuSemaphoreD3D11Fence; sd.handle.win32.handle = h;
    CUresult r = gCuvid.cuImportExternalSemaphore(&sem, &sd);
    CloseHandle(h);
    if (r != CUDA_SUCCESS) { sem = nullptr; return fail("cuImportExternalSemaphore", r); }
    for (int i = 0; i < 2; i++) {
      Plane& p = planes[i];
      D3D11_TEXTURE2D_DESC d = {};
      d.Width = (UINT)width() >> i; d.Height = (UINT)height() >> i; d.MipLevels = 1; d.ArraySize = 1; d.SampleDesc.Count = 1;
      d.Format = i ? DXGI_FORMAT_R8G8_UINT : DXGI_FORMAT_R8_UINT; d.BindFlags = D3D11_BIND_SHADER_RESOURCE;
      d.MiscFlags = D3D11_RESOURCE_MISC_SHARED | D3D11_RESOURCE_MISC_SHARED_NTHANDLE;
      IDXGIResource1* res = nullptr; h = nullptr;
      hr = dev->CreateTexture2D(&d, nullptr, &p.tex);
      if (SUCCEEDED(hr)) hr = dev->CreateShaderResourceView(p.tex, nullptr, &p.srv);
      if (SUCCEEDED(hr)) hr = p.tex->QueryInterface(__uuidof(IDXGIResource1), (void**)&res);
      if (SUCCEEDED(hr)) hr = res->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ | DXGI_SHARED_RESOURCE_WRITE, nullptr, &h);
      safe_release(res);
      if (FAILED(hr)) return fail(hr_error("Creating a shared plane texture", hr));
      CUDA_EXTERNAL_MEMORY_HANDLE_DESC md = {};
      md.type = kCuMemoryD3D11Resource; md.handle.win32.handle = h; md.flags = kCuMemoryDedicated;
      md.size = (unsigned long long)width() * d.Height;
      r = gCuvid.cuImportExternalMemory(&p.mem, &md);
      CloseHandle(h);
      if (r != CUDA_SUCCESS) { p.mem = nullptr; return fail("cuImportExternalMemory", r); }
      CUDA_EXTERNAL_MEMORY_MIPMAPPED_ARRAY_DESC ad = {};
      ad.arrayDesc.Width = d.Width; ad.arrayDesc.Height = d.Height;
      ad.arrayDesc.Format = CU_AD_FORMAT_UNSIGNED_INT8; ad.arrayDesc.NumChannels = (unsigned)(i + 1); ad.numLevels = 1;
      r = gCuvid.cuExternalMemoryGetMappedMipmappedArray(&p.mip, p.mem, &ad);
      if (r != CUDA_SUCCESS) { p.mip = nullptr; return fail("cuExternalMemoryGetMappedMipmappedArray", r); }
      r = gCuvid.cuMipmappedArrayGetLevel(&p.arr, p.mip, 0);
      if (r != CUDA_SUCCESS) return fail("cuMipmappedArrayGetLevel", r);
    }
    return true;
  }

  int onDecode(CUVIDPICPARAMS* pic) {
    if (!decoder) return fail("The HEVC stream has no sequence header");
    const CUresult r = gCuvid.cuvidDecodePicture(decoder, pic);
    return r == CUDA_SUCCESS ? 1 : fail("cuvidDecodePicture", r);
  }

  int freeSlot() {
    for (size_t i = 0; i < slots.size(); i++) if (!slots[i].used) return (int)i;
    D3D11_TEXTURE2D_DESC d = {};
    d.Width = (UINT)width(); d.Height = (UINT)height(); d.MipLevels = 1; d.ArraySize = 1; d.SampleDesc.Count = 1;
    d.Format = DXGI_FORMAT_NV12; d.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_UNORDERED_ACCESS;
    D3D11_UNORDERED_ACCESS_VIEW_DESC u = {}; u.ViewDimension = D3D11_UAV_DIMENSION_TEXTURE2D;
    slots.emplace_back();
    Slot& s = slots.back();
    HRESULT hr = dev->CreateTexture2D(&d, nullptr, &s.tex);
    for (int i = 0; i < 2 && SUCCEEDED(hr); i++) {
      u.Format = i ? DXGI_FORMAT_R8G8_UINT : DXGI_FORMAT_R8_UINT; // selects the plane
      hr = dev->CreateUnorderedAccessView(s.tex, &u, &s.uav[i]);
    }
    if (FAILED(hr)) { fail(hr_error("Creating a frame texture", hr)); return -1; }
    return (int)slots.size() - 1;
  }

  int onDisplay(const CUVIDPARSERDISPINFO& d) {
    const int i = freeSlot();
    if (i < 0) return 0;
    CUVIDPROCPARAMS pp = {}; pp.progressive_frame = 1; // interlaced video stays woven
    unsigned long long src = 0; unsigned int pitch = 0;
    CUresult r = gCuvid.cuvidMapVideoFrame(decoder, d.picture_index, &src, &pitch, &pp);
    if (r != CUDA_SUCCESS) return fail("cuvidMapVideoFrame", r);
    // CUDA waits until D3D11 has read the previous frame from the planes, and D3D11 waits for this one.
    CUDA_EXTERNAL_SEMAPHORE_WAIT_PARAMS wait = {}; wait.params.fence.value = fenceValue;
    r = gCuvid.cuWaitExternalSemaphoresAsync(&sem, &wait, 1, nullptr);
    for (int p = 0; p < 2 && r == CUDA_SUCCESS; p++) {
      CUDA_MEMCPY2D m = {};
      m.srcMemoryType = CU_MEMORYTYPE_DEVICE; m.srcDevice = (CUdeviceptr)src; m.srcPitch = pitch; m.srcY = p ? (size_t)height() : 0;
      m.dstMemoryType = CU_MEMORYTYPE_ARRAY; m.dstArray = planes[p].arr;
      m.WidthInBytes = (size_t)width(); m.Height = (size_t)height() >> p;
      r = gCuvid.cuMemcpy2D(&m);
    }
    CUDA_EXTERNAL_SEMAPHORE_SIGNAL_PARAMS done = {}; done.params.fence.value = fenceValue + 1;
    if (r == CUDA_SUCCESS) r = gCuvid.cuSignalExternalSemaphoresAsync(&sem, &done, 1, nullptr);
    gCuvid.cuvidUnmapVideoFrame(decoder, src);
    if (r != CUDA_SUCCESS) return fail("Copying a frame to Direct3D 11", r);
    ctx4->Wait(fence, fenceValue + 1);
    ctx->CSSetShader(copyPlane, nullptr, 0);
    for (int p = 0; p < 2; p++) {
      ctx->CSSetUnorderedAccessViews(0, 1, &slots[i].uav[p], nullptr);
      ctx->CSSetShaderResources(0, 1, &planes[p].srv);
      ctx->Dispatch((((UINT)width() >> p) + 15) / 16, (((UINT)height() >> p) + 15) / 16, 1);
    }
    ID3D11ShaderResourceView* noSrv = nullptr; ID3D11UnorderedAccessView* noUav = nullptr;
    ctx->CSSetShaderResources(0, 1, &noSrv);
    ctx->CSSetUnorderedAccessViews(0, 1, &noUav, nullptr);
    fenceValue += 2;
    ctx4->Signal(fence, fenceValue);
    ctx->Flush(); // the signal must reach the GPU, or CUDA would wait for it forever
    slots[i].used = true;
    ready.push_back({ i, (int64_t)d.timestamp });
    return 1;
  }

  bool parse(const uint8_t* data, size_t size, int64_t pts, unsigned long flags) {
    CUVIDSOURCEDATAPACKET p = {};
    p.payload = data; p.payload_size = (tcu_ulong)size; p.timestamp = pts; p.flags = flags;
    const CUresult r = gCuvid.cuvidParseVideoData(parser, &p);
    if (!error.empty()) return false;
    return r == CUDA_SUCCESS || fail("cuvidParseVideoData", r);
  }

  void recycle(int slot) { slots[(size_t)slot].used = false; }

  // After this the next sample must be a key frame.
  void seeked() {
    Current current(cuda);
    if (!drained) parse(nullptr, 0, 0, CUVID_PKT_ENDOFSTREAM);
    for (auto& f : ready) recycle(f.slot);
    ready.clear();
    atStart = true; drained = false;
  }

  // The next frame in display order; slot is -1 at the end. `read` returns the next compressed sample, null at the end.
  template <class Read>
  bool next(Read read, int& slot, int64_t& pts, std::string& err) {
    slot = -1;
    Current current(cuda);
    while (ready.empty() && !drained) {
      IMFSample* s = nullptr; int64_t at = 0;
      if (!error.empty()) { err = error; return false; }
      if (!read(&s, at, err)) return false;
      bool ok = false;
      if (!s) { ok = parse(nullptr, 0, 0, CUVID_PKT_ENDOFSTREAM); drained = true; }
      else {
        IMFMediaBuffer* b = nullptr; BYTE* p = nullptr; DWORD n = 0;
        if (SUCCEEDED(s->ConvertToContiguousBuffer(&b)) && SUCCEEDED(b->Lock(&p, nullptr, &n))) {
          if (atStart) {
            std::vector<uint8_t> first(header); first.insert(first.end(), p, p + n);
            ok = parse(first.data(), first.size(), at, CUVID_PKT_TIMESTAMP | CUVID_PKT_ENDOFPICTURE); // CUVID_PKT_DISCONTINUITY would drop this frame
            atStart = false;
          } else ok = parse(p, n, at, CUVID_PKT_TIMESTAMP | CUVID_PKT_ENDOFPICTURE);
          b->Unlock();
        } else fail("Reading a compressed frame failed");
        if (b) b->Release();
        s->Release();
      }
      if (!ok) { err = error; return false; }
    }
    if (!ready.empty()) { slot = ready.front().slot; pts = ready.front().pts; ready.pop_front(); }
    return true;
  }
};
