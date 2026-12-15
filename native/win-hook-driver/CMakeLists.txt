cmake_minimum_required(VERSION 3.24)
project(inframe_win_hook_driver LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Header-only contract scaffold for M3 whitelisted L4 process rendering hooks.
# Concrete MinHook/Detours linkage is added only in M3 after SafetyInspector tests pass.
add_library(inframe_win_hook_headers INTERFACE)
target_include_directories(inframe_win_hook_headers INTERFACE
    ${CMAKE_CURRENT_SOURCE_DIR}/src
)
