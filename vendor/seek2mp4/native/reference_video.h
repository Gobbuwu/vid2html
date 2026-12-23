// vid2html addition: Stage 1 reference video.
//
//   openReferenceVideo(path)          IMFSourceReader + NVDEC on the pinned adapter, NV12 in VRAM
//                                     (HEVC: IMFSourceReader reads the file, nvdec_hevc.h decodes it)
//   analyzeReferenceVideo(id, n)      next n frames: NVOF 4x4 flow + shaders/csAnalyzeMotion.hlsl
//   readReferenceFrame(id, seconds)   one frame as RGB24, for keyframes; not part of the analysis loop
//   closeReferenceVideo(id)           releases everything and reports the references left on the device
//
// Each video owns its D3D11 device, so closing it returns all of its VRAM. Included by
// seek2mp4_gpu.cpp after osr_host.h, only when build-native-gyp.mjs compiled the shader.
#pragma once
#include <functional>

struct MotionParams { uint32_t W, H, step, tilesX, lumaTol, chromaTol, staticFrames, first; };
static const UINT kMaxTiles = 1024;
static const UINT kTileBytes = 16;

template <class T> static void safe_release(T*& p) { if (p) { p->Release(); p = nullptr; } }

static std::string hr_error(const char* what, HRESULT hr) {
  char b[160]; snprintf(b, sizeof(b), "%s failed (0x%08lx)", what, (unsigned long)hr);
  return b;
}

static const char* codec_name(const GUID& g) {
  if (g == MFVideoFormat_H264) return "h264";
  if (g == MFVideoFormat_HEVC || g == MFVideoFormat_HEVC_ES) return "hevc";
  if (g == MFVideoFormat_AV1) return "av1";
  if (g == MFVideoFormat_VP90) return "vp9";
  if (g == MFVideoFormat_VP80) return "vp8";
  return "other";
}

#include "mp4_edit_list.h"
#include "nvdec_hevc.h"

// A decoded NV12 frame in VRAM: a slice of a Media Foundation decoder array, kept by its sample, or a slot
// of NvdecHevc.
struct VideoFrame {
  ID3D11Texture2D* tex = nullptr; UINT sub = 0, x = 0, y = 0; // the picture starts at (x, y)
  int64_t pts = 0;                                            // 100 ns units
  IMFSample* sample = nullptr; int slot = -1;
};

struct ReferenceVideo {
  static const int kStaging = 8; // frames in flight before the oldest summary is read

  ID3D11Device* dev = nullptr; ID3D11DeviceContext* ctx = nullptr;
  IMFDXGIDeviceManager* mgr = nullptr; IMFSourceReader* reader = nullptr;
  std::unique_ptr<NvdecHevc> hevc; // null: Media Foundation decodes
  VideoFrame pending; // decoded, not yet used: the first frame after open(), or the one readFrame() stopped at

  ID3D11Texture2D* frame[2] = {}; ID3D11ShaderResourceView* frameY[2] = {}; ID3D11ShaderResourceView* frameUV[2] = {};
  ID3D11Texture2D* age[2] = {}; ID3D11ShaderResourceView* ageSrv[2] = {}; ID3D11UnorderedAccessView* ageUav[2] = {};
  ID3D11Texture2D* flow = nullptr; ID3D11ShaderResourceView* flowSrv = nullptr;
  NvOFHandle of = nullptr; NvOFGPUBufferHandle ofFrame[2] = {}; NvOFGPUBufferHandle ofFlow = nullptr;
  ID3D11Buffer* tiles = nullptr; ID3D11UnorderedAccessView* tilesUav = nullptr; ID3D11Buffer* staging[kStaging] = {};
  ID3D11Buffer* cb = nullptr; ID3D11ComputeShader* cs = nullptr;
  ID3D11Texture2D* readback = nullptr; // one full frame, for readFrame() only

  int W = 0, H = 0; UINT cropX = 0, cropY = 0;
  double fps = 0, duration = 0;
  bool bt709 = true, fullRange = false;
  std::string codec;
  LUID luid = {};
  UINT step = 1, tilesX = 0, tilesY = 0;
  int cur = 0; uint64_t analyzed = 0; bool eof = false;
  int64_t startPts = 0; // time 0 for callers: Media Foundation ignores the edit list that hides the B-frame delay
  bool moved = false; // readFrame() was used
  bool busy = false; // JS thread only: async work is queued or running

  ~ReferenceVideo() { close(); }

