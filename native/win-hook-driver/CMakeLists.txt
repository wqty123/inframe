cmake_minimum_required(VERSION 3.24)
project(newtype_win_hook_driver LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# Header-only universal OS-layer hook contracts: DirectWrite text capture,
# DXGI Present frame clock, safety policy and watchdog logic. Concrete
# MinHook/Detours linkage is supplied by the host through IDetourBackend.
add_library(newtype_win_hook_headers INTERFACE)
target_include_directories(newtype_win_hook_headers INTERFACE
    ${CMAKE_CURRENT_SOURCE_DIR}/src
)
target_compile_features(newtype_win_hook_headers INTERFACE cxx_std_20)
set(newtype_win_hook_driver_headers
    src/detour.hpp
    src/minhook_detours_backend.hpp
    src/dwrite_hook.hpp
    src/dwrite_selective_adapter.hpp
    src/dxgi_present_hook.hpp
    src/hook_watchdog.hpp
    src/local_nmt_interface.hpp
    src/os_layer_capture.hpp
    src/safety_inspector.hpp
)
target_sources(newtype_win_hook_headers INTERFACE ${newtype_win_hook_driver_headers})
if(MSVC)
    target_compile_definitions(newtype_win_hook_headers INTERFACE NOMINMAX _CRT_SECURE_NO_WARNINGS)
endif()

# ---------------------------------------------------------------------------
# Opt-in m417z/minhook-detours backend (MIT, x86/x64/ARM64).
#
# Default OFF keeps the header-only build and CI hermetic (no network, no C
# sources). When enabled, either supply an existing checkout through
# NEWTYPE_MINHOOK_DETOURS_SOURCE_DIR (offline-friendly), or let FetchContent
# fetch the pinned upstream commit. No upstream build system is used: upstream
# ships only an MSBuild solution, so this block mirrors its 8 C sources.
# ---------------------------------------------------------------------------
option(NEWTYPE_WIN_HOOK_DRIVER_ENABLE_MINHOOK_DETOURS
    "Build the opt-in MinHook-Detours IDetourBackend adapter (pinned v1.0.7; default OFF)"
    OFF)
set(NEWTYPE_MINHOOK_DETOURS_SOURCE_DIR "" CACHE PATH
    "Existing m417z/minhook-detours v1.0.7 source tree; skips network FetchContent")
set(NEWTYPE_MINHOOK_DETOURS_COMMIT "e7d5427ede9e658f1810e742822fab2936e058da" CACHE STRING
    "Pinned m417z/minhook-detours commit (release v1.0.7)")

if(NEWTYPE_WIN_HOOK_DRIVER_ENABLE_MINHOOK_DETOURS)
    if(NOT WIN32)
        message(FATAL_ERROR "NEWTYPE_WIN_HOOK_DRIVER_ENABLE_MINHOOK_DETOURS requires Windows")
    endif()
    if(NEWTYPE_MINHOOK_DETOURS_SOURCE_DIR)
        set(FETCHCONTENT_SOURCE_DIR_MINHOOK_DETOURS "${NEWTYPE_MINHOOK_DETOURS_SOURCE_DIR}" CACHE PATH
            "Use an existing m417z/minhook-detours checkout (offline)" FORCE)
    endif()
    include(FetchContent)
    FetchContent_Declare(minhook_detours
        GIT_REPOSITORY https://github.com/m417z/minhook-detours.git
        GIT_TAG ${NEWTYPE_MINHOOK_DETOURS_COMMIT}
        GIT_PROGRESS TRUE
    )
    FetchContent_MakeAvailable(minhook_detours)

    set(NEWTYPE_MINHOOK_DETOURS_ROOT "${minhook_detours_SOURCE_DIR}")
    if(NOT EXISTS "${NEWTYPE_MINHOOK_DETOURS_ROOT}/src/MinHook.c"
        OR NOT EXISTS "${NEWTYPE_MINHOOK_DETOURS_ROOT}/src/MinHook.h"
        OR NOT EXISTS "${NEWTYPE_MINHOOK_DETOURS_ROOT}/src/SlimDetours/SlimDetours.h")
        message(FATAL_ERROR "minhook_detours source is incomplete: ${NEWTYPE_MINHOOK_DETOURS_ROOT}")
    endif()

    # Same eight C translation units as upstream src/minhook-detours.vcxproj.
    # The header/interface target remains C++20; the upstream library is C.
    add_library(newtype_minhook_detours STATIC
        "${NEWTYPE_MINHOOK_DETOURS_ROOT}/src/MinHook.c"
        "${NEWTYPE_MINHOOK_DETOURS_ROOT}/src/SlimDetours/Disassembler.c"
        "${NEWTYPE_MINHOOK_DETOURS_ROOT}/src/SlimDetours/InlineHook.c"
        "${NEWTYPE_MINHOOK_DETOURS_ROOT}/src/SlimDetours/Instruction.c"
        "${NEWTYPE_MINHOOK_DETOURS_ROOT}/src/SlimDetours/Memory.c"
        "${NEWTYPE_MINHOOK_DETOURS_ROOT}/src/SlimDetours/Thread.c"
        "${NEWTYPE_MINHOOK_DETOURS_ROOT}/src/SlimDetours/Trampoline.c"
        "${NEWTYPE_MINHOOK_DETOURS_ROOT}/src/SlimDetours/Transaction.c"
    )
    target_include_directories(newtype_minhook_detours PUBLIC
        "${NEWTYPE_MINHOOK_DETOURS_ROOT}/src"
    )
    target_include_directories(newtype_minhook_detours PRIVATE
        "${NEWTYPE_MINHOOK_DETOURS_ROOT}/src/phnt"
    )
    target_link_libraries(newtype_minhook_detours PUBLIC ntdll)
    target_compile_definitions(newtype_minhook_detours PRIVATE _CRT_SECURE_NO_WARNINGS UNICODE _UNICODE)
    set_target_properties(newtype_minhook_detours PROPERTIES
        C_STANDARD 23
        C_STANDARD_REQUIRED ON
        C_EXTENSIONS OFF
    )
    if(MSVC)
        target_compile_options(newtype_minhook_detours PRIVATE /W3 /permissive- /utf-8)
    endif()

    add_library(newtype_win_hook_minhook_detours INTERFACE)
    target_link_libraries(newtype_win_hook_minhook_detours INTERFACE
        newtype_win_hook_headers
        newtype_minhook_detours
    )
    target_compile_definitions(newtype_win_hook_minhook_detours INTERFACE
        NEWTYPE_WIN_HOOK_DRIVER_HAVE_MINHOOK_DETOURS=1
    )
    message(STATUS "MinHook-Detours backend enabled: pinned commit ${NEWTYPE_MINHOOK_DETOURS_COMMIT}")
endif()

# Salvaged GPU dirty-tile/NCC helper kept beside the OS-layer primitive. It is
# compiled by the host shader pipeline with dxc/fxc (cs_5_0, CSMain); CMake only
# tracks the source so this header-only target never depends on an HLSL SDK.
add_custom_target(newtype_hook_salvaged_shader SOURCES shaders/dirty_tile_ncc.hlsl)

include(CTest)
if(BUILD_TESTING)
    add_executable(newtype_hook_tests
        tests/test_main.cpp
        tests/safety_inspector_tests.cpp
        tests/hook_watchdog_tests.cpp
        tests/os_layer_contract_tests.cpp
        tests/dwrite_selective_adapter_tests.cpp
    )
    target_link_libraries(newtype_hook_tests PRIVATE newtype_win_hook_headers)
    if(MSVC)
        target_compile_options(newtype_hook_tests PRIVATE /W4 /permissive- /utf-8)
    else()
        target_compile_options(newtype_hook_tests PRIVATE -Wall -Wextra -Wpedantic)
    endif()
    add_test(NAME newtype_hook_tests COMMAND newtype_hook_tests)
endif()
