# Agent Note: Select native platform tests by behavior

Status: proposed

English | [中文](2026-11-29-native-platform-test-selection.zh.md)

## Problem

The [validation runner](../../../../scripts/validation/run.mjs) previously scanned test files for `process.platform` and sent every matching file to both native runners. This includes tests that mock the platform or only adapt a fixture to the host. In [release CI run 46143286045](https://github.com/CherryHQ/cherry-studio/actions/runs/46143286045), each native job selected 89 files, while the Windows test step took 6 minutes 42 seconds. The slowest files mix host-dependent behavior with portable cases.

## Proposal

Keep all Linux test projects in release, scheduled, and manually triggered CI under the [CI policy](../../implemented/process/2026-11-10-ci-runner-consolidation.md). Keep the [required sandbox jobs](../../implemented/testing/2026-10-19-sandbox-windows-ci.md) on Linux, Windows Server and Windows 11. The Windows Server leg runs sandbox contracts. Developers can run the general native contracts with `pnpm check --all --group platform` on macOS or Windows. The command collects `.native.test` and `.native.spec` TypeScript files and selects Vitest cases by host tag. A test can declare both hosts. The contracts call the Pi PowerShell tool and workspace storage directly and build and execute the system speech helper on the real host.

Add test-scoped Oxlint checks for native tags outside the recognized file suffixes and for Vitest registrations guarded by the host platform without a native tag. Accept an inherited suite tag. Check direct `process.platform` and `os.platform()` predicates on `runIf` and `skipIf`. Leave general host reads and platform mocks valid. Review cases that depend on native behavior without a registration guard when reviewing new native tests.

## Alternatives considered

- Schedule general native runner jobs. That would keep the environment preparation and repeated execution cost on hosted CI.
- Run every case in explicitly named platform files. Mixed suites would still repeat portable cases or need separate fixtures.
- Build the file list with static `vitest list`. On 5.1.2, a probe with `test.runIf` inside a tagged suite omitted the case from the static list, while runtime selection executed it.

## Acceptance criteria

- AC1 — The local command exercises PowerShell, workspace links, and the actual speech helper on their declared hosts. (verification: local Windows and macOS runs; owner: CI maintainers)
- AC2 — Lint reports a native tag outside a native test file or an untagged host predicate on a Vitest registration call. It accepts tags inherited from a suite, portable fixture reads, and platform mocks. (verification: focused rule tests; owner: CI maintainers)
- AC3 — Release, scheduled, and manually triggered CI run all Linux test projects and the required sandbox jobs, with general native tests running only on demand. Release still checks the exact branch and commit. (verification: workflow contract tests; owner: CI maintainers)

## Risks

Tags filter test bodies. Files may still import their modules during collection, so compare import time as well as test time. The lint rule covers direct registration predicates. Code review covers native effects that are visible only in implementation or fixtures. Failures specific to Windows or macOS require a developer to run the local command on that host.
