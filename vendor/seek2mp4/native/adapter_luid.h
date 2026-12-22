// vid2html addition: explicit DXGI adapter pinning.
//
// Every D3D11 device of this addon is created through create_pinned_device(), never with a null
// adapter: Windows picks the "default" adapter per .exe, and on a hybrid laptop that can be the
// AMD/Intel iGPU. The pinned adapter is
//   1. the adapter named by VID2HTML_ADAPTER_LUID="high,low" (same format as Chromium's
//      --use-adapter-luid), or
//   2. the hardware NVIDIA adapter (vendor 0x10DE) with the most dedicated memory.
// There is no fallback: with no match, device creation fails instead of using another GPU.
#pragma once

struct AdapterInfo {
  LUID luid = {};
  UINT vendorId = 0;
  UINT deviceId = 0;
  uint64_t dedicatedVram = 0;
  bool software = false;
  std::string name;
};

static const UINT kVendorNvidia = 0x10DE;

static bool luid_equal(const LUID& a, const LUID& b) { return a.HighPart == b.HighPart && a.LowPart == b.LowPart; }

static std::string luid_to_string(const LUID& l) {
  char b[40] = {};
  snprintf(b, sizeof(b), "%ld,%lu", (long)l.HighPart, (unsigned long)l.LowPart);
  return b;
}

static bool luid_from_string(const char* s, LUID& out) {
  long hi = 0; unsigned long lo = 0; char tail = 0;
  if (!s || sscanf_s(s, "%ld,%lu%c", &hi, &lo, &tail, 1) != 2) return false;
  out.HighPart = (LONG)hi; out.LowPart = (DWORD)lo;
  return true;
}

// The whole policy, free of DXGI so that tests can feed it any adapter list. -1 = no match.
static int select_adapter(const std::vector<AdapterInfo>& list, const LUID* wanted, std::string& err) {
  if (wanted) {
    for (size_t i = 0; i < list.size(); i++) if (luid_equal(list[i].luid, *wanted)) return (int)i;
    err = "No DXGI adapter has LUID " + luid_to_string(*wanted);
    return -1;
  }
  int best = -1;
  for (size_t i = 0; i < list.size(); i++) {
    if (list[i].software || list[i].vendorId != kVendorNvidia) continue;
    if (best < 0 || list[i].dedicatedVram > list[(size_t)best].dedicatedVram) best = (int)i;
  }
  if (best < 0) err = "No hardware NVIDIA adapter (vendor 0x10DE) found through DXGI";
  return best;
}

// Lists the DXGI adapters in enumeration order. With `wantedOut`, also hands out (AddRef'd) the
// adapter whose index `pick` returns.
template <class Pick>
static bool enum_adapters(std::vector<AdapterInfo>& list, IDXGIAdapter1** wantedOut, Pick pick) {
  IDXGIFactory1* fac = nullptr;
  if (FAILED(CreateDXGIFactory1(__uuidof(IDXGIFactory1), (void**)&fac)) || !fac) return false;
  std::vector<IDXGIAdapter1*> ptrs;
  IDXGIAdapter1* ad = nullptr;
  for (UINT i = 0; SUCCEEDED(fac->EnumAdapters1(i, &ad)) && ad; i++, ad = nullptr) {
    DXGI_ADAPTER_DESC1 d = {};
    if (FAILED(ad->GetDesc1(&d))) { ad->Release(); continue; }
    char nm[256] = {};
    WideCharToMultiByte(CP_UTF8, 0, d.Description, -1, nm, sizeof(nm), nullptr, nullptr);
    AdapterInfo a;
    a.luid = d.AdapterLuid; a.vendorId = d.VendorId; a.deviceId = d.DeviceId;
    a.dedicatedVram = d.DedicatedVideoMemory; a.name = nm;
    a.software = (d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) != 0;
    list.push_back(a);
    ptrs.push_back(ad);
  }
  const int idx = pick(list);
  if (wantedOut && idx >= 0) { *wantedOut = ptrs[(size_t)idx]; (*wantedOut)->AddRef(); }
  for (auto* p : ptrs) p->Release();
  fac->Release();
  return true;
}