  // Returns the references still held on the D3D11 device: 0 when all of its memory is free.
  ULONG close() {
    release(pending);
    safe_release(reader);
    safe_release(mgr);
    if (gGpu.nvofApiLoaded) {
      std::lock_guard<std::mutex> lk(gGpu.nvofMtx);
      for (auto& h : ofFrame) if (h) { gGpu.nvofFn.nvOFUnregisterResourceD3D11(h); h = nullptr; }
      if (ofFlow) { gGpu.nvofFn.nvOFUnregisterResourceD3D11(ofFlow); ofFlow = nullptr; }
      if (of) { gGpu.nvofFn.nvOFDestroy(of); of = nullptr; }
    }
    hevc.reset(); // frees the CUDA context
    if (ctx) ctx->ClearState();
    for (int i = 0; i < 2; i++) {
      safe_release(frameY[i]); safe_release(frameUV[i]); safe_release(frame[i]);
      safe_release(ageSrv[i]); safe_release(ageUav[i]); safe_release(age[i]);
    }
    safe_release(flowSrv); safe_release(flow);
    safe_release(tilesUav); safe_release(tiles);
    for (auto& s : staging) safe_release(s);
    safe_release(cb); safe_release(cs); safe_release(readback);
    if (ctx) { ctx->Flush(); safe_release(ctx); } // Flush: D3D11 destroys released objects lazily
    ULONG left = 0;
    if (dev) {
      // Media Foundation lets go of the decoder on its own threads, shortly after the reader is gone.
      for (int i = 0; i < 400; i++) {
        dev->AddRef(); left = dev->Release() - 1;
        if (left == 0) break;
        Sleep(5);
      }
      safe_release(dev);
    }
    return left;
  }

  // With `decodeOnly` there is no motion analysis, and none of the VRAM that it needs: Stage 4 only reads frames.
  bool open(const std::string& path, std::string& err, bool decodeOnly = false) {
    HRESULT hr = create_pinned_device(D3D11_CREATE_DEVICE_VIDEO_SUPPORT, &dev, &ctx, err);
    if (FAILED(hr)) return false;
    ID3D10Multithread* mt = nullptr; // the decoder uses the device from its own threads
    if (FAILED(dev->QueryInterface(__uuidof(ID3D10Multithread), (void**)&mt)) || !mt) { err = "ID3D10Multithread unavailable"; return false; }
    mt->SetMultithreadProtected(TRUE); mt->Release();
    device_luid(dev, luid);
    return openReader(path, err) && (decodeOnly || (createResources(err) && createFlow(err)));
  }

  void release(VideoFrame& f) {
    if (f.slot >= 0) hevc->recycle(f.slot); else safe_release(f.tex);
    safe_release(f.sample);
    f = VideoFrame();
  }

  bool openReader(const std::string& path, std::string& err) {
    if (!ensure_mf_started()) { err = "Media Foundation unavailable"; return false; }
    UINT token = 0;
    HRESULT hr = MFCreateDXGIDeviceManager(&token, &mgr);
    if (SUCCEEDED(hr)) hr = mgr->ResetDevice(dev, token);
    if (FAILED(hr)) { err = hr_error("MFCreateDXGIDeviceManager", hr); return false; }
    if (!mf_manager_is_pinned(mgr, err)) return false;
    IMFAttributes* attrs = nullptr;
    if (FAILED(MFCreateAttributes(&attrs, 2))) { err = "MFCreateAttributes failed"; return false; }
    attrs->SetUnknown(MF_SOURCE_READER_D3D_MANAGER, mgr);
    attrs->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE);
    hr = create_source_reader(path, attrs, &reader);
    attrs->Release();
    if (FAILED(hr)) { err = hr_error("Opening the video", hr); return false; }

    const DWORD stream = (DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM;
    reader->SetStreamSelection((DWORD)MF_SOURCE_READER_ALL_STREAMS, FALSE);
    if (FAILED(reader->SetStreamSelection(stream, TRUE))) { err = "The file has no video stream"; return false; }
    IMFMediaType* nativeType = nullptr;
    if (FAILED(reader->GetNativeMediaType(stream, 0, &nativeType)) || !nativeType) { err = "The video stream has no media type"; return false; }
    GUID sub = {}; UINT32 num = 0, den = 0;
    nativeType->GetGUID(MF_MT_SUBTYPE, &sub); codec = codec_name(sub);
    if (SUCCEEDED(MFGetAttributeRatio(nativeType, MF_MT_FRAME_RATE, &num, &den)) && den) fps = (double)num / den;
    const bool ok = codec == "hevc" ? openHevc(path, nativeType, err) : openDecoder(err);
    nativeType->Release();
    if (!ok) return false;
    PROPVARIANT pv; PropVariantInit(&pv);
    if (SUCCEEDED(reader->GetPresentationAttribute((DWORD)MF_SOURCE_READER_MEDIASOURCE, MF_PD_DURATION, &pv)) && pv.vt == VT_UI8)
      duration = (double)pv.uhVal.QuadPart / 1e7;
    PropVariantClear(&pv);

    // The first frame proves that hardware on this device decodes the video.
    if (!nextFrame(pending, err)) {
      if (!hevc) err += "; the decoder may not support this " + codec + " profile (8-bit 4:2:0 is required)";
      return false;
    }
    if (!pending.tex) { err = "The video has no frames"; return false; }
    startPts = pending.pts;
    return true;
  }

