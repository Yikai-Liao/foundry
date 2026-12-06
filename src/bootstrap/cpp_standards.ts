// SPDX-License-Identifier: BSD-2-Clause

export function renderClangFormat(): string {
  return `# https://clang.llvm.org/docs/ClangFormatStyleOptions.html

Language: Cpp
BasedOnStyle: LLVM
AccessModifierOffset: -4
AlignAfterOpenBracket: BlockIndent
AlignConsecutiveAssignments: true
AlignConsecutiveDeclarations: true
AlignEscapedNewlines: Left
AlignOperands: Align
AlignTrailingComments: true
AllowAllArgumentsOnNextLine: true
AllowAllConstructorInitializersOnNextLine: true
AllowAllParametersOfDeclarationOnNextLine: true
AllowShortBlocksOnASingleLine: Always
AllowShortCaseLabelsOnASingleLine: true
AllowShortFunctionsOnASingleLine: All
AllowShortIfStatementsOnASingleLine: true
AllowShortLoopsOnASingleLine: true
AlwaysBreakAfterReturnType: None
AlwaysBreakBeforeMultilineStrings: false
AlwaysBreakTemplateDeclarations: Yes
BinPackArguments: false
BinPackParameters: false
BraceWrapping:
  AfterCaseLabel: false
  AfterClass: false
  AfterControlStatement: Never
  AfterEnum: false
  AfterFunction: false
  AfterNamespace: false
  AfterObjCDeclaration: false
  AfterStruct: false
  AfterUnion: false
  AfterExternBlock: false
  BeforeCatch: false
  BeforeElse: false
  IndentBraces: false
  SplitEmptyFunction: false
  SplitEmptyRecord: false
  SplitEmptyNamespace: false
BreakBeforeBinaryOperators: All
BreakBeforeBraces: Custom
BreakBeforeTernaryOperators: false
BreakConstructorInitializers: AfterColon
ColumnLimit: 100
CompactNamespaces: false
ConstructorInitializerIndentWidth: 4
ContinuationIndentWidth: 4
Cpp11BracedListStyle: true
DerivePointerAlignment: false
DisableFormat: false
ExperimentalAutoDetectBinPacking: false
FixNamespaceComments: true
ForEachMacros: [ foreach, Q_FOREACH, BOOST_FOREACH ]
IndentCaseLabels: false
IndentPPDirectives: None
IndentWidth: 4
IndentWrappedFunctionNames: false
KeepEmptyLinesAtTheStartOfBlocks: true
MacroBlockBegin: ''
MacroBlockEnd: ''
MaxEmptyLinesToKeep: 10
ObjCBlockIndentWidth: 4
ObjCSpaceAfterProperty: false
ObjCSpaceBeforeProtocolList: true
PenaltyBreakBeforeFirstCallParameter: 2
PenaltyBreakComment: 300
PenaltyBreakFirstLessLess: 120
PenaltyBreakString: 1000
PenaltyExcessCharacter: 1000000
PenaltyReturnTypeOnItsOwnLine: 200
PointerAlignment: Left
ReflowComments: true
# Preserve the include groups specified in the C++ conventions.
SortIncludes: Never
SortUsingDeclarations: false
SpaceAfterCStyleCast: false
SpaceAfterLogicalNot: false
SpaceAfterTemplateKeyword: false
SpaceBeforeAssignmentOperators: true
SpaceBeforeParens: ControlStatements
SpaceBeforeRangeBasedForLoopColon: true
SpaceBeforeSquareBrackets: false
SpaceInEmptyParentheses: false
SpacesBeforeTrailingComments: 3
SpacesInAngles: false
SpacesInContainerLiterals: false
SpacesInCStyleCastParentheses: false
SpacesInConditionalStatement: false
SpacesInParentheses: false
SpacesInSquareBrackets: false
Standard: c++20
TabWidth: 4
UseTab: Never
NamespaceIndentation: None
KeepEmptyLinesAtEOF: true
`;
}

export function renderClangTidy(): string {
  return `Checks: >
  -*,
  bugprone-*,
  -bugprone-easily-swappable-parameters,
  -bugprone-macro-parentheses,
  clang-analyzer-*,
  cppcoreguidelines-avoid-non-const-global-variables,
  cppcoreguidelines-owning-memory,
  cppcoreguidelines-pro-type-cstyle-cast,
  google-explicit-constructor,
  modernize-use-nodiscard,
  performance-*,
  -performance-enum-size,
  readability-identifier-naming
WarningsAsErrors: ''
HeaderFilterRegex: '.*/(cpp/include|cpp/src|cpp/tests)/.*'
CheckOptions:
  readability-identifier-naming.ClassCase: CamelCase
  readability-identifier-naming.StructCase: CamelCase
  readability-identifier-naming.EnumCase: CamelCase
  readability-identifier-naming.EnumConstantCase: CamelCase
  readability-identifier-naming.ConceptCase: CamelCase
  readability-identifier-naming.FunctionCase: lower_case
  readability-identifier-naming.MethodCase: lower_case
  readability-identifier-naming.VariableCase: lower_case
  readability-identifier-naming.ParameterCase: lower_case
  readability-identifier-naming.MemberCase: lower_case
  readability-identifier-naming.PrivateMemberCase: lower_case
  readability-identifier-naming.PrivateMemberSuffix: _
  readability-identifier-naming.ConstexprVariableCase: UPPER_CASE
  readability-identifier-naming.TemplateParameterCase: CamelCase
`;
}

