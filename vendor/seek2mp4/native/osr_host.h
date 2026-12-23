// vid2html addition: what the Stage 4 Electron OSR host needs from Win32/D3D11.
//   - spawnInJob & co.: starts a process inside a Job Object (memory/process limits, kill-on-close,
//     native wall-clock deadline). The process is born in the job, so no child can escape it.
//   - createTextureReader & co.: opens Electron's shared textures on the pinned adapter and reads
//     back a small region (marker, probe patch).
//   - getProcessStats: handle, memory and per-process VRAM counts for the leak test.
// Included by seek2mp4_gpu.cpp after its N-API helpers.
#pragma once
#include <pdh.h>
#include <pdhmsg.h>
#include <psapi.h>
#include <map>
#pragma comment(lib, "pdh.lib")

static napi_value make_failure(napi_env env, const std::string& err) {
  napi_value out; p_create_object(env, &out);
  set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", err.c_str());
  return out;
}

static std::string win32_error(const char* what, DWORD code = GetLastError()) {
  return std::string(what) + " failed (Win32 error " + std::to_string(code) + ")";
}

static std::vector<std::string> get_string_array_arg(napi_env env, napi_value v) {
  std::vector<std::string> r; uint32_t n = 0;
  if (p_get_array_length(env, v, &n) != 0) return r;
  for (uint32_t i = 0; i < n; i++) { napi_value el = nullptr; p_get_element(env, v, i, &el); r.push_back(get_utf8_arg(env, el)); }
  return r;
}

// ---- adapters ----

static void fill_adapter(napi_env env, napi_value o, const AdapterInfo& a) {
  set_prop_str(env, o, "luid", luid_to_string(a.luid).c_str());
  set_prop_int(env, o, "vendorId", (int32_t)a.vendorId);
  set_prop_int(env, o, "deviceId", (int32_t)a.deviceId);
  set_prop_int(env, o, "vramMiB", (int32_t)(a.dedicatedVram >> 20));
  set_prop_bool(env, o, "software", a.software);
  set_prop_str(env, o, "name", a.name.c_str());
}

static napi_value js_listAdapters(napi_env env, napi_callback_info) {
  std::vector<AdapterInfo> list;
  enum_adapters(list, nullptr, [](const std::vector<AdapterInfo>&) { return -1; });
  napi_value arr; p_create_array_with_length(env, list.size(), &arr);
  for (size_t i = 0; i < list.size(); i++) {
    napi_value o; p_create_object(env, &o); fill_adapter(env, o, list[i]);
    p_set_element(env, arr, (uint32_t)i, o);
  }
  return arr;
}

static napi_value js_getPinnedAdapter(napi_env env, napi_callback_info) {
  AdapterInfo a; std::string err;
  if (!resolve_pinned_adapter(a, nullptr, err)) return make_failure(env, err);
  napi_value out; p_create_object(env, &out);
  set_prop_bool(env, out, "ok", true); fill_adapter(env, out, a);
  return out;
}

// Test hook: runs the real selection policy on a made-up adapter list.
// selectAdapter([{luid, vendorId, vramMiB, software}], "high,low" | "") -> {ok, index} | {ok:false, error}
static napi_value js_selectAdapter(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value args[2];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) return make_failure(env, "selectAdapter(adapters, luid?)");
  std::vector<AdapterInfo> list; uint32_t n = 0;
  p_get_array_length(env, args[0], &n);
  for (uint32_t i = 0; i < n; i++) {
    napi_value o = nullptr, v = nullptr; AdapterInfo a; int32_t mib = 0;
    p_get_element(env, args[0], i, &o);
    p_get_named_property(env, o, "luid", &v);
    if (!luid_from_string(get_utf8_arg(env, v).c_str(), a.luid)) return make_failure(env, "bad luid in adapter list");
    p_get_named_property(env, o, "vendorId", &v); p_get_value_uint32(env, v, &a.vendorId);
    p_get_named_property(env, o, "vramMiB", &v); p_get_value_int32(env, v, &mib);
    p_get_named_property(env, o, "software", &v); p_get_value_bool(env, v, &a.software);
    a.dedicatedVram = (uint64_t)mib << 20;
    list.push_back(a);
  }
  const std::string want = argc >= 2 ? get_utf8_arg(env, args[1]) : "";
  LUID w = {}; std::string err;
  if (!want.empty() && !luid_from_string(want.c_str(), w)) return make_failure(env, "Adapter LUID must be \"high,low\"");
  const int idx = select_adapter(list, want.empty() ? nullptr : &w, err);
  if (idx < 0) return make_failure(env, err);
  napi_value out; p_create_object(env, &out);
  set_prop_bool(env, out, "ok", true); set_prop_int(env, out, "index", idx);
  return out;
}