  bool openDecoder(std::string& err) {
    IMFMediaType* want = nullptr;
    if (FAILED(MFCreateMediaType(&want))) { err = "MFCreateMediaType failed"; return false; }
    want->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    want->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
    const HRESULT hr = reader->SetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, nullptr, want);
    want->Release();
    if (SUCCEEDED(hr)) return readType(err);
    err = hr_error(("Decoding " + codec + " to NV12").c_str(), hr);
    if (hr == MF_E_TOPO_CODEC_NOT_FOUND || hr == MF_E_INVALIDMEDIATYPE)
      err += codec == "av1" ? ": Windows has no AV1 decoder; install the free \"AV1 Video Extension\" from the Microsoft Store"
                            : ": only 8-bit 4:2:0 video that Windows can decode is supported";
    return false;
  }

  // A second reader without Direct3D: it only has to hand out the compressed samples.
  bool openHevc(const std::string& path, IMFMediaType* nativeType, std::string& err) {
    const DWORD stream = (DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM;
    safe_release(reader);
    HRESULT hr = create_source_reader(path, nullptr, &reader);
    if (SUCCEEDED(hr)) hr = reader->SetStreamSelection((DWORD)MF_SOURCE_READER_ALL_STREAMS, FALSE);
    if (SUCCEEDED(hr)) hr = reader->SetStreamSelection(stream, TRUE);
    if (SUCCEEDED(hr)) hr = reader->SetCurrentMediaType(stream, nullptr, nativeType);
    if (FAILED(hr)) { err = hr_error("Reading compressed HEVC", hr); return false; }
    UINT32 n = 0; std::vector<uint8_t> header;
    if (SUCCEEDED(nativeType->GetBlobSize(MF_MT_MPEG_SEQUENCE_HEADER, &n)) && n) {
      header.resize(n);
      nativeType->GetBlob(MF_MT_MPEG_SEQUENCE_HEADER, header.data(), n, &n);
    }
    hevc = std::make_unique<NvdecHevc>();
    return hevc->open(dev, ctx, luid, std::move(header), err);
  }

  bool readType(std::string& err) {
    IMFMediaType* t = nullptr;
    if (FAILED(reader->GetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, &t)) || !t) { err = "GetCurrentMediaType failed"; return false; }
    UINT32 w = 0, h = 0, v = 0, n = 0; MFVideoArea ap = {};
    MFGetAttributeSize(t, MF_MT_FRAME_SIZE, &w, &h);
    if (SUCCEEDED(t->GetBlob(MF_MT_MINIMUM_DISPLAY_APERTURE, (UINT8*)&ap, sizeof(ap), &n)) && n == sizeof(ap) && ap.Area.cx > 0 && ap.Area.cy > 0) {
      w = (UINT32)ap.Area.cx; h = (UINT32)ap.Area.cy; cropX = (UINT)ap.OffsetX.value; cropY = (UINT)ap.OffsetY.value;
    }
    bt709 = SUCCEEDED(t->GetUINT32(MF_MT_YUV_MATRIX, &v)) ? v != MFVideoTransferMatrix_BT601 : h >= 720;
    fullRange = SUCCEEDED(t->GetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, &v)) && v == MFNominalRange_0_255;
    t->Release();
    return setSize(w, h, err);
  }

  bool setSize(UINT32 w, UINT32 h, std::string& err) {
    w &= ~1u; h &= ~1u; // NV12 has one chroma sample per 2x2 pixels
    if (w < 32 || h < 32 || w > 8192 || h > 8192) { err = "The video must be 32 to 8192 pixels wide and high"; return false; }
    if (W && (W != (int)w || H != (int)h)) { err = "The video changes its frame size, which is not supported"; return false; }
    W = (int)w; H = (int)h;
    return true;
  }

  // The next sample: decoded, or compressed for HEVC. *out stays null at the end of the video.
  bool nextSample(IMFSample** out, int64_t& pts, std::string& err) {
    *out = nullptr;
    while (true) {
      DWORD flags = 0; LONGLONG ts = 0; IMFSample* s = nullptr;
      const HRESULT hr = reader->ReadSample((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, nullptr, &flags, &ts, &s);
      if (FAILED(hr) || (flags & MF_SOURCE_READERF_ERROR)) { safe_release(s); err = hr_error("Reading a frame", hr); return false; }
      if (!hevc && (flags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED) && !readType(err)) { safe_release(s); return false; }
      if (s) { *out = s; pts = ts; return true; }
      if (flags & MF_SOURCE_READERF_ENDOFSTREAM) return true;
    }
  }

  // f.tex stays null at the end of the video.
  bool nextFrame(VideoFrame& f, std::string& err) {
    f = VideoFrame();
    if (!hevc) {
      if (!nextSample(&f.sample, f.pts, err)) return false;
      if (f.sample && !surfaceOf(f.sample, &f.tex, f.sub, err)) { release(f); return false; }
      f.x = cropX; f.y = cropY;
      return true;
    }
    auto read = [this](IMFSample** s, int64_t& pts, std::string& e) { return nextSample(s, pts, e); };
    if (!hevc->next(read, f.slot, f.pts, err)) return false;
    if (f.slot < 0) return true;
    f.tex = hevc->slots[(size_t)f.slot].tex;
    if (W) return true;
    const auto& v = hevc->format.video_signal_description;
    bt709 = v.matrix_coefficients == 5 || v.matrix_coefficients == 6 ? false : v.matrix_coefficients == 1 || hevc->height() >= 720;
    fullRange = v.video_full_range_flag != 0;
    if (setSize((UINT32)hevc->width(), (UINT32)hevc->height(), err)) return true;
    release(f);
    return false;
  }

  void copyFrame(ID3D11Texture2D* dst, const VideoFrame& f) {
    const D3D11_BOX box = { f.x, f.y, 0, f.x + (UINT)W, f.y + (UINT)H, 1 };
    ctx->CopySubresourceRegion(dst, 0, 0, 0, 0, f.tex, f.sub, &box);
  }

  // The decoder surface behind a sample (AddRef'd): a slice of a decoder texture array of this device.
  bool surfaceOf(IMFSample* s, ID3D11Texture2D** tex, UINT& sub, std::string& err) {
    *tex = nullptr;
    IMFMediaBuffer* buf = nullptr; IMFDXGIBuffer* dx = nullptr;
    if (SUCCEEDED(s->GetBufferByIndex(0, &buf)) && buf) {
      if (SUCCEEDED(buf->QueryInterface(__uuidof(IMFDXGIBuffer), (void**)&dx)) && dx) {
        dx->GetResource(__uuidof(ID3D11Texture2D), (void**)tex);
        dx->GetSubresourceIndex(&sub);
        dx->Release();
      }
      buf->Release();
    }
    if (*tex) {
      D3D11_TEXTURE2D_DESC d = {}; (*tex)->GetDesc(&d);
      ID3D11Device* owner = nullptr; (*tex)->GetDevice(&owner);
      const bool same = owner == dev; if (owner) owner->Release();
      if (same && d.Format == DXGI_FORMAT_NV12 && (d.BindFlags & D3D11_BIND_DECODER)) return true;
      safe_release(*tex);
    }
    err = "This " + codec + " video is not decoded by the NVIDIA hardware decoder (8-bit 4:2:0 is required)";
    return false;
  }

  bool createResources(std::string& err) {
    for (step = 1;; step++) {
      tilesX = ((UINT)W + 16 * step - 1) / (16 * step); tilesY = ((UINT)H + 16 * step - 1) / (16 * step);
      if (tilesX * tilesY <= kMaxTiles) break;
    }
    HRESULT hr = S_OK;
    auto ok = [&](HRESULT h) { if (SUCCEEDED(hr)) hr = h; return SUCCEEDED(hr); };
    D3D11_TEXTURE2D_DESC td = {};
    td.Width = flowWidth(); td.Height = flowHeight(); td.MipLevels = 1; td.ArraySize = 1; td.SampleDesc.Count = 1;
    td.Format = DXGI_FORMAT_NV12; td.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
    D3D11_TEXTURE2D_DESC ad = td;
    ad.Width = (UINT)W; ad.Height = (UINT)H; ad.Format = DXGI_FORMAT_R8G8_UINT;
    ad.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_UNORDERED_ACCESS;
    D3D11_TEXTURE2D_DESC fd = td;
    fd.Width = td.Width / 4; fd.Height = td.Height / 4; fd.Format = DXGI_FORMAT_R16G16_SINT;
    D3D11_SHADER_RESOURCE_VIEW_DESC y = {}; y.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D; y.Texture2D.MipLevels = 1;
    D3D11_SHADER_RESOURCE_VIEW_DESC uv = y;
    y.Format = DXGI_FORMAT_R8_UNORM; uv.Format = DXGI_FORMAT_R8G8_UNORM;
    for (int i = 0; i < 2 && SUCCEEDED(hr); i++) {
      ok(dev->CreateTexture2D(&td, nullptr, &frame[i])) &&
        ok(dev->CreateShaderResourceView(frame[i], &y, &frameY[i])) &&
        ok(dev->CreateShaderResourceView(frame[i], &uv, &frameUV[i])) &&
        ok(dev->CreateTexture2D(&ad, nullptr, &age[i])) &&
        ok(dev->CreateShaderResourceView(age[i], nullptr, &ageSrv[i])) &&
        ok(dev->CreateUnorderedAccessView(age[i], nullptr, &ageUav[i]));
    }
    if (SUCCEEDED(hr) && ok(dev->CreateTexture2D(&fd, nullptr, &flow))) ok(dev->CreateShaderResourceView(flow, nullptr, &flowSrv));
    D3D11_BUFFER_DESC bd = {};
    bd.ByteWidth = tilesX * tilesY * kTileBytes; bd.StructureByteStride = kTileBytes;
    bd.BindFlags = D3D11_BIND_UNORDERED_ACCESS; bd.MiscFlags = D3D11_RESOURCE_MISC_BUFFER_STRUCTURED;
    if (SUCCEEDED(hr) && ok(dev->CreateBuffer(&bd, nullptr, &tiles))) ok(dev->CreateUnorderedAccessView(tiles, nullptr, &tilesUav));
    bd.BindFlags = 0; bd.Usage = D3D11_USAGE_STAGING; bd.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    for (auto& s : staging) if (SUCCEEDED(hr)) ok(dev->CreateBuffer(&bd, nullptr, &s));
    D3D11_BUFFER_DESC cd = {}; cd.ByteWidth = sizeof(MotionParams); cd.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
    if (SUCCEEDED(hr)) ok(dev->CreateBuffer(&cd, nullptr, &cb));
    if (FAILED(hr)) { err = hr_error("Creating the analysis buffers", hr); return false; }
    return create_cs_dxbc(dev, csAnalyzeMotionDxbc, sizeof(csAnalyzeMotionDxbc), &cs, err);
  }

  // NVOF has a minimum input size; smaller videos sit in the top left corner of a larger texture.
  UINT flowWidth() const { return (UINT)((std::max(W, 704) + 3) & ~3); }
  UINT flowHeight() const { return (UINT)((std::max(H, 240) + 3) & ~3); }

  bool nvofFailed(const char* what, NV_OF_STATUS st, std::string& err) {
    char b[256] = {}; uint32_t n = sizeof(b);
    if (of && gGpu.nvofFn.nvOFGetLastError) gGpu.nvofFn.nvOFGetLastError(of, b, &n);
    err = std::string(what) + " failed (status " + std::to_string(st) + (b[0] ? std::string(": ") + b : "") + ")";
    return false;
  }

  bool createFlow(std::string& err) {
    if (!gGpu.ensureNvofApi(dev, ctx)) { err = "NVIDIA Optical Flow (nvofapi64.dll) is unavailable on this GPU"; return false; }
    std::lock_guard<std::mutex> lk(gGpu.nvofMtx);
    NV_OF_STATUS st = gGpu.nvofFn.nvCreateOpticalFlowD3D11(dev, ctx, &of);
    if (st != NV_OF_SUCCESS || !of) return nvofFailed("nvCreateOpticalFlowD3D11", st, err);
    NV_OF_INIT_PARAMS ip = {};
    ip.width = flowWidth(); ip.height = flowHeight();
    ip.outGridSize = NV_OF_OUTPUT_VECTOR_GRID_SIZE_4; ip.mode = NV_OF_MODE_OPTICALFLOW;
    ip.perfLevel = NV_OF_PERF_LEVEL_MEDIUM; ip.inputBufferFormat = NV_OF_BUFFER_FORMAT_NV12;
    st = gGpu.nvofFn.nvOFInit(of, &ip);
    if (st != NV_OF_SUCCESS) return nvofFailed("nvOFInit", st, err);
    for (int i = 0; i < 2; i++) {
      st = gGpu.nvofFn.nvOFRegisterResourceD3D11(of, frame[i], &ofFrame[i]);
      if (st != NV_OF_SUCCESS) return nvofFailed("nvOFRegisterResourceD3D11(frame)", st, err);
    }
    st = gGpu.nvofFn.nvOFRegisterResourceD3D11(of, flow, &ofFlow);
    if (st != NV_OF_SUCCESS) return nvofFailed("nvOFRegisterResourceD3D11(flow)", st, err);
    return true;
  }

  bool analyzeFrame(const VideoFrame& f, std::string& err) {
    const int prev = cur; cur = 1 - cur;
    copyFrame(frame[cur], f);
    const bool first = analyzed == 0;
    if (!first) {
      NV_OF_EXECUTE_INPUT_PARAMS in = {}; NV_OF_EXECUTE_OUTPUT_PARAMS out = {};
      in.inputFrame = ofFrame[prev]; in.referenceFrame = ofFrame[cur];
      in.disableTemporalHints = 1; // each pair stands alone, so results do not depend on history
      out.outputBuffer = ofFlow;
      const NV_OF_STATUS st = gGpu.nvofExecute(of, &in, &out);
      if (st != NV_OF_SUCCESS) return nvofFailed("nvOFExecute", st, err);
    }
    const uint32_t staticFrames = (uint32_t)std::min(250.0, std::max(3.0, std::ceil((fps > 0 ? fps : 30.0) * 0.5)));
    const MotionParams p = { (uint32_t)W, (uint32_t)H, step, tilesX, 6, 6, staticFrames, first ? 1u : 0u };
    ctx->UpdateSubresource(cb, 0, nullptr, &p, 0, 0);
    ID3D11ShaderResourceView* srvs[6] = { frameY[prev], frameUV[prev], frameY[cur], frameUV[cur], flowSrv, ageSrv[prev] };
    ID3D11UnorderedAccessView* uavs[2] = { ageUav[cur], tilesUav };
    ID3D11ShaderResourceView* noSrvs[6] = {}; ID3D11UnorderedAccessView* noUavs[2] = {};
    ctx->CSSetShader(cs, nullptr, 0);
    ctx->CSSetConstantBuffers(0, 1, &cb);
    ctx->CSSetShaderResources(0, 6, srvs);
    ctx->CSSetUnorderedAccessViews(0, 2, uavs, nullptr);
    ctx->Dispatch(tilesX, tilesY, 1);
    ctx->CSSetShaderResources(0, 6, noSrvs);
    ctx->CSSetUnorderedAccessViews(0, 2, noUavs, nullptr);
    ctx->CopyResource(staging[analyzed % kStaging], tiles);
    ctx->Flush();
    analyzed++;
    return true;
  }

  // Appends the tile summaries and times (seconds) of the next frames, at most `maxFrames`.
  bool analyze(uint32_t maxFrames, std::vector<uint8_t>& out, std::vector<double>& times, std::string& err) {
    if (moved) { err = "readReferenceFrame moved the video; analyze it first"; return false; }
    const size_t bytes = (size_t)tilesX * tilesY * kTileBytes;
    uint64_t collected = analyzed; // the staging ring holds frames [collected, analyzed)
    auto collect = [&]() {
      D3D11_MAPPED_SUBRESOURCE m = {}; ID3D11Buffer* b = staging[collected % kStaging];
      const HRESULT hr = ctx->Map(b, 0, D3D11_MAP_READ, 0, &m);
      if (FAILED(hr)) { err = hr_error("Reading the tile summary", hr); return false; }
      out.insert(out.end(), (uint8_t*)m.pData, (uint8_t*)m.pData + bytes);
      ctx->Unmap(b, 0);
      collected++;
      return true;
    };
    for (uint32_t i = 0; i < maxFrames && !eof; i++) {
      VideoFrame f = pending; pending = VideoFrame();
      if (!f.tex && !nextFrame(f, err)) return false;
      if (!f.tex) { eof = true; break; }
      if (analyzed - collected == kStaging && !collect()) { release(f); return false; }
      const int64_t pts = f.pts;
      const bool ok = analyzeFrame(f, err);
      release(f);
      if (!ok) return false;
      times.push_back((double)(pts - startPts) / 1e7);
    }
    while (collected < analyzed) if (!collect()) return false;
    return true;
  }

  // The frame shown at `seconds`: the last one that starts at or before it (0.5 ms tolerance).
  // The caller releases `best`.
  bool frameAt(double seconds, VideoFrame& best, double& at, std::string& err) {
    const int64_t target = (int64_t)llround(seconds * 1e7) + startPts + 5000;
    moved = true;
    best = pending; pending = VideoFrame();
    if (!best.tex || target < best.pts || target > best.pts + 20000000LL) {
      release(best);
      // A seek lands on a key frame. Frames shown before an open-GOP key frame cannot be decoded from it,
      // so when the first frame is already past the target, start further back.
      for (int64_t back = 0;; back = back ? back * 4 : 10000000LL) {
        const int64_t from = std::max<int64_t>(0, target - back);
        PROPVARIANT pv; PropVariantInit(&pv); pv.vt = VT_I8; pv.hVal.QuadPart = from;
        const HRESULT hr = reader->SetCurrentPosition(GUID_NULL, pv);
        if (FAILED(hr)) { err = hr_error("Seeking", hr); return false; }
        if (hevc) hevc->seeked();
        eof = false;
        if (!nextFrame(best, err)) return false;
        if (from == 0 || (best.tex && best.pts <= target)) break;
        release(best);
      }
    }
    // One frame past the target has to be read to know which one is last.
    while (!best.tex || best.pts <= target) {
      VideoFrame f;
      if (!nextFrame(f, err)) { release(best); return false; }
      if (!f.tex) { eof = true; break; }
      if (f.pts > target && best.tex) { pending = f; break; }
      release(best); best = f;
    }
    if (!best.tex) { err = "No frame at this time"; return false; }
    at = (double)(best.pts - startPts) / 1e7;
    return true;
  }

  bool readFrame(double seconds, std::vector<uint8_t>& rgb, double& at, std::string& err) {
    VideoFrame f;
    if (!frameAt(seconds, f, at, err)) return false;
    const bool ok = toRgb(f, rgb, err);
    release(f);
    return ok;
  }

  bool toRgb(const VideoFrame& f, std::vector<uint8_t>& rgb, std::string& err) {
    if (!readback) {
      D3D11_TEXTURE2D_DESC d = {};
      d.Width = (UINT)W; d.Height = (UINT)H; d.MipLevels = 1; d.ArraySize = 1; d.SampleDesc.Count = 1;
      d.Format = DXGI_FORMAT_NV12; d.Usage = D3D11_USAGE_STAGING; d.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
      const HRESULT hr = dev->CreateTexture2D(&d, nullptr, &readback);
      if (FAILED(hr)) { err = hr_error("Creating the readback texture", hr); return false; }
    }
    copyFrame(readback, f);
    D3D11_MAPPED_SUBRESOURCE m = {};
    const HRESULT hr = ctx->Map(readback, 0, D3D11_MAP_READ, 0, &m);
    if (FAILED(hr)) { err = hr_error("Reading the frame", hr); return false; }
    std::vector<uint8_t> nv12((size_t)W * H * 3 / 2); // copied out first: mapped memory is slow to read twice
    for (int r = 0; r < H * 3 / 2; r++) memcpy(&nv12[(size_t)r * W], (uint8_t*)m.pData + (size_t)r * m.RowPitch, (size_t)W);
    ctx->Unmap(readback, 0);

    // 16.16 fixed point. Chroma is interpolated: cosited horizontally, centered vertically (MPEG-2).
    const double kr = bt709 ? 0.2126 : 0.299, kb = bt709 ? 0.0722 : 0.114, kg = 1 - kr - kb;
    const double ys = fullRange ? 1.0 : 255.0 / 219.0, cs8 = fullRange ? 1.0 : 255.0 / 224.0;
    auto fix = [](double v) { return (int)lround(v * 65536.0); };
    const int cy = fix(ys), rv = fix(2 * (1 - kr) * cs8), bu = fix(2 * (1 - kb) * cs8);
    const int gu = fix(2 * (1 - kb) * kb / kg * cs8), gv = fix(2 * (1 - kr) * kr / kg * cs8), y0 = fullRange ? 0 : 16;
    auto clamp8 = [](int v) { v = (v + 32768) >> 16; return (uint8_t)(v < 0 ? 0 : v > 255 ? 255 : v); };
    rgb.resize((size_t)W * H * 3);
    const uint8_t* chroma = &nv12[(size_t)W * H];
    const int cw = W / 2, ch = H / 2;
    std::vector<int> row((size_t)cw * 2); // chroma of this line, times 4
    for (int yy = 0; yy < H; yy++) {
      const int c0 = yy / 2, c1 = std::min(ch - 1, std::max(0, c0 + ((yy & 1) ? 1 : -1)));
      const uint8_t* a = chroma + (size_t)c0 * W; const uint8_t* b = chroma + (size_t)c1 * W;
      for (int i = 0; i < cw * 2; i++) row[i] = 3 * a[i] + b[i];
      const uint8_t* luma = &nv12[(size_t)yy * W]; uint8_t* o = &rgb[(size_t)yy * W * 3];
      for (int x = 0; x < W; x++, o += 3) {
        const int i = (x / 2) * 2, j = (x & 1) ? std::min(i + 2, cw * 2 - 2) : i;
        const int u8 = row[i] + row[j] - 1024, v8 = row[i + 1] + row[j + 1] - 1024; // times 8
        const int l = cy * (luma[x] - y0);
        o[0] = clamp8(l + (int)(((int64_t)rv * v8) >> 3));
        o[1] = clamp8(l - (int)(((int64_t)gu * u8 + (int64_t)gv * v8) >> 3));
        o[2] = clamp8(l + (int)(((int64_t)bu * u8) >> 3));
      }
    }
    return true;
  }
};

