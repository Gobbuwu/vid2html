// vid2html addition: Stage 4 picture check. It runs in the Electron main process, because Electron's shared
// texture handles are valid only there.
//
//   openFrameDiff(path)                          the video of Stage 1 again, for decoding only
//   loadDiffFrame(id, seconds)                   decodes the frame at this time and keeps it in VRAM as NV12
//   diffFrame(id, seconds, handle, marker, masks, crops)
//                                                shaders/csVerifyFrameDiff.hlsl: that frame against a page
//   closeFrameDiff(id)                           releases everything and reports the references left
//
// Decoder, kept frames and shader share one D3D11 device on the pinned adapter, so no picture leaves the VRAM.
// diffFrame() also looks for the marker of osr-main.cjs itself: when a second device of this process, such as that
// of readTextureRegions(), opens the texture of the same frame, the driver keeps its memory until the process ends
// (measured with driver 621.47: 8 MiB for each 1080p frame).
// Included by seek2mp4_gpu.cpp after reference_video.h.
#pragma once
#include <list>

struct DiffParams { uint32_t W, H, step, tilesX, masks, bt709, fullRange, pad, crop[4], mask[16][4]; };
static const UINT kMaxMasks = 16;
static const UINT kMaxCropPixels = 512 * 512;

struct FrameDiff {
  static const uint64_t kCacheBytes = 384ull << 20; // about 120 frames of 1080p, for the next repair loop

  struct Kept {
    int64_t key = 0; double time = 0;
    ID3D11Texture2D* tex = nullptr; ID3D11ShaderResourceView* y = nullptr; ID3D11ShaderResourceView* uv = nullptr;
    void release() { safe_release(y); safe_release(uv); safe_release(tex); }
  };

  ReferenceVideo video;
  std::list<Kept> kept; // oldest first
  ID3D11Device1* dev1 = nullptr;
  ID3D11ComputeShader* cs = nullptr; ID3D11Buffer* cb = nullptr;
  ID3D11Buffer* tiles = nullptr; ID3D11UnorderedAccessView* tilesUav = nullptr; ID3D11Buffer* tilesStaging = nullptr;
  ID3D11Buffer* crops = nullptr; ID3D11UnorderedAccessView* cropsUav = nullptr; ID3D11Buffer* cropsStaging = nullptr;
  ID3D11Texture2D* markerStaging = nullptr; // 1 pixel
  UINT step = 1, tilesX = 0, tilesY = 0;

  ~FrameDiff() { close(); }

  ULONG close() {
    for (auto& k : kept) k.release();
    kept.clear();
    safe_release(tilesStaging); safe_release(tilesUav); safe_release(tiles);
    safe_release(cropsStaging); safe_release(cropsUav); safe_release(crops);
    safe_release(markerStaging); safe_release(cb); safe_release(cs); safe_release(dev1);
    return video.close();
  }

  bool open(const std::string& path, std::string& err) {
    if (!video.open(path, err, true)) return false;
    ID3D11Device* dev = video.dev;
    for (step = 1;; step++) {
      tilesX = ((UINT)video.W + 16 * step - 1) / (16 * step); tilesY = ((UINT)video.H + 16 * step - 1) / (16 * step);
      if (tilesX * tilesY <= kMaxTiles) break;
    }
    HRESULT hr = dev->QueryInterface(__uuidof(ID3D11Device1), (void**)&dev1);
    if (SUCCEEDED(hr)) hr = outputBuffer(tilesX * tilesY * kTileBytes, kTileBytes, &tiles, &tilesUav, &tilesStaging);
    D3D11_BUFFER_DESC cd = {}; cd.ByteWidth = sizeof(DiffParams); cd.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
    if (SUCCEEDED(hr)) hr = dev->CreateBuffer(&cd, nullptr, &cb);
    if (FAILED(hr)) { err = hr_error("Creating the comparison buffers", hr); return false; }
    return create_cs_dxbc(dev, csVerifyFrameDiffDxbc, sizeof(csVerifyFrameDiffDxbc), &cs, err);
  }

