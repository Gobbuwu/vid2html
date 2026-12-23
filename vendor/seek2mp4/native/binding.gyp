{
  # vid2html addition: node-gyp build of the addon. Lives in native/ (not the package root) so that
  # `npm install` does not start an implicit node-gyp build; run scripts/build-native-gyp.mjs, which
  # first compiles the HLSL shaders to build/gen/shaders_dxbc.h.
  "targets": [
    {
      "target_name": "seek2mp4_gpu",
      "sources": ["seek2mp4_gpu.cpp"],
      "include_dirs": ["build/gen", "../../nv-codec-headers/include"],
      "defines": ["USE_PRECOMPILED_DXBC", "UNICODE", "_UNICODE"],
      "conditions": [
        ["OS=='win'", {
          "msvs_settings": {
            "VCCLCompilerTool": {
              "ExceptionHandling": 1,
              "Optimization": 2,
              "WarningLevel": 3,
              "WholeProgramOptimization": "false",
              "AdditionalOptions=": ["/std:c++17", "/utf-8", "/Zc:__cplusplus"]
            }
          }
        }]
      ]
    }
  ]
}
