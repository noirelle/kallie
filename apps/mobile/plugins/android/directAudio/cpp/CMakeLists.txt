cmake_minimum_required(VERSION 3.22.1)

# Optional compiler cache (ccache / sccache) for fast C/C++ rebuilds when installed on PATH
find_program(KALLIE_CCACHE_BIN NAMES sccache ccache)
if(KALLIE_CCACHE_BIN)
  set(CMAKE_C_COMPILER_LAUNCHER "${KALLIE_CCACHE_BIN}")
  set(CMAKE_CXX_COMPILER_LAUNCHER "${KALLIE_CCACHE_BIN}")
endif()

# Required by React Native New Architecture so libappmodules.so + autolinking TurboModules build
# alongside our custom libkallie_rnnoise.so shared library.
project(appmodules C CXX)
include(${REACT_ANDROID_DIR}/cmake-utils/ReactNative-application.cmake)

set(RNNOISE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/rnnoise")

add_library(kallie_rnnoise SHARED
  kallie_rnnoise_jni.c
  "${RNNOISE_DIR}/celt_lpc.c"
  "${RNNOISE_DIR}/denoise.c"
  "${RNNOISE_DIR}/kiss_fft.c"
  "${RNNOISE_DIR}/nnet.c"
  "${RNNOISE_DIR}/nnet_default.c"
  "${RNNOISE_DIR}/parse_lpcnet_weights.c"
  "${RNNOISE_DIR}/pitch.c"
  "${RNNOISE_DIR}/rnn.c"
  "${RNNOISE_DIR}/rnnoise_tables.c"
  "${RNNOISE_DIR}/rnnoise_data_stub.c"
)

target_include_directories(kallie_rnnoise PRIVATE
  "${RNNOISE_DIR}"
  "${RNNOISE_DIR}/include"
)

target_compile_definitions(kallie_rnnoise PRIVATE
  RNNOISE_BUILD=1
  USE_WEIGHTS_FILE=1
  FLOAT_APPROX=1
  OPUS_BUILD=1
)

target_compile_options(kallie_rnnoise PRIVATE
  -O3
  -fvisibility=hidden
  -fno-math-errno
  -Wno-unused-variable
  -Wno-unused-function
  -Wno-sign-compare
  -Wno-incompatible-pointer-types
)

if(ANDROID_ABI STREQUAL "arm64-v8a")
  target_compile_definitions(kallie_rnnoise PRIVATE OPUS_ARM_PRESUME_AARCH64_NEON_INTR=1)
elseif(ANDROID_ABI STREQUAL "armeabi-v7a")
  target_compile_options(kallie_rnnoise PRIVATE -mfpu=neon)
endif()

find_library(log-lib log)
target_link_libraries(kallie_rnnoise PRIVATE m ${log-lib})