// JS thread only. Raw pointers on purpose: at process exit Windows frees the GPU objects, and running
// their destructors while DLLs unload could hang.
static std::map<int, ReferenceVideo*> gVideos;
static int gNextVideoId = 1;

static ReferenceVideo* find_video(napi_env env, napi_value v) {
  int32_t id = 0; p_get_value_int32(env, v, &id);
  auto it = gVideos.find(id);
  return it == gVideos.end() ? nullptr : it->second;
}

struct VideoJob {
  ReferenceVideo* video = nullptr;
  std::function<bool(std::string&)> run;       // worker thread
  std::function<void(napi_env, napi_value)> fill; // JS thread, on success
  napi_deferred deferred = nullptr; napi_async_work work = nullptr;
  bool ok = false; std::string err;
};

// Runs `run` on a worker thread and resolves to {ok: true, ...fill} or {ok: false, error}.
static napi_value start_video_job(napi_env env, std::unique_ptr<VideoJob> job) {
  napi_value promise = nullptr, name = nullptr;
  if (p_create_promise(env, &job->deferred, &promise) != 0) { p_throw_error(env, nullptr, "napi_create_promise failed"); return nullptr; }
  p_create_string_utf8(env, "vid2html_reference_video", NAPI_AUTO_LENGTH, &name);
  auto execute = [](napi_env, void* d) { auto* j = (VideoJob*)d; j->ok = j->run(j->err); };
  auto complete = [](napi_env e, napi_status status, void* d) {
    std::unique_ptr<VideoJob> j((VideoJob*)d);
    p_delete_async_work(e, j->work);
    j->video->busy = false;
    if (status != 0 || !j->ok) { p_resolve_deferred(e, j->deferred, make_failure(e, j->err.empty() ? "cancelled" : j->err)); return; }
    napi_value out; p_create_object(e, &out);
    set_prop_bool(e, out, "ok", true);
    j->fill(e, out);
    p_resolve_deferred(e, j->deferred, out);
  };
  VideoJob* raw = job.get();
  if (p_create_async_work(env, nullptr, name, execute, complete, raw, &raw->work) != 0 || p_queue_async_work(env, raw->work) != 0) {
    p_resolve_deferred(env, raw->deferred, make_failure(env, "napi_queue_async_work failed"));
    return promise;
  }
  raw->video->busy = true;
  job.release();
  return promise;
}