export function renderCppAgentsMd(name: string, mode: "cpp" | "py-cpp"): string {
  const macroPrefix = name.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase();
  const bindingNote =
    mode === "py-cpp"
      ? "\n- **Python bindings:** Keep core kernels independent of `<Python.h>` / `nanobind` where feasible; isolate thin `nanobind` adapters in `cpp/src/bindings.cpp` (disable IPO on binding modules)."
      : "";
  return `# C++20 implementation rules

Follow idiomatic modern C++20 inside \`cpp/\` while preserving [\`conformance/semantics.md\`](../conformance/semantics.md).

- **Formatting & lint:** [\`.clang-format\`](../.clang-format) owns layout (LLVM-based, 4-space indent, 100 cols, \`PointerAlignment: Left\`, \`SortIncludes: Never\`, \`Standard: c++20\`); [\`.clang-tidy\`](../.clang-tidy) enforces static safety and naming. Format with \`clang-format\` / \`clice format\` and lint with \`clang-tidy\` / \`clice lint\` against \`compile_commands.json\`.
- **Compiler & CMake floor:** C++20 (\`cxx_std_20\`, \`CMAKE_CXX_EXTENSIONS OFF\`, \`CMAKE_POSITION_INDEPENDENT_CODE ON\`) targeting GCC 11+, Clang 15+, MSVC 2022, and macOS 13.0+ libc++. Enable \`-Wall -Wextra -Wpedantic\` (MSVC \`/W4 /utf-8 /permissive-\`) on project targets; never mutate global \`CMAKE_CXX_FLAGS_*\`.
- **Naming:** \`PascalCase\` for types, concepts, enums, enumerators, and template parameters; \`snake_case\` for functions, variables, and public struct fields (no \`get_\` prefix, no \`*_inplace\`); \`snake_case_\` for private class members; \`UPPER_CASE\` for \`constexpr\` / \`static const\` constants; \`${macroPrefix}_UPPER_CASE\` for macros; \`snake_case.hpp\`/\`.cpp\` for files; \`is_*\`/\`has_*\` for predicates (keep \`.empty()\` on containers).
- **Namespaces & headers:** Use root namespace \`${name.replace(/[^a-zA-Z0-9_]/g, "_")}\` and \`::detail\`. No \`using namespace\` in headers; no \`namespace std\` injection. Use \`#pragma once\` only in C++ headers (strict \`#ifndef ${macroPrefix}_*_H\` in C99 ABI headers). Follow strict IWYU in 4 alphabetical blank-line-separated groups: (1) own header, (2) C/C++ stdlib \`<...>\`, (3) third-party \`<...>\`, (4) project \`"..."\`. Keep public headers free of private SIMD (\`hwy/*\`) and runtime/binding headers.
- **Ownership, views & classes:** Values own; views borrow. Prefer value semantics and Rule of Zero. No raw \`new\`/\`delete\`/\`malloc\` outside encapsulated allocator/arena/JIT primitives. Borrow via \`std::span\`/\`std::string_view\`; mark single-argument constructors \`explicit\` and forbid implicit conversion operators. Use aggregate \`*Options\` structs or \`enum class\`, never boolean flag chains.
- **CQS, errors & \`noexcept\`:** Mutators are plain verbs returning \`void\` with strong exception guarantee; producers are \`[[nodiscard]] const\` returning a value. Validate at boundaries, trust types inside. Core never prints to \`stdout\`/\`stderr\`. Zero exceptions across \`extern "C"\`. Mark \`noexcept\` only where throwing is impossible (moves, \`swap\`, destructors, infallible kernels).
- **Integers, casts & banned features:** Check narrowing/underflow with \`std::in_range\` or explicit bounds checks. Named casts only (\`static_cast\`, \`std::bit_cast\`); zero C-style casts; zero union/\`reinterpret_cast\` type punning outside explicit byte/MMU/ABI boundaries with alignment and aliasing comments. Prefer templates/concepts/\`if constexpr\` over macros. Zero mutable global state, zero RTTI/\`dynamic_cast\`, zero virtual inheritance, zero \`<iostream>\` in core headers, zero C++20 modules.
- **Documentation:** Write NumPy-style \`/** ... */\` doc comments (\`Parameters\`, \`Returns\`, \`Throws\`, \`Notes\`) on public APIs; use \`//\` body comments for invariants, units, ownership, and alignment/aliasing.${bindingNote}
`;
}
