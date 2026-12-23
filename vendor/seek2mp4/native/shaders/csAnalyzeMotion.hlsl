// vid2html addition: Stage 1 motion analysis (CS 5.0). One thread group reduces one tile of a frame
// pair to 16 bytes, so a frame is read back as at most 1024 tiles = 16 KiB. No pixel leaves the GPU.
//
//   fxc /T cs_5_0 csAnalyzeMotion.hlsl     (scripts/build-native-gyp.mjs does this)
//
// A tile is 16 * uStep pixels wide and high. Each of the 256 threads covers uStep x uStep pixels.
//
// Output, one uint4 per tile (decoded by src/ingest/tiles.ts):
//   x  [0..15]  mean L1 delta to the previous frame, (2|dY| + |dU| + |dV|) / 4, in 1/256 levels
//      [16..23] share of changed pixels, 0..255, rounded up: 0 means no pixel changed
//      [24..31] share of static pixels, 0..255, rounded down: 255 means every pixel is static
//   y  [0..15]  bounding box of the changed pixels: x0, y0, x1, y1 (inclusive), 4 bits each, in threads
//      [16..23] share of flat pixels (same luma as the right and lower neighbour)
//      [24..31] share of hard pixels (a luma step of 48 or more to one of them): text and UI edges
//   z  mean flow of the moving threads, x and y as int16, in 1/32 pixel per frame
//   w  [0..7]   entropy of the flow directions, 255 = 4 bits (all 16 bins equally full)
//      [8..15]  share of moving threads, rounded up
//      [16..23] mean luma
//      [24..31] share of soft pixels (a luma step of 4 to 47): the texture of camera footage

cbuffer Params : register(b0) {
  uint uW; uint uH;
  uint uStep;
  uint uTilesX;
  uint uLumaTol;       // luma steps up to this are coding noise
  uint uChromaTol;
  uint uStaticFrames;  // a pixel is static once it kept its value for this many frames
  uint uFirst;         // 1: there is no previous frame
};

Texture2D<float>  prevY    : register(t0);
Texture2D<float2> prevUV   : register(t1);
Texture2D<float>  curY     : register(t2);
Texture2D<float2> curUV    : register(t3);
Texture2D<int2>   flowTex  : register(t4); // NVOF, one S10.5 vector per 4x4 pixels, previous -> current
Texture2D<uint2>  prevAge  : register(t5); // x: age in frames, y: the luma when the age was 0
RWTexture2D<uint2>       nextAge : register(u0);
RWStructuredBuffer<uint4> tiles  : register(u1);

groupshared uint gPixels, gL1, gChanged, gStatic, gFlat, gHard, gSoft, gLuma;
groupshared uint gX0, gY0, gX1, gY1;
groupshared int  gFlowX, gFlowY;
groupshared uint gThreads, gMoving;
groupshared uint gBins[16]; // 8 directions, below and from 4 pixels per frame

uint level(float v) { return (uint)(v * 255.0 + 0.5); }
uint2 level2(float2 v) { return (uint2)(v * 255.0 + 0.5); }
uint absDiff(uint a, uint b) { return a > b ? a - b : b - a; }

