// vid2html addition: lets Media Foundation read YouTube's MP4 files.
//
// They are fragmented (moov/mvex, then moof boxes) and have an edit list that hides the B-frame delay,
// but no index at the end (mfra).
// Media Foundation then opens the file but returns no frame at all. FragmentedMp4 is a byte stream over such a
// file that shows its "edts" boxes as "free" boxes, which every reader skips. The file itself is not changed,
// and reference_video.h starts its clock at the first frame, which is what the edit list is for.
#pragma once

static bool mp4_read(HANDLE f, uint64_t at, void* out, DWORD n) {
  OVERLAPPED o = {}; o.Offset = (DWORD)at; o.OffsetHigh = (DWORD)(at >> 32);
  DWORD got = 0;
  return ReadFile(f, out, n, &got, &o) && got == n;
}

static uint32_t mp4_be32(const uint8_t* p) { return ((uint32_t)p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]; }

// Calls box(type, payload start, end, offset of the type field) for each box in d[from, to).
template <class Box>
static void mp4_boxes(const std::vector<uint8_t>& d, size_t from, size_t to, Box box) {
  while (from + 8 <= to) {
    const size_t size = mp4_be32(&d[from]);
    if (size < 8 || size > to - from) return; // 64-bit sizes do not occur inside moov
    box(mp4_be32(&d[from + 4]), from + 8, from + size, from + 4);
    from += size;
  }
}

// File offsets of the type fields of all edit lists, only if the file is a fragmented MP4.
static std::vector<uint64_t> fragmented_edit_lists(const std::wstring& path) {
  std::vector<uint64_t> found;
  const HANDLE f = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, 0, nullptr);
  if (f == INVALID_HANDLE_VALUE) return found;
  LARGE_INTEGER end = {}; GetFileSizeEx(f, &end);
  uint8_t h[16];
  for (uint64_t at = 0; at + 16 <= (uint64_t)end.QuadPart && mp4_read(f, at, h, 16);) {
    uint64_t size = mp4_be32(h);
    if (size == 1) size = ((uint64_t)mp4_be32(h + 8) << 32) | mp4_be32(h + 12);
    if (size < 8 || size > (uint64_t)end.QuadPart - at) break;
    if (mp4_be32(h + 4) == 'moov') {
      std::vector<uint8_t> d;
      if (size <= (64u << 20)) d.resize((size_t)size);
      if (d.empty() || !mp4_read(f, at, d.data(), (DWORD)size)) break;
      bool fragmented = false;
      mp4_boxes(d, 8, d.size(), [&](uint32_t type, size_t from, size_t to, size_t) {
        if (type == 'mvex') fragmented = true;
        if (type == 'trak') mp4_boxes(d, from, to, [&](uint32_t t, size_t, size_t, size_t name) { if (t == 'edts') found.push_back(at + name); });
      });
      if (!fragmented) found.clear();
      break;
    }
    at += size;
  }
  CloseHandle(f);
  return found;
}

class FragmentedMp4 : public IMFByteStream {
  std::atomic<ULONG> refs{1};
  IMFByteStream* file; // owned
  const std::vector<uint64_t> names;
  std::mutex m; std::map<IMFAsyncResult*, ULONG> done;

 public:
  FragmentedMp4(IMFByteStream* f, std::vector<uint64_t> editLists) : file(f), names(std::move(editLists)) {}
  virtual ~FragmentedMp4() { file->Release(); }

  STDMETHODIMP QueryInterface(REFIID id, void** out) override {
    if (!out) return E_POINTER;
    if (id == __uuidof(IUnknown) || id == __uuidof(IMFByteStream)) { *out = static_cast<IMFByteStream*>(this); AddRef(); return S_OK; }
    if (id == __uuidof(IMFAttributes)) return file->QueryInterface(id, out); // the file name, which selects the MP4 reader
    *out = nullptr;
    return E_NOINTERFACE;
  }
  STDMETHODIMP_(ULONG) AddRef() override { return ++refs; }
  STDMETHODIMP_(ULONG) Release() override { const ULONG n = --refs; if (!n) delete this; return n; }

