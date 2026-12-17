# Agent Note: 按行为选择原生平台测试

Status: proposed

[English](2026-11-29-native-platform-test-selection.md) | 中文

## 问题

[验证运行器](../../../../scripts/validation/run.mjs) 以前扫描测试文件中的 `process.platform`，把所有匹配的文件交给两个原生平台运行。这也包括模拟平台值的测试，以及仅为适配宿主系统而调整夹具的测试。在[发布 CI 运行 46143286045](https://github.com/CherryHQ/cherry-studio/actions/runs/46143286045)中，每个平台作业都选中了 89 个文件，Windows 测试步骤耗时 6 分 42 秒。最慢的文件同时包含依赖宿主系统的行为和可移植用例。

## 提案

发布、定时及手动触发的 CI 继续按[现有 CI 策略](../../implemented/process/2026-11-10-ci-runner-consolidation.md)运行所有 Linux 测试项目。Linux、Windows Server 和 Windows 11 保留[必需的 Sandbox 作业](../../implemented/testing/2026-10-19-sandbox-windows-ci.md)，其中 Windows Server 运行 Sandbox 契约。开发者可在 macOS 或 Windows 上运行 `pnpm check --all --group platform` 验证原生契约。该命令收集 `.native.test` 和 `.native.spec` TypeScript 文件，并通过 Vitest 标签选择当前宿主的用例。一条用例可以声明两个宿主。原生用例直接调用 Pi PowerShell 工具和工作区存储，并在真实宿主上编译和执行系统语音 helper。

增加仅在测试中生效的 Oxlint 检查。原生标签必须放在使用约定后缀的文件中。依赖宿主平台条件的 Vitest 注册必须带原生标签，允许从上层测试组继承标签。规则检查 `runIf` 和 `skipIf` 中直接使用 `process.platform` 或 `os.platform()` 的条件。普通宿主信息读取和平台模拟仍然有效。评审新增的原生测试时，检查依赖原生行为但未使用注册条件的用例。

## 考虑过的其他方案

- 定时运行通用原生平台作业。这样仍需承担托管 CI 的环境准备和重复执行成本。
- 执行显式命名的平台文件中的所有用例。混合测试组仍会重复执行可移植用例，或需要拆分夹具。
- 用静态 `vitest list` 建立文件清单。在 5.1.2 的试验中，静态清单遗漏了带标签的测试组内的 `test.runIf` 用例，运行时选择执行了该用例。

## 验收标准

- AC1 — 本地命令在声明的宿主上验证 PowerShell、工作区链接和实际系统语音 helper。(verification: 本地 Windows 和 macOS 运行; owner: CI 维护者)
- AC2 — Lint 报告原生测试文件之外的原生标签，以及 Vitest 注册调用中缺少标签的宿主条件。它接受从测试组继承的标签、可移植夹具的宿主读取和平台模拟。(verification: 定向规则测试; owner: CI 维护者)
- AC3 — 发布、定时和手动 CI 运行所有 Linux 测试项目及必需的 Sandbox 作业，通用原生测试按需运行。发布仍校验对应分支和提交。(verification: 工作流契约测试; owner: CI 维护者)

## 风险

标签筛选测试体。收集时仍可能导入测试文件及其依赖，因此同时比较导入耗时和测试耗时。Lint 规则覆盖直接注册条件。代码评审覆盖仅在实现或夹具中体现的原生行为。Windows 或 macOS 专属失败需要开发者在对应宿主上运行本地命令。