  HRESULT outputBuffer(UINT bytes, UINT stride, ID3D11Buffer** buf, ID3D11UnorderedAccessView** uav, ID3D11Buffer** staging) {
    D3D11_BUFFER_DESC bd = {};
    bd.ByteWidth = bytes; bd.StructureByteStride = stride;
    bd.BindFlags = D3D11_BIND_UNORDERED_ACCESS; bd.MiscFlags = D3D11_RESOURCE_MISC_BUFFER_STRUCTURED;
    HRESULT hr = video.dev->CreateBuffer(&bd, nullptr, buf);
    if (SUCCEEDED(hr)) hr = video.dev->CreateUnorderedAccessView(*buf, nullptr, uav);
    bd.BindFlags = 0; bd.Usage = D3D11_USAGE_STAGING; bd.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    if (SUCCEEDED(hr)) hr = video.dev->CreateBuffer(&bd, nullptr, staging);
    return hr;
  }

  static int64_t keyOf(double seconds) { return (int64_t)llround(seconds * 1e4); }
  Kept* find(double seconds) {
    for (auto& k : kept) if (k.key == keyOf(seconds)) return &k;
    return nullptr;
  }

  // Worker thread.
  bool load(double seconds, double& at, std::string& err) {
    if (const Kept* k = find(seconds)) { at = k->time; return true; }
    VideoFrame f;
    if (!video.frameAt(seconds, f, at, err)) return false;
    Kept k; k.key = keyOf(seconds); k.time = at;
    const uint64_t frameBytes = (uint64_t)video.W * video.H * 3 / 2;
    if (!kept.empty() && (kept.size() + 1) * frameBytes > kCacheBytes) { k.tex = kept.front().tex; k.y = kept.front().y; k.uv = kept.front().uv; kept.pop_front(); }
    HRESULT hr = S_OK;
    if (!k.tex) {
      D3D11_TEXTURE2D_DESC td = {};
      td.Width = (UINT)video.W; td.Height = (UINT)video.H; td.MipLevels = 1; td.ArraySize = 1; td.SampleDesc.Count = 1;
      td.Format = DXGI_FORMAT_NV12; td.BindFlags = D3D11_BIND_SHADER_RESOURCE;
      D3D11_SHADER_RESOURCE_VIEW_DESC y = {}; y.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D; y.Texture2D.MipLevels = 1;
      D3D11_SHADER_RESOURCE_VIEW_DESC uv = y;
      y.Format = DXGI_FORMAT_R8_UNORM; uv.Format = DXGI_FORMAT_R8G8_UNORM;
      hr = video.dev->CreateTexture2D(&td, nullptr, &k.tex);
      if (SUCCEEDED(hr)) hr = video.dev->CreateShaderResourceView(k.tex, &y, &k.y);
      if (SUCCEEDED(hr)) hr = video.dev->CreateShaderResourceView(k.tex, &uv, &k.uv);
    }
    if (SUCCEEDED(hr)) video.copyFrame(k.tex, f);
    video.release(f);
    if (FAILED(hr)) { k.release(); err = hr_error("Keeping a frame of the video", hr); return false; }
    kept.push_back(k);
    return true;
  }

  bool readBuffer(ID3D11Buffer* from, ID3D11Buffer* staging, size_t bytes, std::vector<uint8_t>& out, std::string& err) {
    video.ctx->CopyResource(staging, from);
    // Waits for the GPU, on purpose: the caller gives the page's texture back to Electron right after this.
    D3D11_MAPPED_SUBRESOURCE m = {};
    const HRESULT hr = video.ctx->Map(staging, 0, D3D11_MAP_READ, 0, &m);
    if (FAILED(hr)) { err = hr_error("Reading the comparison", hr); return false; }
    out.assign((uint8_t*)m.pData, (uint8_t*)m.pData + bytes);
    video.ctx->Unmap(staging, 0);
    return true;
  }