static napi_value resolved_failure(napi_env env, const std::string& err) {
  napi_deferred d = nullptr; napi_value promise = nullptr;
  p_create_promise(env, &d, &promise);
  p_resolve_deferred(env, d, make_failure(env, err));
  return promise;
}

// openReferenceVideo(path) -> {ok, id, width, height, fps, duration, codec, hardware, adapterLuid,
//                              tileSize, tilesX, tilesY, staticSeconds} | {ok: false, error}
static napi_value js_openReferenceVideo(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) return make_failure(env, "openReferenceVideo(path)");
  auto v = std::make_unique<ReferenceVideo>(); std::string err;
  if (!v->open(get_utf8_arg(env, args[0]), err)) return make_failure(env, err);
  const int id = gNextVideoId++;
  napi_value out; p_create_object(env, &out);
  set_prop_bool(env, out, "ok", true); set_prop_int(env, out, "id", id);
  set_prop_int(env, out, "width", v->W); set_prop_int(env, out, "height", v->H);
  set_prop_double(env, out, "fps", v->fps); set_prop_double(env, out, "duration", v->duration);
  set_prop_str(env, out, "codec", v->codec.c_str()); set_prop_bool(env, out, "hardware", true); // open() fails otherwise
  set_prop_str(env, out, "adapterLuid", luid_to_string(v->luid).c_str());
  set_prop_int(env, out, "tileSize", (int32_t)(16 * v->step));
  set_prop_int(env, out, "tilesX", (int32_t)v->tilesX); set_prop_int(env, out, "tilesY", (int32_t)v->tilesY);
  gVideos[id] = v.release();
  return out;
}

