cmake_minimum_required(VERSION 3.24)
project(newtype_win_hook_driver LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Header-only L4 hook contracts + policy/watchdog logic.
# Concrete MinHook/Detours linkage is supplied by the host through IDetourBackend.
add_library(newtype_win_hook_headers INTERFACE)
target_include_directories(newtype_win_hook_headers INTERFACE
    ${CMAKE_CURRENT_SOURCE_DIR}/src
)
if(MSVC)
    target_compile_definitions(inframe_win_hook_headers INTERFACE NOMINMAX _CRT_SECURE_NO_WARNINGS)
endif()

include(CTest)
if(BUILD_TESTING)
    add_executable(inframe_hook_tests
        tests/test_main.cpp
        tests/safety_inspector_tests.cpp
        tests/hook_watchdog_tests.cpp
    )
    target_link_libraries(inframe_hook_tests PRIVATE inframe_win_hook_headers)
    target_compile_features(inframe_hook_tests PRIVATE cxx_std_20)
    if(MSVC)
        target_compile_options(inframe_hook_tests PRIVATE /W4 /permissive- /utf-8)
    else()
        target_compile_options(inframe_hook_tests PRIVATE -Wall -Wextra -Wpedantic)
    endif()
    add_test(NAME inframe_hook_tests COMMAND inframe_hook_tests)
endif()
