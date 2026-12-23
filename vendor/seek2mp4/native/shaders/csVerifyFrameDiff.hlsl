// vid2html addition: Stage 4 picture check (CS 5.0). Compares a frame of the video (NV12, from the decoder)
// with the rendered page (Electron's shared BGRA8 texture). Both stay in VRAM; a comparison is read back as at
// most 1024 tiles = 16 KiB.
//
//   fxc /T cs_5_0 csVerifyFrameDiff.hlsl     (scripts/build-native-gyp.mjs does this)
//
// uCrop.z == 0: Dispatch(tilesX, tilesY, 1). A tile is 16 * uStep pixels wide and high, as in csAnalyzeMotion,
// and has (2 * uStep)^2 windows of 8x8 pixels. SSIM is computed for each window on full-range luma (0..255) with
// C1 = (0.01 * 255)^2 and C2 = (0.03 * 255)^2. Windows that touch a mask (a presenter in the corner), and the
// up to 7 pixels at the right and lower edge that fill no window, do not count.
//
// Output, one uint4 per tile (decoded by src/verify/frame-diff.ts):
//   x  sum of (1 + SSIM) over the windows, in 1/2^20
//   y  sum of the squared luma errors, for PSNR
//   z  [0..15] number of windows, [16..23] mean luma of the video, [24..31] of the page
//   w  mean Cb and Cr of the video, then of the page, 8 bits each; 128 is no color
//
// uCrop.z > 0: Dispatch(ceil(w * h / 64), 1, 1). Writes the rectangle uCrop (x, y, w, h) as RGB, one uint per pixel
// (red in the lowest byte): first from the video, then from the page. For the worst places of a frame.

cbuffer Params : register(b0) {
  uint uW; uint uH;
  uint uStep;
  uint uTilesX;
  uint uMasks;      // number of rectangles in uMask
  uint uBt709;      // else BT.601
  uint uFullRange;  // else luma 16..235, chroma 16..240
  uint uPad;
  uint4 uCrop;
  uint4 uMask[16];  // x0, y0, x1, y1 in pixels, x1 and y1 exclusive
};

Texture2D<float>  videoY  : register(t0);
Texture2D<float2> videoUV : register(t1);
Texture2D<float4> page    : register(t2);
RWStructuredBuffer<uint4> tiles : register(u0);
RWStructuredBuffer<uint>  crops : register(u1);

groupshared uint gSsim, gError, gWindows;
groupshared uint gVideoY, gPageY, gVideoCb, gVideoCr, gPageCb, gPageCr; // sums of the window means, in 1/256

static const float C1 = 6.5025;
static const float C2 = 58.5225;

float3 weights() { return uBt709 ? float3(0.2126, 0.7152, 0.0722) : float3(0.299, 0.587, 0.114); }

// Luma 0..255 and chroma -127.5..127.5
float lumaOfVideo(uint2 p) {
  const float y = videoY.Load(int3(p, 0)) * 255.0;
  return uFullRange ? y : clamp((y - 16.0) * (255.0 / 219.0), 0.0, 255.0);
}
float2 chromaOfVideo(uint2 p) {
  const float2 c = videoUV.Load(int3(p >> 1, 0)) * 255.0 - 128.0;
  return uFullRange ? c : c * (255.0 / 224.0);
}
float3 yccOfPage(uint2 p) {
  const float3 rgb = page.Load(int3(p, 0)).rgb * 255.0;
  const float3 k = weights();
  const float y = dot(rgb, k);
  return float3(y, (rgb.b - y) / (2.0 - 2.0 * k.b), (rgb.r - y) / (2.0 - 2.0 * k.r));
}

bool isMasked(uint2 a) {
  bool hit = false;
  [loop] for (uint i = 0; i < uMasks; i++) {
    const uint4 m = uMask[i];
    hit = hit || (a.x < m.z && a.x + 8 > m.x && a.y < m.w && a.y + 8 > m.y);
  }
  return hit;
}

uint pack(float3 rgb) {
  const uint3 v = (uint3)(saturate(rgb / 255.0) * 255.0 + 0.5);
  return v.r | (v.g << 8) | (v.b << 16) | 0xFF000000;
}

