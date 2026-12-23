# nv-codec-headers

Three unmodified headers from [FFmpeg/nv-codec-headers](https://github.com/FFmpeg/nv-codec-headers), tag
`n13.1.15.0` (commit `0a6fba9a2820628b8103464f4c8753ee05838baa`, Video Codec SDK 13.1.15). Each header carries
its MIT license text. `README` is the upstream one; it asks for Windows driver 610.0 or newer.

`vendor/seek2mp4/native/nvdec_hevc.h` uses them to decode HEVC with the `nvcuvid.dll` and `nvcuda.dll` of the
installed NVIDIA driver, because Windows has no free HEVC decoder. Nothing else has to be installed.