// ---- shared texture reader ----

struct TextureReader {
  ID3D11Device* dev = nullptr; ID3D11DeviceContext* ctx = nullptr; ID3D11Device1* dev1 = nullptr;
  ID3D11Texture2D* stg = nullptr; D3D11_TEXTURE2D_DESC stgDesc = {};
  ~TextureReader() {
    if (stg) stg->Release();
    if (dev1) dev1->Release();
    if (ctx) { ctx->ClearState(); ctx->Flush(); ctx->Release(); }
    if (dev) dev->Release();
  }
};
static std::map<int, std::unique_ptr<TextureReader>> gReaders; // JS thread only
static int gNextReaderId = 1;

static TextureReader* find_reader(napi_env env, napi_value v) {
  int32_t id = 0; p_get_value_int32(env, v, &id);
  auto it = gReaders.find(id);
  return it == gReaders.end() ? nullptr : it->second.get();
}

// createTextureReader(luid?) -> {ok, id, adapterLuid}. `luid` replaces the pinned adapter (tests).
static napi_value js_createTextureReader(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  const std::string luid = argc >= 1 ? get_utf8_arg(env, args[0]) : "";
  auto r = std::make_unique<TextureReader>(); std::string err;
  if (FAILED(create_pinned_device(0, &r->dev, &r->ctx, err, luid.c_str()))) return make_failure(env, err);
  if (FAILED(r->dev->QueryInterface(__uuidof(ID3D11Device1), (void**)&r->dev1))) return make_failure(env, "ID3D11Device1 unavailable");
  LUID have = {}; device_luid(r->dev, have);
  const int id = gNextReaderId++;
  gReaders[id] = std::move(r);
  napi_value out; p_create_object(env, &out);
  set_prop_bool(env, out, "ok", true); set_prop_int(env, out, "id", id);
  set_prop_str(env, out, "adapterLuid", luid_to_string(have).c_str());
  return out;
}

