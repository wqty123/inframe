cmake_minimum_required(VERSION 3.24)
project(newtype_win_hook_driver LANGUAGES CXX)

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
    src/dwrite_hook.hpp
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
    )
    target_link_libraries(newtype_hook_tests PRIVATE newtype_win_hook_headers)
    if(MSVC)
        target_compile_options(newtype_hook_tests PRIVATE /W4 /permissive- /utf-8)
    else()
        target_compile_options(newtype_hook_tests PRIVATE -Wall -Wextra -Wpedantic)
    endif()
    add_test(NAME newtype_hook_tests COMMAND newtype_hook_tests)
endif()