// Resolves the pinned adapter; `explicitLuid` ("high,low") wins over VID2HTML_ADAPTER_LUID.
static bool resolve_pinned_adapter(AdapterInfo& info, IDXGIAdapter1** out, std::string& err, const char* explicitLuid = nullptr) {
  char env[64] = {};
  const char* want = explicitLuid;
  if (!want || !*want) {
    const DWORD n = GetEnvironmentVariableA("VID2HTML_ADAPTER_LUID", env, sizeof(env));
    want = n == 0 ? nullptr : env;
    if (n >= sizeof(env)) { err = "VID2HTML_ADAPTER_LUID is too long"; return false; }
  }
  LUID w = {};
  if (want && !luid_from_string(want, w)) { err = std::string("Adapter LUID must be \"high,low\", got \"") + want + "\""; return false; }
  std::vector<AdapterInfo> list;
  int idx = -1;
  if (!enum_adapters(list, out, [&](const std::vector<AdapterInfo>& l) { return idx = select_adapter(l, want ? &w : nullptr, err); })) {
    err = "CreateDXGIFactory1 failed"; return false;
  }
  if (idx < 0) return false;
  info = list[(size_t)idx];
  return true;
}

static bool device_luid(ID3D11Device* dev, LUID& luid) {
  bool ok = false;
  IDXGIDevice* dx = nullptr; IDXGIAdapter* ad = nullptr; DXGI_ADAPTER_DESC d = {};
  if (dev && SUCCEEDED(dev->QueryInterface(__uuidof(IDXGIDevice), (void**)&dx)) && dx) {
    if (SUCCEEDED(dx->GetAdapter(&ad)) && ad) {
      if (SUCCEEDED(ad->GetDesc(&d))) { luid = d.AdapterLuid; ok = true; }
      ad->Release();
    }
    dx->Release();
  }
  return ok;
}

static bool device_is_pinned(ID3D11Device* dev, std::string& err) {
  AdapterInfo want; LUID have = {};
  if (!resolve_pinned_adapter(want, nullptr, err)) return false;
  if (!device_luid(dev, have)) { err = "D3D11 device has no DXGI adapter"; return false; }
  if (!luid_equal(have, want.luid)) {
    err = "D3D11 device is on adapter " + luid_to_string(have) + ", expected " + want.name + " (" + luid_to_string(want.luid) + ")";
    return false;
  }
  return true;
}

// D3D11CreateDevice on the pinned adapter, checked against its LUID afterwards.
static HRESULT create_pinned_device(UINT flags, ID3D11Device** dev, ID3D11DeviceContext** ctx, std::string& err, const char* explicitLuid = nullptr) {
  *dev = nullptr; *ctx = nullptr;
  AdapterInfo info; IDXGIAdapter1* ad = nullptr;
  if (!resolve_pinned_adapter(info, &ad, err, explicitLuid)) return DXGI_ERROR_NOT_FOUND;
  const D3D_FEATURE_LEVEL want[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
  D3D_FEATURE_LEVEL got = D3D_FEATURE_LEVEL_11_0;
  HRESULT hr = D3D11CreateDevice(ad, D3D_DRIVER_TYPE_UNKNOWN, nullptr, flags, want, 2, D3D11_SDK_VERSION, dev, &got, ctx);
  ad->Release();
  LUID have = {};
  if (SUCCEEDED(hr) && (!device_luid(*dev, have) || !luid_equal(have, info.luid))) hr = DXGI_ERROR_INVALID_CALL;
  if (FAILED(hr)) {
    if (*ctx) { (*ctx)->Release(); *ctx = nullptr; }
    if (*dev) { (*dev)->Release(); *dev = nullptr; }
    char b[32] = {}; snprintf(b, sizeof(b), " (0x%08lx)", (unsigned long)hr);
    err = "D3D11CreateDevice failed on " + info.name + " " + luid_to_string(info.luid) + b;
  }
  return hr;
}

// The device a Media Foundation DXGI manager hands to its decoder/encoder transforms is pinned.
static bool mf_manager_is_pinned(IMFDXGIDeviceManager* mgr, std::string& err) {
  HANDLE h = nullptr; ID3D11Device* d = nullptr;
  if (!mgr || FAILED(mgr->OpenDeviceHandle(&h)) || !h) { err = "IMFDXGIDeviceManager::OpenDeviceHandle failed"; return false; }
  bool ok = false;
  if (SUCCEEDED(mgr->LockDevice(h, __uuidof(ID3D11Device), (void**)&d, TRUE)) && d) {
    ok = device_is_pinned(d, err);
    d->Release();
    mgr->UnlockDevice(h, FALSE);
  } else err = "IMFDXGIDeviceManager::LockDevice failed";
  mgr->CloseDeviceHandle(h);
  return ok;
}