// readTextureRegions(id, ntHandle, [x, y, w, h, x, y, w, h, ...])
//   -> {ok, textureWidth, textureHeight, format, regions: [Buffer]}.
// Only small regions (at most 64 KiB each): Map() blocks here, so it must never see a full frame.
// The shared texture is opened once per call, however many regions are read.
static napi_value js_readTextureRegions(napi_env env, napi_callback_info info) {
  size_t argc = 3; napi_value args[3];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  TextureReader* r = argc >= 3 ? find_reader(env, args[0]) : nullptr;
  if (!r) return make_failure(env, "unknown texture reader");
  void* hp = nullptr; size_t hl = 0;
  if (p_get_buffer_info(env, args[1], &hp, &hl) != 0 || hl < sizeof(HANDLE)) return make_failure(env, "ntHandle must be a Buffer");
  HANDLE h = *(HANDLE*)hp;
  uint32_t n = 0; p_get_array_length(env, args[2], &n);
  if (n == 0 || n % 4 != 0) return make_failure(env, "regions must be a flat list of x, y, w, h");
  std::vector<int32_t> rc(n);
  UINT needW = 0, needH = 0;
  for (uint32_t i = 0; i < n; i++) { napi_value v = nullptr; p_get_element(env, args[2], i, &v); p_get_value_int32(env, v, &rc[i]); }
  for (uint32_t i = 0; i < n; i += 4) {
    if (rc[i] < 0 || rc[i + 1] < 0 || rc[i + 2] < 1 || rc[i + 3] < 1 || (int64_t)rc[i + 2] * rc[i + 3] * 4 > 65536)
      return make_failure(env, "region must be 1 pixel to 64 KiB");
    needW = std::max(needW, (UINT)rc[i + 2]); needH = std::max(needH, (UINT)rc[i + 3]);
  }

  ID3D11Texture2D* tex = nullptr;
  HRESULT hr = r->dev1->OpenSharedResource1(h, __uuidof(ID3D11Texture2D), (void**)&tex);
  if (FAILED(hr) || !tex) {
    char b[80]; snprintf(b, sizeof(b), "OpenSharedResource1 failed (0x%08lx)", (unsigned long)hr);
    return make_failure(env, b);
  }
  D3D11_TEXTURE2D_DESC td = {}; tex->GetDesc(&td);
  std::string err;
  if (td.Format != DXGI_FORMAT_B8G8R8A8_UNORM && td.Format != DXGI_FORMAT_R8G8B8A8_UNORM) err = "not an 8-bit RGBA texture";
  for (uint32_t i = 0; i < n && err.empty(); i += 4)
    if ((int64_t)rc[i] + rc[i + 2] > td.Width || (int64_t)rc[i + 1] + rc[i + 3] > td.Height) err = "region outside the texture";
  // One staging texture that only grows, so that alternating region sizes allocate nothing.
  if (err.empty() && (!r->stg || r->stgDesc.Width < needW || r->stgDesc.Height < needH || r->stgDesc.Format != td.Format)) {
    D3D11_TEXTURE2D_DESC sd = {};
    sd.Width = std::max(needW, r->stgDesc.Width); sd.Height = std::max(needH, r->stgDesc.Height);
    sd.MipLevels = 1; sd.ArraySize = 1; sd.Format = td.Format; sd.SampleDesc.Count = 1;
    sd.Usage = D3D11_USAGE_STAGING; sd.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    if (r->stg) { r->stg->Release(); r->stg = nullptr; }
    if (FAILED(r->dev->CreateTexture2D(&sd, nullptr, &r->stg))) err = "staging texture failed";
    r->stgDesc = sd;
  }
  napi_value out = nullptr, list = nullptr;
  p_create_array_with_length(env, n / 4, &list);
  for (uint32_t i = 0; i < n && err.empty(); i += 4) {
    const UINT x = (UINT)rc[i], y = (UINT)rc[i + 1], w = (UINT)rc[i + 2], hgt = (UINT)rc[i + 3];
    const D3D11_BOX box = { x, y, 0, x + w, y + hgt, 1 };
    r->ctx->CopySubresourceRegion(r->stg, 0, 0, 0, 0, tex, 0, &box);
    D3D11_MAPPED_SUBRESOURCE m = {};
    if (FAILED(r->ctx->Map(r->stg, 0, D3D11_MAP_READ, 0, &m))) { err = "Map failed"; break; }
    std::vector<uint8_t> px((size_t)w * hgt * 4);
    for (UINT k = 0; k < hgt; k++) memcpy(&px[(size_t)k * w * 4], (uint8_t*)m.pData + (size_t)k * m.RowPitch, (size_t)w * 4);
    r->ctx->Unmap(r->stg, 0);
    napi_value buf = nullptr;
    p_create_buffer_copy(env, px.size(), px.data(), nullptr, &buf);
    p_set_element(env, list, i / 4, buf);
  }
  tex->Release();
  // Have the driver drop its reference to the frame now, not at some later flush.
  r->ctx->Flush();
  if (!err.empty()) return make_failure(env, err);
  p_create_object(env, &out);
  set_prop_bool(env, out, "ok", true);
  set_prop_int(env, out, "textureWidth", (int32_t)td.Width); set_prop_int(env, out, "textureHeight", (int32_t)td.Height);
  set_prop_str(env, out, "format", td.Format == DXGI_FORMAT_B8G8R8A8_UNORM ? "bgra" : "rgba");
  p_set_named_property(env, out, "regions", list);
  return out;
}

static napi_value js_destroyTextureReader(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1]; int32_t id = 0;
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc >= 1) p_get_value_int32(env, args[0], &id);
  napi_value out; p_get_boolean(env, gReaders.erase(id) > 0, &out); return out;
}

// ---- job object ----

struct JobProcess {
  HANDLE job = nullptr, process = nullptr;
  PTP_TIMER timer = nullptr;
  std::atomic<bool> timedOut{ false };
  DWORD pid = 0;
  static const UINT kKilled = 0xC000013A;  // exit code after killJob
  static const UINT kTimeout = 0xC0000102; // exit code after the deadline (STATUS_TIMEOUT-like)
  static VOID CALLBACK onDeadline(PTP_CALLBACK_INSTANCE, PVOID self, PTP_TIMER) {
    auto* j = (JobProcess*)self;
    j->timedOut = true;
    TerminateJobObject(j->job, kTimeout);
  }
  void setDeadline(DWORD ms) {
    if (!timer) return;
    if (ms == 0) { SetThreadpoolTimer(timer, nullptr, 0, 0); WaitForThreadpoolTimerCallbacks(timer, TRUE); return; }
    ULARGE_INTEGER t; t.QuadPart = (ULONGLONG)(-(LONGLONG)ms * 10000LL);
    FILETIME ft = { t.LowPart, t.HighPart };
    SetThreadpoolTimer(timer, &ft, 0, 0);
  }
  ~JobProcess() {
    if (timer) { setDeadline(0); CloseThreadpoolTimer(timer); }
    if (job) CloseHandle(job); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE ends whatever still runs
    if (process) CloseHandle(process);
  }
};
static std::map<int, std::unique_ptr<JobProcess>> gJobs; // JS thread only
static int gNextJobId = 1;