  // Whether the pixel in column 0 of `row` has the color `value` (red in the lowest byte).
  bool hasMarker(ID3D11Texture2D* tex, const D3D11_TEXTURE2D_DESC& td, UINT row, uint32_t value, std::string& err) {
    D3D11_TEXTURE2D_DESC have = {};
    if (markerStaging) markerStaging->GetDesc(&have);
    if (have.Format != td.Format) {
      safe_release(markerStaging);
      D3D11_TEXTURE2D_DESC sd = {};
      sd.Width = 1; sd.Height = 1; sd.MipLevels = 1; sd.ArraySize = 1; sd.Format = td.Format; sd.SampleDesc.Count = 1;
      sd.Usage = D3D11_USAGE_STAGING; sd.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
      const HRESULT hr = video.dev->CreateTexture2D(&sd, nullptr, &markerStaging);
      if (FAILED(hr)) { err = hr_error("Creating the marker texture", hr); return false; }
    }
    const D3D11_BOX box = { 0, row, 0, 1, row + 1, 1 };
    video.ctx->CopySubresourceRegion(markerStaging, 0, 0, 0, 0, tex, 0, &box);
    D3D11_MAPPED_SUBRESOURCE m = {};
    const HRESULT hr = video.ctx->Map(markerStaging, 0, D3D11_MAP_READ, 0, &m);
    if (FAILED(hr)) { err = hr_error("Reading the marker", hr); return false; }
    const uint8_t* p = (uint8_t*)m.pData;
    const bool bgra = td.Format == DXGI_FORMAT_B8G8R8A8_UNORM;
    const uint32_t got = (uint32_t)p[bgra ? 2 : 0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[bgra ? 0 : 2] << 16);
    video.ctx->Unmap(markerStaging, 0);
    return got == value;
  }

  // JS thread. `rects`: x, y, w, h each. Without the marker, `outTiles` stays empty.
  bool run(double seconds, HANDLE page, UINT markerRow, uint32_t marker, const std::vector<int32_t>& masks, const std::vector<int32_t>& rects,
           std::vector<uint8_t>& outTiles, std::vector<std::vector<uint8_t>>& outCrops, std::string& err) {
    const Kept* k = find(seconds);
    if (!k) { err = "loadDiffFrame was not called for this time"; return false; }
    DiffParams p = { (uint32_t)video.W, (uint32_t)video.H, step, tilesX, (uint32_t)(masks.size() / 4), video.bt709 ? 1u : 0u, video.fullRange ? 1u : 0u, 0 };
    if (p.masks > kMaxMasks) { err = "too many masks"; return false; }
    for (size_t i = 0; i < p.masks; i++) {
      const int32_t* m = &masks[i * 4];
      if (m[2] < 1 || m[3] < 1 || (int64_t)m[0] + m[2] <= 0 || (int64_t)m[1] + m[3] <= 0) { err = "a mask is empty"; return false; }
      p.mask[i][0] = (uint32_t)std::max(0, m[0]); p.mask[i][1] = (uint32_t)std::max(0, m[1]);
      p.mask[i][2] = (uint32_t)(m[0] + m[2]); p.mask[i][3] = (uint32_t)(m[1] + m[3]);
    }
    for (size_t i = 0; i < rects.size(); i += 4) {
      const int32_t* r = &rects[i];
      if (r[0] < 0 || r[1] < 0 || r[2] < 1 || r[3] < 1 || (int64_t)r[0] + r[2] > video.W || (int64_t)r[1] + r[3] > video.H ||
          (int64_t)r[2] * r[3] > kMaxCropPixels) { err = "a crop is outside the picture or too large"; return false; }
    }

    ID3D11Texture2D* tex = nullptr; ID3D11ShaderResourceView* srv = nullptr;
    HRESULT hr = dev1->OpenSharedResource1(page, __uuidof(ID3D11Texture2D), (void**)&tex);
    if (FAILED(hr) || !tex) { err = hr_error("OpenSharedResource1", hr); return false; }
    D3D11_TEXTURE2D_DESC td = {}; tex->GetDesc(&td);
    if (td.Format != DXGI_FORMAT_B8G8R8A8_UNORM && td.Format != DXGI_FORMAT_R8G8B8A8_UNORM) err = "not an 8-bit RGBA texture";
    else if (td.Width < (UINT)video.W || td.Height < (UINT)video.H || td.Height <= markerRow) err = "the page is smaller than the video";
    const bool shown = err.empty() && hasMarker(tex, td, markerRow, marker, err);
    if (shown && FAILED(hr = video.dev->CreateShaderResourceView(tex, nullptr, &srv))) err = hr_error("Reading the page's texture", hr);
    bool ok = err.empty();
    ID3D11DeviceContext* ctx = video.ctx;
    ID3D11ShaderResourceView* srvs[3] = { k->y, k->uv, srv };
    auto dispatch = [&](UINT x, UINT y) {
      ID3D11UnorderedAccessView* uavs[2] = { tilesUav, cropsUav };
      ID3D11ShaderResourceView* noSrvs[3] = {}; ID3D11UnorderedAccessView* noUavs[2] = {};
      ctx->UpdateSubresource(cb, 0, nullptr, &p, 0, 0);
      ctx->CSSetShader(cs, nullptr, 0);
      ctx->CSSetConstantBuffers(0, 1, &cb);
      ctx->CSSetShaderResources(0, 3, srvs);
      ctx->CSSetUnorderedAccessViews(0, 2, uavs, nullptr);
      ctx->Dispatch(x, y, 1);
      ctx->CSSetShaderResources(0, 3, noSrvs);
      ctx->CSSetUnorderedAccessViews(0, 2, noUavs, nullptr);
    };
    if (ok && shown) {
      dispatch(tilesX, tilesY);
      ok = readBuffer(tiles, tilesStaging, (size_t)tilesX * tilesY * kTileBytes, outTiles, err);
    }
    if (ok && shown && !rects.empty() && !crops) {
      hr = outputBuffer(kMaxCropPixels * 2 * 4, 4, &crops, &cropsUav, &cropsStaging);
      if (FAILED(hr)) { ok = false; err = hr_error("Creating the buffer for crops", hr); }
    }
    for (size_t i = 0; ok && shown && i < rects.size(); i += 4) {
      for (int j = 0; j < 4; j++) p.crop[j] = (uint32_t)rects[i + j];
      const UINT pixels = p.crop[2] * p.crop[3];
      dispatch((pixels + 63) / 64, 1);
      outCrops.emplace_back();
      ok = readBuffer(crops, cropsStaging, (size_t)pixels * 2 * 4, outCrops.back(), err);
    }
    safe_release(srv);
    tex->Release();
    ctx->Flush(); // the driver drops its reference to the frame now, not at some later flush
    return ok;
  }
};

