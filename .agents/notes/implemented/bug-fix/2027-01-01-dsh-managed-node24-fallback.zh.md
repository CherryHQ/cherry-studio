# Agent Note: npm 类 Code CLI 的受控 Node 24 托管回退

Status: implemented

[English](2027-01-01-dsh-managed-node24-fallback.md) | 中文

## Problem

在 #31715 中，当机器的系统 `npm` 使用 Node 22 时，从 Agents 页面安装 DeepSeek Harness（`@deepseek-ai/dsh`）会报 `EBADENGINE`。生产安装路径走的是 `LocalAgentInstallService`，它刻意拒绝 Cherry 托管运行时，因此根本不会经过 `BinaryManager` 的 `RUNTIME_DEPS.npm`（`node@22`）。同时，`#28644` 特意加入了 `--engine-strict` 与 `@latest`，因为在 Node 22 下去掉 `--engine-strict` 安装出来的 `@deepseek-ai/dsh` 可执行文件会静默失效。

## Decision

保持 `LocalAgentInstallService` 系统优先，并继续让 `BinaryManager.installByName()` 拒绝 Code CLI 预设，避免通用工具管理产生意外的影子安装。保持 `npmInstallRecipe` 不变，继续保留 `@latest` 与 `--engine-strict`。

将 `BinaryManager` 的 `RUNTIME_DEPS.npm` 从 `node@22` 升级为 `node@24`，并为 npm 类 Code CLI 预设新增专用的 `BinaryManager.installManagedNpmCli(name, targetVersion?)` 入口。`installWithMise()` 直接由 `backend === 'npm' && includePrerelease`（`MISE_PRERELEASE_TOOLS`）推导 `engineStrict`，通过 `runMise()` 既有的 `env` 字段传入 `NPM_CONFIG_ENGINE_STRICT=true` 并调用 npm。`installManagedNpmCli()` 会忽略用户自定义的 Node 钉选，防止过期的 `node@22` 覆盖 `node@24`；且当传入的 `dsh` 已被 mise 标记为 `applied`（例如旧版 Node 22 下装出、未通过 `--version` 校验的副本）时仍会重新应用以完成修复。`runMise()` 在 `stderr` 为空时附加 `stdout`，以保留 npm 的 `EBADENGINE` 诊断信息。

在 `LocalAgentInstallService` 中，当 `systemOnly` 为 false 且 npm 类 Code CLI 预设因 `missing_runtime` 或 `incompatible_runtime`（`EBADENGINE`）失败时，回退到 `BinaryManager.installManagedNpmCli()` 并保留 `--engine-strict`。若系统报 `EBADENGINE` 后托管回退也失败：当回退错误本身属于 `incompatible_runtime` 时直接抛出该错误，否则将回退错误与原始 `EBADENGINE` 详情拼接抛出，确保 UI 保留诊断信息与错误分类。同时扩展 `resolveUpgradePlan()` 与 `performInstall()`，支持通过 `installManagedNpmCli()` 就地升级已有的 mise 托管 npm Code CLI；并在 `inspectInstalledVersion()` 探测 mise 托管版本以及 `DeepSeekHarnessService.resolveRuntime()`、`readDshVersion()` 启动 mise 托管 `dsh` 时注入 Cherry 的二进制执行环境（`mergeBinaryExecutionEnv`）。

## Alternatives considered

仅把 `BinaryManager` 的 `RUNTIME_DEPS.npm` 改为 `node@24` 对 Agents 安装路径没有任何效果，因为 `LocalAgentInstallService` 只调用系统 `npm`。

删除 `--engine-strict` 或 `@latest` 会破坏 `#28644` 对 `ETARGET` 和 Node 22 静默损坏安装的防护。

坚持 Agent Services 仅使用系统环境，会使系统仅安装 Node 22 LTS 的 Windows 与 macOS 用户在未手动升级系统 Node 前无法安装 DeepSeek Harness。

向 Code CLI 预设开放 `BinaryManager.installByName()` 会削弱依赖管理面板与 Agent Services 之间的归属边界。

## Consequences

系统 PATH 仅有 Node 22 的机器可以通过 Cherry 隔离的 Node 24 运行时安装、验证、升级并运行 DeepSeek Harness，同时保留 `--engine-strict` 与 `EBADENGINE` 错误提示。系统已安装兼容 Node 的机器仍然优先安装到系统环境。

将 `RUNTIME_DEPS.npm` 升至 `node@24` 也会同步升级 `npm:` 依赖工具（如 `npm:ntn`）及未显式应用 Node 钉选的自定义 `npm:` 工具的默认运行时。若未来 `@deepseek-ai/dsh` 取消 Node 24 支持，则需要再次更新 `RUNTIME_DEPS.npm` 或改为按包 `engines.node` 动态选择 Node 主版本。

## Verification

- Regression — `src/main/services/binaryManager/__tests__/BinaryManager.test.ts`: 确认 `installManagedNpmCli('dsh')` 解析 `node@24`、忽略自定义 `node@22` 钉选、在 `dsh` 已处于 `applied` 状态时仍用 `node@24` 重新应用、设置 `MISE_PRERELEASES`、`MISE_NPM_SHELL_OUT`、`MISE_NPM_PACKAGE_MANAGER` 与 `NPM_CONFIG_ENGINE_STRICT=true`、拒绝非 npm CLI、保持 `installByName({ name: 'dsh' })` 被拒、定向升级执行清理并保留 `stdout` 中的 `EBADENGINE` 诊断。
- Regression — `src/main/services/cliHost/__tests__/LocalAgentInstallService.test.ts`: 确认 `dsh` 在系统报 `EBADENGINE` 或缺失 `npm` 时回退到 `installManagedNpmCli`，在 `systemOnly` 为 true 或回退失败时保留 `incompatible_runtime` 与 `EBADENGINE` 详情，并支持检查与就地升级 mise 托管的 `dsh`。
- Regression — `src/main/services/cliHost/__tests__/installRecipe.test.ts`: 确认 `resolveInstallRecipe('deepseek-harness')` 与 `resolveCliInstallRecipe` 保留 `@latest` 与 `--engine-strict`。
- Regression — `src/main/services/deepSeekHarness/__tests__/DeepSeekHarnessService.test.ts`: 确认启动 mise 托管的 `dsh` 时注入 `MISE_DATA_DIR`、`MISE_SHIMS_DIR` 并将 Cherry 的 shims 与 `cherry.bin` 目录置于 `PATH` 前端，同时剥离托管凭据环境变量。