  STDMETHODIMP Read(BYTE* p, ULONG n, ULONG* got) override {
    std::lock_guard<std::mutex> lk(m);
    return read(p, n, got);
  }
  STDMETHODIMP BeginRead(BYTE* p, ULONG n, IMFAsyncCallback* cb, IUnknown* state) override {
    IMFAsyncResult* r = nullptr;
    HRESULT hr = MFCreateAsyncResult(nullptr, cb, state, &r);
    if (FAILED(hr)) return hr;
    {
      std::lock_guard<std::mutex> lk(m);
      ULONG got = 0;
      r->SetStatus(read(p, n, &got)); // a local file: reading at once is simpler than a second callback
      done[r] = got;
    }
    hr = MFInvokeCallback(r);
    if (FAILED(hr)) { std::lock_guard<std::mutex> lk(m); done.erase(r); }
    r->Release();
    return hr;
  }
  STDMETHODIMP EndRead(IMFAsyncResult* r, ULONG* got) override {
    std::lock_guard<std::mutex> lk(m);
    auto it = done.find(r);
    if (it == done.end() || !got) return E_INVALIDARG;
    *got = it->second; done.erase(it);
    return r->GetStatus();
  }

  STDMETHODIMP GetCapabilities(DWORD* c) override { return file->GetCapabilities(c); }
  STDMETHODIMP GetLength(QWORD* n) override { return file->GetLength(n); }
  STDMETHODIMP GetCurrentPosition(QWORD* p) override { return file->GetCurrentPosition(p); }
  STDMETHODIMP SetCurrentPosition(QWORD p) override { return file->SetCurrentPosition(p); }
  STDMETHODIMP IsEndOfStream(BOOL* e) override { return file->IsEndOfStream(e); }
  STDMETHODIMP Seek(MFBYTESTREAM_SEEK_ORIGIN o, LONGLONG by, DWORD f, QWORD* p) override { return file->Seek(o, by, f, p); }
  STDMETHODIMP Flush() override { return file->Flush(); }
  STDMETHODIMP Close() override { return file->Close(); }
  STDMETHODIMP SetLength(QWORD) override { return E_ACCESSDENIED; }
  STDMETHODIMP Write(const BYTE*, ULONG, ULONG*) override { return E_ACCESSDENIED; }
  STDMETHODIMP BeginWrite(const BYTE*, ULONG, IMFAsyncCallback*, IUnknown*) override { return E_ACCESSDENIED; }
  STDMETHODIMP EndWrite(IMFAsyncResult*, ULONG*) override { return E_ACCESSDENIED; }

 private:
  HRESULT read(BYTE* p, ULONG n, ULONG* got) {
    QWORD at = 0; ULONG k = 0;
    HRESULT hr = file->GetCurrentPosition(&at);
    if (SUCCEEDED(hr)) hr = file->Read(p, n, &k);
    if (FAILED(hr)) return hr;
    for (const uint64_t name : names)
      for (int i = 0; i < 4; i++) if (name + i >= at && name + i < at + k) p[name + i - at] = (BYTE)"free"[i];
    if (got) *got = k;
    return S_OK;
  }
};

static HRESULT create_source_reader(const std::string& path, IMFAttributes* attrs, IMFSourceReader** out) {
  const std::wstring file = utf8_to_wide(path);
  std::vector<uint64_t> editLists = fragmented_edit_lists(file);
  if (editLists.empty()) return MFCreateSourceReaderFromURL(file.c_str(), attrs, out);
  IMFByteStream* raw = nullptr;
  HRESULT hr = MFCreateFile(MF_ACCESSMODE_READ, MF_OPENMODE_FAIL_IF_NOT_EXIST, MF_FILEFLAGS_NONE, file.c_str(), &raw);
  if (FAILED(hr)) return hr;
  IMFByteStream* s = new FragmentedMp4(raw, std::move(editLists));
  hr = MFCreateSourceReaderFromByteStream(s, attrs, out);
  s->Release();
  return hr;
}