// analyzeReferenceVideo(id, maxFrames) -> Promise<{ok, frames, eof, times: Buffer(f64), tiles: Buffer}>
static napi_value js_analyzeReferenceVideo(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value args[2]; uint32_t n = 0;
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  ReferenceVideo* v = argc >= 2 ? find_video(env, args[0]) : nullptr;
  if (!v) return resolved_failure(env, "unknown reference video");
  if (v->busy) return resolved_failure(env, "the reference video is busy");
  p_get_value_uint32(env, args[1], &n);
  if (n < 1 || n > 1000) return resolved_failure(env, "maxFrames must be 1 to 1000");
  struct Result { std::vector<uint8_t> tiles; std::vector<double> times; };
  auto r = std::make_shared<Result>();
  auto job = std::make_unique<VideoJob>();
  job->video = v;
  job->run = [v, n, r](std::string& err) { return v->analyze(n, r->tiles, r->times, err); };
  job->fill = [v, r](napi_env e, napi_value out) {
    napi_value b = nullptr;
    set_prop_int(e, out, "frames", (int32_t)r->times.size()); set_prop_bool(e, out, "eof", v->eof);
    p_create_buffer_copy(e, r->times.size() * sizeof(double), r->times.data(), nullptr, &b); p_set_named_property(e, out, "times", b);
    p_create_buffer_copy(e, r->tiles.size(), r->tiles.data(), nullptr, &b); p_set_named_property(e, out, "tiles", b);
  };
  return start_video_job(env, std::move(job));
}