static JobProcess* find_job(napi_env env, napi_value v) {
  int32_t id = 0; p_get_value_int32(env, v, &id);
  auto it = gJobs.find(id);
  return it == gJobs.end() ? nullptr : it->second.get();
}

// spawnInJob(commandLine, cwd, ["K=V", ...], logPath, jobMemoryMiB, processMemoryMiB, maxProcesses, deadlineMs)
//   -> {ok, id, pid}. stdout and stderr go to logPath, stdin is NUL.
static napi_value js_spawnInJob(napi_env env, napi_callback_info info) {
  size_t argc = 8; napi_value args[8];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 8) return make_failure(env, "spawnInJob needs 8 arguments");
  std::wstring cmd = utf8_to_wide(get_utf8_arg(env, args[0]));
  const std::wstring cwd = utf8_to_wide(get_utf8_arg(env, args[1]));
  std::wstring envBlock;
  for (const auto& kv : get_string_array_arg(env, args[2])) { envBlock += utf8_to_wide(kv); envBlock += L'\0'; }
  envBlock += L'\0';
  const std::wstring logPath = utf8_to_wide(get_utf8_arg(env, args[3]));
  uint32_t jobMiB = 0, procMiB = 0, maxProcs = 0, deadlineMs = 0;
  p_get_value_uint32(env, args[4], &jobMiB); p_get_value_uint32(env, args[5], &procMiB);
  p_get_value_uint32(env, args[6], &maxProcs); p_get_value_uint32(env, args[7], &deadlineMs);
  if (jobMiB == 0 || procMiB == 0 || maxProcs == 0 || deadlineMs == 0) return make_failure(env, "job limits must all be above 0");

  auto j = std::make_unique<JobProcess>();
  j->job = CreateJobObjectW(nullptr, nullptr);
  if (!j->job) return make_failure(env, win32_error("CreateJobObject"));
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION li = {};
  li.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION |
    JOB_OBJECT_LIMIT_JOB_MEMORY | JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
  li.BasicLimitInformation.ActiveProcessLimit = maxProcs;
  li.JobMemoryLimit = (SIZE_T)jobMiB << 20;
  li.ProcessMemoryLimit = (SIZE_T)procMiB << 20;
  if (!SetInformationJobObject(j->job, JobObjectExtendedLimitInformation, &li, sizeof(li))) return make_failure(env, win32_error("SetInformationJobObject"));

  SECURITY_ATTRIBUTES sa = { sizeof(sa), nullptr, TRUE };
  HANDLE hLog = CreateFileW(logPath.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (hLog == INVALID_HANDLE_VALUE) return make_failure(env, win32_error("CreateFile(log)"));
  HANDLE hNul = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, nullptr);
  HANDLE inherit[2] = { hLog, hNul };
  SIZE_T attrBytes = 0;
  InitializeProcThreadAttributeList(nullptr, 2, 0, &attrBytes);
  std::vector<uint8_t> attrMem(attrBytes);
  auto* attrs = (LPPROC_THREAD_ATTRIBUTE_LIST)attrMem.data();
  bool ok = InitializeProcThreadAttributeList(attrs, 2, 0, &attrBytes) != 0;
  const bool attrInit = ok;
  ok = ok && UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &j->job, sizeof(HANDLE), nullptr, nullptr) &&
       UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherit, sizeof(inherit), nullptr, nullptr);
  STARTUPINFOEXW si = {}; PROCESS_INFORMATION pi = {};
  si.StartupInfo.cb = sizeof(si); si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  si.StartupInfo.hStdInput = hNul; si.StartupInfo.hStdOutput = hLog; si.StartupInfo.hStdError = hLog;
  si.lpAttributeList = attrs;
  ok = ok && CreateProcessW(nullptr, &cmd[0], nullptr, nullptr, TRUE,
                            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
                            &envBlock[0], cwd.empty() ? nullptr : cwd.c_str(), &si.StartupInfo, &pi);
  const DWORD code = GetLastError();
  if (attrInit) DeleteProcThreadAttributeList(attrs);
  CloseHandle(hLog); CloseHandle(hNul);
  if (!ok) return make_failure(env, win32_error("CreateProcess in job", code));
  CloseHandle(pi.hThread);
  j->process = pi.hProcess; j->pid = pi.dwProcessId;
  j->timer = CreateThreadpoolTimer(JobProcess::onDeadline, j.get(), nullptr);
  if (!j->timer) return make_failure(env, win32_error("CreateThreadpoolTimer"));
  j->setDeadline(deadlineMs);
  const int id = gNextJobId++;
  napi_value out; p_create_object(env, &out);
  set_prop_bool(env, out, "ok", true); set_prop_int(env, out, "id", id); set_prop_int(env, out, "pid", (int32_t)j->pid);
  gJobs[id] = std::move(j);
  return out;
}

