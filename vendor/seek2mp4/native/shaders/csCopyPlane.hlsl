// vid2html addition: copies one plane of an HEVC frame, which CUDA wrote into an R8 or R8G8 texture, into
// the same plane of an NV12 texture. CUDA cannot write to NV12 textures, and Direct3D 11 has no copy between
// these formats. See nvdec_hevc.h.
Texture2D<uint2> src : register(t0);
RWTexture2D<uint2> dst : register(u0);

[numthreads(16, 16, 1)]
void main(uint3 id : SV_DispatchThreadID) { dst[id.xy] = src.Load(int3(id.xy, 0)); } // writes outside are dropped