void copyPixel(uint n) {
  const uint count = uCrop.z * uCrop.w;
  if (n >= count) return;
  const uint2 p = uCrop.xy + uint2(n % uCrop.z, n / uCrop.z);
  const float3 k = weights();
  const float y = lumaOfVideo(p);
  const float2 c = chromaOfVideo(p);
  const float r = y + c.y * (2.0 - 2.0 * k.r);
  const float b = y + c.x * (2.0 - 2.0 * k.b);
  crops[n] = pack(float3(r, (y - k.r * r - k.b * b) / k.g, b));
  crops[count + n] = pack(page.Load(int3(p, 0)).rgb * 255.0);
}

void addWindow(uint2 a) {
  float sv = 0.0, sp = 0.0, svv = 0.0, spp = 0.0, svp = 0.0, error = 0.0;
  float2 cv = float2(0.0, 0.0), cp = float2(0.0, 0.0);
  [loop] for (uint i = 0; i < 64; i++) {
    const uint2 p = a + uint2(i & 7, i >> 3);
    // Taken from the middle of the range, so that the squares stay exact enough in 32-bit floats.
    const float v = lumaOfVideo(p) - 128.0;
    const float3 ycc = yccOfPage(p);
    const float q = ycc.x - 128.0;
    sv += v; sp += q;
    svv += v * v; spp += q * q; svp += v * q;
    error += (v - q) * (v - q);
    cv += chromaOfVideo(p);
    cp += ycc.yz;
  }
  const float mv = sv / 64.0, mp = sp / 64.0;
  const float vv = max(svv / 64.0 - mv * mv, 0.0), vp = max(spp / 64.0 - mp * mp, 0.0), cov = svp / 64.0 - mv * mp;
  const float yv = mv + 128.0, yp = mp + 128.0;
  const float ssim = ((2.0 * yv * yp + C1) * (2.0 * cov + C2)) / ((yv * yv + yp * yp + C1) * (vv + vp + C2));
  uint old;
  InterlockedAdd(gSsim, (uint)((1.0 + clamp(ssim, -1.0, 1.0)) * 1048576.0 + 0.5), old);
  InterlockedAdd(gError, (uint)(error + 0.5), old);
  InterlockedAdd(gWindows, 1, old);
  InterlockedAdd(gVideoY, (uint)(yv * 256.0 + 0.5), old);
  InterlockedAdd(gPageY, (uint)(yp * 256.0 + 0.5), old);
  const uint4 chroma = (uint4)((clamp(float4(cv, cp) / 64.0, -128.0, 127.0) + 128.0) * 256.0 + 0.5);
  InterlockedAdd(gVideoCb, chroma.x, old);
  InterlockedAdd(gVideoCr, chroma.y, old);
  InterlockedAdd(gPageCb, chroma.z, old);
  InterlockedAdd(gPageCr, chroma.w, old);
}

uint mean8(uint sum) { return min((sum / gWindows + 128) >> 8, 255); }

[numthreads(64, 1, 1)]
void main(uint3 group : SV_GroupID, uint index : SV_GroupIndex) {
  const bool copying = uCrop.z > 0;
  if (copying) copyPixel(group.x * 64 + index);
  if (index == 0) {
    gSsim = 0; gError = 0; gWindows = 0;
    gVideoY = 0; gPageY = 0; gVideoCb = 0; gVideoCr = 0; gPageCb = 0; gPageCr = 0;
  }
  GroupMemoryBarrierWithGroupSync();

  if (!copying) {
    const uint across = 2 * uStep;
    [loop] for (uint n = index; n < across * across; n += 64) {
      const uint2 a = group.xy * (16 * uStep) + uint2(n % across, n / across) * 8;
      if (a.x + 8 <= uW && a.y + 8 <= uH && !isMasked(a)) addWindow(a);
    }
  }
  GroupMemoryBarrierWithGroupSync();

  if (index == 0 && !copying) {
    uint4 o = uint4(0, 0, 0, 0);
    if (gWindows > 0) {
      o.x = gSsim;
      o.y = gError;
      o.z = gWindows | (mean8(gVideoY) << 16) | (mean8(gPageY) << 24);
      o.w = mean8(gVideoCb) | (mean8(gVideoCr) << 8) | (mean8(gPageCb) << 16) | (mean8(gPageCr) << 24);
    }
    tiles[group.y * uTilesX + group.x] = o;
  }
}