static napi_value js_getJobInfo(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  JobProcess* j = argc >= 1 ? find_job(env, args[0]) : nullptr;
  if (!j) return make_failure(env, "unknown job");
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION li = {}; JOBOBJECT_BASIC_ACCOUNTING_INFORMATION ac = {};
  QueryInformationJobObject(j->job, JobObjectExtendedLimitInformation, &li, sizeof(li), nullptr);
  QueryInformationJobObject(j->job, JobObjectBasicAccountingInformation, &ac, sizeof(ac), nullptr);
  std::vector<uint8_t> mem(sizeof(JOBOBJECT_BASIC_PROCESS_ID_LIST) + 256 * sizeof(ULONG_PTR));
  auto* pl = (JOBOBJECT_BASIC_PROCESS_ID_LIST*)mem.data();
  QueryInformationJobObject(j->job, JobObjectBasicProcessIdList, pl, (DWORD)mem.size(), nullptr);
  DWORD exitCode = STILL_ACTIVE;
  const bool exited = WaitForSingleObject(j->process, 0) == WAIT_OBJECT_0;
  if (exited) GetExitCodeProcess(j->process, &exitCode);
  napi_value out, pids; p_create_object(env, &out);
  set_prop_bool(env, out, "ok", true);
  set_prop_int(env, out, "activeProcesses", (int32_t)ac.ActiveProcesses);
  set_prop_int(env, out, "totalProcesses", (int32_t)ac.TotalProcesses);
  set_prop_double(env, out, "limitFlags", (double)li.BasicLimitInformation.LimitFlags);
  set_prop_double(env, out, "peakJobMemoryMiB", (double)li.PeakJobMemoryUsed / 1048576.0);
  set_prop_bool(env, out, "exited", exited);
  set_prop_double(env, out, "exitCode", exited ? (double)exitCode : -1.0);
  set_prop_bool(env, out, "timedOut", j->timedOut.load());
  p_create_array_with_length(env, pl->NumberOfProcessIdsInList, &pids);
  for (DWORD i = 0; i < pl->NumberOfProcessIdsInList; i++) {
    napi_value v; p_create_uint32(env, (uint32_t)pl->ProcessIdList[i], &v); p_set_element(env, pids, i, v);
  }
  p_set_named_property(env, out, "pids", pids);
  return out;
}

static napi_value js_setJobDeadline(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value args[2]; uint32_t ms = 0;
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  JobProcess* j = argc >= 2 ? find_job(env, args[0]) : nullptr;
  if (j) { p_get_value_uint32(env, args[1], &ms); j->setDeadline(ms); }
  napi_value out; p_get_boolean(env, j != nullptr, &out); return out;
}

static napi_value js_killJob(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  JobProcess* j = argc >= 1 ? find_job(env, args[0]) : nullptr;
  const bool ok = j && TerminateJobObject(j->job, JobProcess::kKilled);
  napi_value out; p_get_boolean(env, ok, &out); return out;
}

static napi_value js_closeJob(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1]; int32_t id = 0;
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc >= 1) p_get_value_int32(env, args[0], &id);
  napi_value out; p_get_boolean(env, gJobs.erase(id) > 0, &out); return out;
}

// ---- process statistics ----

struct ProcVram { double dedicated = 0, shared = 0; std::map<std::string, double> byLuid; };