[numthreads(16, 16, 1)]
void main(uint3 group : SV_GroupID, uint3 id : SV_GroupThreadID, uint index : SV_GroupIndex) {
  if (index == 0) {
    gPixels = 0; gL1 = 0; gChanged = 0; gStatic = 0; gFlat = 0; gHard = 0; gSoft = 0; gLuma = 0;
    gX0 = 15; gY0 = 15; gX1 = 0; gY1 = 0;
    gFlowX = 0; gFlowY = 0; gThreads = 0; gMoving = 0;
  }
  if (index < 16) gBins[index] = 0;
  GroupMemoryBarrierWithGroupSync();

  const uint2 size = uint2(uW, uH);
  const uint2 origin = (group.xy * 16 + id.xy) * uStep;
  uint pixels = 0, l1 = 0, changed = 0, still = 0, flat = 0, hard = 0, soft = 0, luma = 0;
  [loop] for (uint dy = 0; dy < uStep; dy++) {
    [loop] for (uint dx = 0; dx < uStep; dx++) {
      const uint2 p = origin + uint2(dx, dy);
      if (p.x >= uW || p.y >= uH) continue;
      const uint c = level(curY.Load(int3(p, 0)));
      const uint2 cc = level2(curUV.Load(int3(p >> 1, 0)));
      const uint q = level(prevY.Load(int3(p, 0)));
      const uint2 qc = level2(prevUV.Load(int3(p >> 1, 0)));
      const uint dY = uFirst ? 0 : absDiff(c, q);
      const uint dU = uFirst ? 0 : absDiff(cc.x, qc.x);
      const uint dV = uFirst ? 0 : absDiff(cc.y, qc.y);
      const bool isChanged = dY > uLumaTol || max(dU, dV) > uChromaTol;

      // Persistence is measured against the luma at age 0, not the previous frame, so that a slow
      // fade (small steps, large sum) does not count as static.
      uint2 a = prevAge.Load(int3(p, 0));
      if (uFirst || isChanged || absDiff(c, a.y) > uLumaTol) a = uint2(0, c);
      else a.x = min(a.x + 1, 255);
      nextAge[p] = a;

      const uint2 last = size - 1;
      const uint right = level(curY.Load(int3(min(p + uint2(1, 0), last), 0)));
      const uint below = level(curY.Load(int3(min(p + uint2(0, 1), last), 0)));
      const uint grad = max(absDiff(c, right), absDiff(c, below));

      pixels++;
      l1 += 2 * dY + dU + dV;
      changed += isChanged ? 1 : 0;
      still += a.x >= uStaticFrames ? 1 : 0;
      flat += grad == 0 ? 1 : 0;
      hard += grad >= 48 ? 1 : 0;
      soft += grad >= 4 && grad < 48 ? 1 : 0;
      luma += c;
    }
  }

  if (pixels > 0) {
    InterlockedAdd(gPixels, pixels);
    InterlockedAdd(gL1, l1);
    InterlockedAdd(gStatic, still);
    InterlockedAdd(gFlat, flat);
    InterlockedAdd(gHard, hard);
    InterlockedAdd(gSoft, soft);
    InterlockedAdd(gLuma, luma);
    InterlockedAdd(gThreads, 1);
  }
  if (changed > 0) {
    InterlockedAdd(gChanged, changed);
    InterlockedMin(gX0, id.x); InterlockedMin(gY0, id.y);
    InterlockedMax(gX1, id.x); InterlockedMax(gY1, id.y);
    // NVOF also reports vectors for unchanged, flat areas. They say nothing, so only changed
    // blocks count, each with the vector at its center.
    const uint2 center = min(origin + uStep / 2, size - 1);
    const int2 f = flowTex.Load(int3(center >> 2, 0));
    const float2 v = float2(f) / 32.0;
    const float speed2 = dot(v, v);
    if (speed2 >= 0.25) {
      InterlockedAdd(gMoving, 1);
      InterlockedAdd(gFlowX, f.x);
      InterlockedAdd(gFlowY, f.y);
      const uint sector = (uint)floor(atan2(v.y, v.x) * (8.0 / 6.28318530718) + 8.5) & 7;
      InterlockedAdd(gBins[sector + (speed2 >= 16.0 ? 8 : 0)], 1);
    }
  }
  GroupMemoryBarrierWithGroupSync();

  if (index == 0) {
    uint4 o = uint4(0, 0, 0, 0);
    if (gPixels > 0) {
      o.x = min(gL1 * 64 / gPixels, 65535) | (((gChanged * 255 + gPixels - 1) / gPixels) << 16) | ((gStatic * 255 / gPixels) << 24);
      o.y = (gChanged > 0 ? (gX0 | (gY0 << 4) | (gX1 << 8) | (gY1 << 12)) : 0) |
            ((gFlat * 255 / gPixels) << 16) | ((gHard * 255 / gPixels) << 24);
      float bits = 0.0;
      if (gMoving > 0) {
        const int2 mean = int2(round(float2(gFlowX, gFlowY) / float(gMoving)));
        o.z = ((uint)mean.x & 0xFFFF) | ((uint)mean.y << 16);
        [loop] for (uint i = 0; i < 16; i++) {
          const float share = float(gBins[i]) / float(gMoving);
          if (gBins[i] > 0) bits -= share * log2(share);
        }
      }
      o.w = (uint)round(saturate(bits / 4.0) * 255.0) | (((gMoving * 255 + gThreads - 1) / gThreads) << 8) |
            ((gLuma / gPixels) << 16) | ((gSoft * 255 / gPixels) << 24);
    }
    tiles[group.y * uTilesX + group.x] = o;
  }
}