// readReferenceFrame(id, seconds) -> Promise<{ok, time, width, height, rgb: Buffer}>
static napi_value js_readReferenceFrame(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value args[2]; double seconds = 0;
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  ReferenceVideo* v = argc >= 2 ? find_video(env, args[0]) : nullptr;
  if (!v) return resolved_failure(env, "unknown reference video");
  if (v->busy) return resolved_failure(env, "the reference video is busy");
  if (p_get_value_double(env, args[1], &seconds) != 0 || !(seconds >= 0 && seconds < 1e6)) return resolved_failure(env, "bad time");
  struct Result { std::vector<uint8_t> rgb; double at = 0; };
  auto r = std::make_shared<Result>();
  auto job = std::make_unique<VideoJob>();
  job->video = v;
  job->run = [v, seconds, r](std::string& err) { return v->readFrame(seconds, r->rgb, r->at, err); };
  job->fill = [v, r](napi_env e, napi_value out) {
    napi_value b = nullptr;
    set_prop_double(e, out, "time", r->at);
    set_prop_int(e, out, "width", v->W); set_prop_int(e, out, "height", v->H);
    p_create_buffer_copy(e, r->rgb.size(), r->rgb.data(), nullptr, &b); p_set_named_property(e, out, "rgb", b);
  };
  return start_video_job(env, std::move(job));
}

// closeReferenceVideo(id) -> {ok, liveReferences}. liveReferences is 0 when the D3D11 device, and
// with it all VRAM of this video, is gone.
static napi_value js_closeReferenceVideo(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1]; int32_t id = 0;
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  ReferenceVideo* v = argc >= 1 ? find_video(env, args[0]) : nullptr;
  if (!v) return make_failure(env, "unknown reference video");
  if (v->busy) return make_failure(env, "the reference video is busy");
  p_get_value_int32(env, args[0], &id);
  gVideos.erase(id);
  const ULONG left = v->close();
  delete v;
  napi_value out; p_create_object(env, &out);
  set_prop_bool(env, out, "ok", true); set_prop_int(env, out, "liveReferences", (int32_t)left);
  return out;
}