// JS thread only. Raw pointers for the same reason as gVideos.
static std::map<int, FrameDiff*> gDiffs;
static int gNextDiffId = 1;

static FrameDiff* find_diff(napi_env env, napi_value v) {
  int32_t id = 0; p_get_value_int32(env, v, &id);
  auto it = gDiffs.find(id);
  return it == gDiffs.end() ? nullptr : it->second;
}

static std::vector<int32_t> get_int_array_arg(napi_env env, napi_value v) {
  std::vector<int32_t> r; uint32_t n = 0;
  if (p_get_array_length(env, v, &n) != 0) return r;
  r.resize(n);
  for (uint32_t i = 0; i < n; i++) { napi_value el = nullptr; p_get_element(env, v, i, &el); p_get_value_int32(env, el, &r[i]); }
  return r;
}

// openFrameDiff(path) -> {ok, id, width, height, tileSize, tilesX, tilesY, bt709, adapterLuid} | {ok: false, error}
static napi_value js_openFrameDiff(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) return make_failure(env, "openFrameDiff(path)");
  auto d = std::make_unique<FrameDiff>(); std::string err;
  if (!d->open(get_utf8_arg(env, args[0]), err)) return make_failure(env, err);
  const int id = gNextDiffId++;
  napi_value out; p_create_object(env, &out);
  set_prop_bool(env, out, "ok", true); set_prop_int(env, out, "id", id);
  set_prop_int(env, out, "width", d->video.W); set_prop_int(env, out, "height", d->video.H);
  set_prop_int(env, out, "tileSize", (int32_t)(16 * d->step));
  set_prop_int(env, out, "tilesX", (int32_t)d->tilesX); set_prop_int(env, out, "tilesY", (int32_t)d->tilesY);
  set_prop_bool(env, out, "bt709", d->video.bt709); // else BT.601
  set_prop_str(env, out, "adapterLuid", luid_to_string(d->video.luid).c_str());
  gDiffs[id] = d.release();
  return out;
}

