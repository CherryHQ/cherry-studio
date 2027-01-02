---
description: BinaryManager 领域契约 — 归属权、快照/应用状态模型、编译期不变量、反模式与导航
sources:
  - src/main/services/binaryManager/BinaryManager.ts
  - src/main/services/binaryManager/claudeNpm.ts
  - src/main/services/binaryManager/pythonRuntime.ts
  - src/main/services/binaryManager/systemToolLocations.ts
  - src/shared/data/presets/binaryTools.ts
  - src/main/ipc/handlers/binary.ts
  - scripts/download-binaries.js
---

# BinaryManager 参考

[English](README.md) | 中文

`BinaryManager` 是通过 [mise](https://mise.jdx.dev) 获取并管理单文件第三方 CLI 二进制可执行文件的生命周期服务。它拥有自定义工具注册表、可用性快照以及隔离的 mise/uv 进程编排；具体领域服务负责 CLI 执行、配置与健康检查。

## 归属权与防腐边界

- **生命周期与编排（`@ref src/main/services/binaryManager/BinaryManager.ts#BinaryManager`）**：`getToolSnapshots()`、`installByName()`、`addCustomTool()`、`removeTool()`、已安装体积扫描以及隔离 mise 环境（`buildIsolatedEnv()`、`feature.binary.install_settings`）的唯一权威。
- **固定目录与自定义注册表**：固定工具（`PRESETS_BINARY_TOOLS` 与 Code CLI）定义在代码拥有的 `FIXED_CATALOG` 中，写入**零**条 Preference。用户添加的自定义工具（`CustomToolDefinition`）持久化在 `feature.binary.tools` Preference 中——仅由主进程写入，并在 `onAllReady` 后执行一次性的 `normalizeCustomDefinitions()` 模式清理，绝不触碰文件系统。
- **领域归属例外**：`LocalAgentInstallService` 负责 Code CLI 预设的系统优先安装（绝不走 `installByName()`）；仅当系统 `npm` 缺失、因 `EBADENGINE` 拒绝 npm 类 Code CLI 预设，或升级现有 mise 托管 npm Code CLI 时，允许回退到 `BinaryManager.installManagedNpmCli()`（在 Cherry 隔离的 Node 24 运行时下保持 `NPM_CONFIG_ENGINE_STRICT=true`）。本地模型权重与共享推理运行时归属 `LocalModelService`，不属于 `BinaryManager`。内置 `mise` 可执行文件属于内部基础设施，而非面向用户的托管工具。
- **会话缓存与 IPC**：`feature.binary.install_states`、`feature.binary.latest_versions` 与 `feature.binary.installed_sizes` 均为主进程拥有的内部缓存。渲染进程操作经由 IpcApi（`src/shared/ipc/schemas/binary.ts`、`src/main/ipc/handlers/binary.ts`）路由，并在收到 `binary.availability_changed` 时刷新。

## 领域模型

每个 `BinaryToolSnapshot`（`@ref src/shared/types/binary.ts#BinaryToolSnapshot`）将可运行的 `availability` 与精确托管应用状态 `application` 独立拆分，并附带可选的 `definition` 与瞬时 `operation`：

```ts type-equiv from="src/shared/types/binary.ts#BinaryAvailability"
type ManagedBinaryAvailability =
  | { source: 'mise'; path: string; version?: string }
  | { source: 'bundled'; path: string; version?: string }
  | { source: 'system'; path: string }
  | { source: 'none' }
```

```ts type-equiv from="src/shared/types/binary.ts#BinaryApplication"
type ManagedBinaryApplication =
  | { status: 'applied'; version?: string }
  | { status: 'broken'; version?: string }
  | { status: 'absent' }
  | { status: 'conflict' }
  | { status: 'unknown'; reason: 'backend_unavailable' | 'query_failed'; message?: string }
```

- **授权分离**：`availability` 授权执行（通用工具按 `mise` shim → 内置 `cherry.bin` → 登录 shell PATH 顺序查找；本地智能体 CLI 优先使用系统安装）；`application` 授权后端变更。外部（内置/系统）可执行文件绝不更新或删除。
- **可移植定义与本机状态**：备份与恢复仅传输 `feature.binary.tools`；每台机器在本地推导 `application` 与 `availability`，不依赖 `state.json`，也不在启动时自动安装。
- **弱一致性快照**：`getToolSnapshots()` 不等待变更互斥锁；消费者需监听 `binary.availability_changed` 刷新，并始终依据 `application` 驱动变更操作。

## 不变量

- `INV-BINARY-MANAGER-01` — `feature.binary.tools` 仅由主进程（`addCustomTool` / `removeTool`）在变更锁保护下以严格的 name↔spec 双射规则写入；`installByName()` 与启动流程绝不写入 Preference 或修改文件系统。（执行保障：`src/main/services/binaryManager/__tests__/BinaryManager.test.ts`、`src/main/ipc/handlers/__tests__/binaryCustomNames.test.ts`）
- `INV-BINARY-MANAGER-02` — `application` 与 `availability` 彼此独立计算；`applied` 要求存在活跃的 mise 条目且其 shim 可访问并通过 `mise which` 解析，而 `conflict`/`unknown` 状态在变更时必须快速失败（fail closed）。（执行保障：`src/main/services/binaryManager/__tests__/BinaryManager.test.ts`）
- `INV-BINARY-MANAGER-03` — 当后端清理无法验证，或已安装的 `npm:`/`pipx:` 依赖工具阻塞 `node`/`python` 运行时移除时，移除操作必须以强类型 `cleanup_blocked` 结果失败关闭并保留自定义定义；固定工具拒绝 `definitionOnly`。（执行保障：`src/main/services/binaryManager/__tests__/BinaryManager.test.ts`）
- `INV-BINARY-MANAGER-04` — 系统 PATH 探测必须排除 Cherry 的应用目录与托管工具目录；POSIX 交互式登录 shell 回退仅追加新 PATH 项，不导入其他环境变量，也不掩盖已验证的可用替代项。（执行保障：`src/main/services/binaryManager/__tests__/BinaryManager.test.ts`）
- `INV-BINARY-MANAGER-05` — `pipx:` 工具所需的 Python 由内置 `uv` 供应至 `feature.binary.data.uv_python`，而非由 mise 从 GitHub 下载；使用前校验 `--version`，安装成功后执行 `mise unuse -g --no-prune python`。（执行保障：`src/main/services/binaryManager/__tests__/pythonRuntime.test.ts`）
- `INV-BINARY-MANAGER-06` — 已安装体积扫描在不持有变更互斥锁的前提下，于有界并发、节点数与时间预算内迭代执行，绝不跟踪子符号链接或目录联接，并在并发变更后丢弃过期结果。（执行保障：`src/main/services/binaryManager/__tests__/BinaryManager.installedSizes.test.ts`、`src/main/services/binaryManager/__tests__/toolInstalledSize.test.ts`）
- `INV-BINARY-MANAGER-07` — 在 Windows ARM64 平台上，固定 `claude` 配方通过 mise 的 HTTP 后端安装经校验的 `@anthropic-ai/claude-code-win32-arm64` 归档，遵循 npm 源回退规则且不依赖 Node 或 npm。（执行保障：`src/main/services/binaryManager/__tests__/claudeArm64Install.test.ts`、`src/main/services/binaryManager/__tests__/claudeNpm.test.ts`）
- `INV-BINARY-MANAGER-08` — `installBinaryAgent` 在下载、建目录或执行 `chmod` 之前必须拒绝任何缺少 `recipe.sha256` 的注册表条目，绝不解压或发布未经哈希校验的二进制归档。（执行保障：`src/main/services/cliHost/__tests__/installBinary.test.ts`）

## 已废弃与反模式

- **禁止 `state.json` 或启动期对账**：绝不在启动时自动安装二进制文件，也不在 Preference 中持久化本机应用状态。
- **禁止 `BinaryBackend` 包装层或消费侧自调 mise**：绝不在消费服务中直接调用 `mise`、写入 `feature.binary.tools` 或自扫二进制目录；请调用 `BinaryManager` 与 `application.getPath()`。
- **禁止隐式转发环境 GitHub 令牌**：`buildIsolatedEnv()` 绝不转发 `GITHUB_TOKEN`/`GH_TOKEN`；仅通过 `feature.binary.install_settings.githubToken` 或 `CHERRY_GITHUB_TOKEN` 显式启用。
- **禁止影子安装或仅凭 `availability` 触发变更**：绝不将 `LocalAgentInstallService` 路由到 `installByName()`（仅当系统 `npm` 缺失、报 `EBADENGINE` 或升级现有 mise 托管 npm Code CLI 时，使用受控的 `installManagedNpmCli()` 回退），绝不单凭 `availability` 触发更新/卸载，也绝不在收到强类型 `cleanup_blocked` 前提供 `definitionOnly` 回退。

## 文档地图

| 文档 | 覆盖范围 |
| --- | --- |
| [操作细节、快照与配方](./operations-and-snapshots.md) | 快照推导、体积扫描缓存、UI 操作与失败矩阵、Python/`pipx:`、镜像配置、开发缓存硬链接及新增/消费工具 |
| [打包钩子参考](../../../../scripts/packaging/README.md) | `scripts/download-binaries.js` 的构建期 `--packaging` 资产校验与缓存接口 |
| [本地智能体运行时](../ai/local-agent-runtime.md) | Code CLI 发现与 `LocalAgentInstallService` 系统安装归属 |
| [进程管理器参考](../process-manager/README.md) | 外部直启长驻子进程跟踪与 `BinaryManager` 工具获取的边界 |
| [服务生命周期](../lifecycle/README.md) | `BaseService`、`@ServicePhase` 与主进程服务归属 |
| [数据层](../data/README.md) | Preference（`feature.binary.*`）与内部会话缓存 |
