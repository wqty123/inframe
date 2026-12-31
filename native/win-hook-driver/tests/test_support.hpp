#pragma once

#include <cstdio>
#include <string>
#include <vector>

namespace newtype::test {

struct TestCase {
    const char* name;
    void (*fn)();
};

inline std::vector<TestCase>& Registry() {
    static std::vector<TestCase> registry;
    return registry;
}

inline int& FailureCount() {
    static int failures = 0;
    return failures;
}

inline const char*& CurrentTest() {
    static const char* current = "";
    return current;
}

struct Registrar {
    Registrar(const char* name, void (*fn)()) { Registry().push_back(TestCase{name, fn}); }
};

inline void ReportFailure(const char* file, int line, const char* expression) {
    ++FailureCount();
    std::fprintf(stderr, "[FAIL] %s (%s:%d): %s\n", CurrentTest(), file, line, expression);
}

inline int RunAll() {
    size_t failed_tests = 0;
    for (const auto& test : Registry()) {
        const int before = FailureCount();
        CurrentTest() = test.name;
        test.fn();
        if (FailureCount() != before) {
            ++failed_tests;
        }
    }
    std::printf("%zu tests, %zu failed\n", Registry().size(), failed_tests);
    return failed_tests == 0 ? 0 : 1;
}

} // namespace newtype::test

#define INF_TEST(name)                                                              \
    static void name();                                                             \
    static ::newtype::test::Registrar newtype_reg_##name(#name, &name);             \
    static void name()

#define REQUIRE(cond)                                                               \
    do {                                                                            \
        if (!(cond)) {                                                              \
            ::newtype::test::ReportFailure(__FILE__, __LINE__, #cond);              \
        }                                                                           \
    } while (0)