// loadDiffFrame(id, seconds) -> Promise<{ok, time}>
static napi_value js_loadDiffFrame(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value args[2]; double seconds = 0;
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  FrameDiff* d = argc >= 2 ? find_diff(env, args[0]) : nullptr;
  if (!d) return resolved_failure(env, "unknown comparison");
  if (d->video.busy) return resolved_failure(env, "the comparison is busy");
  if (p_get_value_double(env, args[1], &seconds) != 0 || !(seconds >= 0 && seconds < 1e6)) return resolved_failure(env, "bad time");
  auto at = std::make_shared<double>(0.0);
  auto job = std::make_unique<VideoJob>();
  job->video = &d->video;
  job->run = [d, seconds, at](std::string& err) { return d->load(seconds, *at, err); };
  job->fill = [at](napi_env e, napi_value out) { set_prop_double(e, out, "time", *at); };
  return start_video_job(env, std::move(job));
}

// diffFrame(id, seconds, ntHandle, [row, color] marker, [x, y, w, h, ...] masks, [x, y, w, h, ...] crops)
//   -> {ok, shown: false}, if the first pixel of the row has not this color (red in the lowest byte): an older frame
//   -> {ok, shown: true, tiles: Buffer, crops: [Buffer]}. Each crop is RGBA, w * h pixels of the video, then as
//      many of the page.
static napi_value js_diffFrame(napi_env env, napi_callback_info info) {
  size_t argc = 6; napi_value args[6]; double seconds = 0;
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  FrameDiff* d = argc >= 6 ? find_diff(env, args[0]) : nullptr;
  if (!d) return make_failure(env, "unknown comparison");
  if (d->video.busy) return make_failure(env, "the comparison is busy");
  p_get_value_double(env, args[1], &seconds);
  void* hp = nullptr; size_t hl = 0;
  if (p_get_buffer_info(env, args[2], &hp, &hl) != 0 || hl < sizeof(HANDLE)) return make_failure(env, "ntHandle must be a Buffer");
  const std::vector<int32_t> marker = get_int_array_arg(env, args[3]), masks = get_int_array_arg(env, args[4]), rects = get_int_array_arg(env, args[5]);
  if (marker.size() != 2 || marker[0] < 0) return make_failure(env, "the marker must be a row and a color");
  if (masks.size() % 4 != 0 || rects.size() % 4 != 0) return make_failure(env, "rectangles must be a flat list of x, y, w, h");
  std::vector<uint8_t> tiles; std::vector<std::vector<uint8_t>> crops; std::string err;
  if (!d->run(seconds, *(HANDLE*)hp, (UINT)marker[0], (uint32_t)marker[1], masks, rects, tiles, crops, err)) return make_failure(env, err);
  napi_value out, b = nullptr, list; p_create_object(env, &out);
  set_prop_bool(env, out, "ok", true);
  set_prop_bool(env, out, "shown", !tiles.empty());
  if (tiles.empty()) return out;
  p_create_buffer_copy(env, tiles.size(), tiles.data(), nullptr, &b); p_set_named_property(env, out, "tiles", b);
  p_create_array_with_length(env, crops.size(), &list);
  for (size_t i = 0; i < crops.size(); i++) {
    p_create_buffer_copy(env, crops[i].size(), crops[i].data(), nullptr, &b); p_set_element(env, list, (uint32_t)i, b);
  }
  p_set_named_property(env, out, "crops", list);
  return out;
}

// closeFrameDiff(id) -> {ok, liveReferences}, as closeReferenceVideo().
static napi_value js_closeFrameDiff(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1]; int32_t id = 0;
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  FrameDiff* d = argc >= 1 ? find_diff(env, args[0]) : nullptr;
  if (!d) return make_failure(env, "unknown comparison");
  if (d->video.busy) return make_failure(env, "the comparison is busy");
  p_get_value_int32(env, args[0], &id);
  gDiffs.erase(id);
  const ULONG left = d->close();
  delete d;
  napi_value out; p_create_object(env, &out);
  set_prop_bool(env, out, "ok", true); set_prop_int(env, out, "liveReferences", (int32_t)left);
  return out;
}