// Windows' own per-process GPU memory counters ("pid_123_luid_0x00000000_0x0000C5D3_phys_0").
static bool query_gpu_memory(std::map<DWORD, ProcVram>& out) {
  PDH_HQUERY q = nullptr; PDH_HCOUNTER c[2] = {};
  if (PdhOpenQueryW(nullptr, 0, &q) != ERROR_SUCCESS) return false;
  bool ok = PdhAddEnglishCounterW(q, L"\\GPU Process Memory(*)\\Dedicated Usage", 0, &c[0]) == ERROR_SUCCESS &&
            PdhAddEnglishCounterW(q, L"\\GPU Process Memory(*)\\Shared Usage", 0, &c[1]) == ERROR_SUCCESS &&
            PdhCollectQueryData(q) == ERROR_SUCCESS;
  for (int k = 0; ok && k < 2; k++) {
    DWORD bytes = 0, n = 0;
    PDH_STATUS st = PdhGetFormattedCounterArrayW(c[k], PDH_FMT_LARGE, &bytes, &n, nullptr);
    if (st != PDH_MORE_DATA) { ok = false; break; }
    std::vector<uint8_t> mem(bytes);
    auto* it = (PDH_FMT_COUNTERVALUE_ITEM_W*)mem.data();
    if (PdhGetFormattedCounterArrayW(c[k], PDH_FMT_LARGE, &bytes, &n, it) != ERROR_SUCCESS) { ok = false; break; }
    for (DWORD i = 0; i < n; i++) {
      unsigned long pid = 0, hi = 0, lo = 0;
      if (swscanf_s(it[i].szName, L"pid_%lu_luid_0x%lx_0x%lx", &pid, &hi, &lo) != 3) continue;
      ProcVram& v = out[pid]; const double b = (double)it[i].FmtValue.largeValue;
      if (k == 0) { v.dedicated += b; LUID l; l.HighPart = (LONG)hi; l.LowPart = lo; v.byLuid[luid_to_string(l)] += b; }
      else v.shared += b;
    }
  }
  PdhCloseQuery(q);
  return ok;
}

// getProcessStats([pid]) -> [{pid, alive, handles, gdi, user, privateMiB, vramDedicatedMiB, vramSharedMiB, vramLuids}]
static napi_value js_getProcessStats(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1]; uint32_t n = 0;
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc >= 1) p_get_array_length(env, args[0], &n);
  std::map<DWORD, ProcVram> vram;
  if (!query_gpu_memory(vram)) { p_throw_error(env, nullptr, "GPU Process Memory performance counters are unavailable"); return nullptr; }
  napi_value arr; p_create_array_with_length(env, n, &arr);
  for (uint32_t i = 0; i < n; i++) {
    napi_value el = nullptr, o, luids; uint32_t pid = 0;
    p_get_element(env, args[0], i, &el); p_get_value_uint32(env, el, &pid);
    p_create_object(env, &o);
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
    // An ended process can still be opened while any program, such as a virus scanner, has a handle to it.
    const bool ended = h && WaitForSingleObject(h, 0) == WAIT_OBJECT_0;
    DWORD handles = 0; PROCESS_MEMORY_COUNTERS_EX pm = {}; pm.cb = sizeof(pm);
    const bool alive = h && !ended && GetProcessHandleCount(h, &handles) && GetProcessMemoryInfo(h, (PROCESS_MEMORY_COUNTERS*)&pm, sizeof(pm));
    set_prop_double(env, o, "pid", (double)pid); set_prop_bool(env, o, "alive", alive);
    set_prop_int(env, o, "handles", (int32_t)handles);
    set_prop_int(env, o, "gdi", h ? (int32_t)GetGuiResources(h, GR_GDIOBJECTS) : 0);
    set_prop_int(env, o, "user", h ? (int32_t)GetGuiResources(h, GR_USEROBJECTS) : 0);
    set_prop_double(env, o, "privateMiB", (double)pm.PrivateUsage / 1048576.0);
    if (h) CloseHandle(h);
    const ProcVram v = vram.count(pid) ? vram[pid] : ProcVram();
    set_prop_double(env, o, "vramDedicatedMiB", v.dedicated / 1048576.0);
    set_prop_double(env, o, "vramSharedMiB", v.shared / 1048576.0);
    p_create_object(env, &luids);
    for (const auto& kv : v.byLuid) set_prop_double(env, luids, kv.first.c_str(), kv.second / 1048576.0);
    p_set_named_property(env, o, "vramLuids", luids);
    p_set_element(env, arr, i, o);
  }
  return arr;
}
