cmake_minimum_required(VERSION 3.24)
project(newtype_dwrite_select_host_harness LANGUAGES C CXX)

# #374 real Win32/DirectWrite host mount validation harness. Standalone C++20
# target only: it never invokes Cargo or rustc. Mirrors the mounting sequence
# audited in D:\newtype-sessions\s5\dwrite-selective-audit\REPORT.md.
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
# The MinHook-Detours C sources use C23 `typeof`. CMake 3.31's Visual Studio
# generator does not expose C23 as a C_STANDARD for MSVC, but MSVC 19.44 has
# `/std:clatest`; use clatest for MSVC and C23 for the GNU toolchain baseline.
if(NOT MSVC)
  set(CMAKE_C_STANDARD 23)
  set(CMAKE_C_STANDARD_REQUIRED ON)
  set(CMAKE_C_EXTENSIONS OFF)
endif()

get_filename_component(NEWTYPE_REPO_ROOT "${CMAKE_CURRENT_LIST_DIR}/../.." ABSOLUTE)
set(NEWTYPE_WIN_HOOK_DRIVER_SOURCE_DIR "${NEWTYPE_REPO_ROOT}/native/win-hook-driver/src")
if(NOT DEFINED NEWTYPE_MINHOOK_DETOURS_SOURCE_DIR OR "${NEWTYPE_MINHOOK_DETOURS_SOURCE_DIR}" STREQUAL "")
  set(NEWTYPE_MINHOOK_DETOURS_SOURCE_DIR "D:/newtype-cache/minhook-detours-v1.0.7")
endif()
set(NEWTYPE_MINHOOK_SRC "${NEWTYPE_MINHOOK_DETOURS_SOURCE_DIR}/src")
if(NOT EXISTS "${NEWTYPE_MINHOOK_SRC}/MinHook.c")
  message(FATAL_ERROR "pinned minhook-detours v1.0.7 source missing: ${NEWTYPE_MINHOOK_SRC}. Pass -DNEWTYPE_MINHOOK_DETOURS_SOURCE_DIR=<checkout>.")
endif()

add_executable(newtype_dwrite_select_host_harness
  dwrite_selective_host_harness.cpp
  "${NEWTYPE_MINHOOK_SRC}/MinHook.c"
  "${NEWTYPE_MINHOOK_SRC}/SlimDetours/Disassembler.c"
  "${NEWTYPE_MINHOOK_SRC}/SlimDetours/InlineHook.c"
  "${NEWTYPE_MINHOOK_SRC}/SlimDetours/Instruction.c"
  "${NEWTYPE_MINHOOK_SRC}/SlimDetours/Memory.c"
  "${NEWTYPE_MINHOOK_SRC}/SlimDetours/Thread.c"
  "${NEWTYPE_MINHOOK_SRC}/SlimDetours/Trampoline.c"
  "${NEWTYPE_MINHOOK_SRC}/SlimDetours/Transaction.c"
)

target_include_directories(newtype_dwrite_select_host_harness PRIVATE
  "${NEWTYPE_WIN_HOOK_DRIVER_SOURCE_DIR}"
  "${NEWTYPE_MINHOOK_SRC}"
  "${NEWTYPE_MINHOOK_SRC}/phnt"
)
target_compile_definitions(newtype_dwrite_select_host_harness PRIVATE
  NEWTYPE_WIN_HOOK_DRIVER_HAVE_MINHOOK_DETOURS=1
  NOMINMAX
  UNICODE
  _UNICODE
  _CRT_SECURE_NO_WARNINGS
)
if(MSVC)
  target_compile_options(newtype_dwrite_select_host_harness PRIVATE /W3 /permissive- /utf-8)
  set_source_files_properties(
    "${NEWTYPE_MINHOOK_SRC}/MinHook.c"
    "${NEWTYPE_MINHOOK_SRC}/SlimDetours/Disassembler.c"
    "${NEWTYPE_MINHOOK_SRC}/SlimDetours/InlineHook.c"
    "${NEWTYPE_MINHOOK_SRC}/SlimDetours/Instruction.c"
    "${NEWTYPE_MINHOOK_SRC}/SlimDetours/Memory.c"
    "${NEWTYPE_MINHOOK_SRC}/SlimDetours/Thread.c"
    "${NEWTYPE_MINHOOK_SRC}/SlimDetours/Trampoline.c"
    "${NEWTYPE_MINHOOK_SRC}/SlimDetours/Transaction.c"
    PROPERTIES COMPILE_OPTIONS "/std:clatest"
  )
endif()
target_link_libraries(newtype_dwrite_select_host_harness PRIVATE
  dwrite d2d1 gdi32 user32 ole32 oleaut32 uuid ntdll
)
