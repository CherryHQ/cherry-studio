---
description: 开发者环境配置，涵盖 IDE 设置、Windows 符号链接支持及项目安装步骤
---

# 🖥️ 开发指南

[English](development.md) | 中文

## IDE 配置

### 类 VS Code 编辑器

- 编辑器：[Cursor](https://www.cursor.com/) 等任意兼容 VS Code 的编辑器。
- 推荐扩展列在 [`.vscode/extensions.json`](../../../.vscode/extensions.json) 中。

### Zed

1. 安装 [Oxc 扩展](https://github.com/oxc-project/zed-oxc) 以支持 Oxfmt 和 Oxlint。
2. 将示例配置文件复制到本地 Zed 配置：
   ```bash
   cp .zed/settings.json.example .zed/settings.json
   ```
3. 按需自定义 `.zed/settings.json`（该文件已被 Git 忽略）。

## Windows：启用符号链接

本项目使用符号链接同步 AGENTS.md、skills 等文件。Windows 开发者必须在克隆仓库前启用符号链接支持：

1. **启用开发者模式**（设置 → 更新和安全 → 开发者选项），或通过 `secpol.msc` 授予 `SeCreateSymbolicLinkPrivilege` 权限。
2. **配置 Git**：
   ```bash
   git config --global core.symlinks true
   ```
3. 启用符号链接支持后，克隆（或重新克隆）仓库。

## 项目配置

### 配置 Node.js

所需的 Node.js 版本定义在 `.node-version` 中。可使用 [nvm](https://github.com/nvm-sh/nvm) 或 [fnm](https://github.com/Schniz/fnm) 等版本管理器自动安装：

```bash
nvm install
```

### 配置 pnpm

pnpm 版本锁定在 `package.json` 的 `packageManager` 字段中。只需启用 corepack，系统便会自动使用正确版本：

```bash
corepack enable
```

### 安装依赖

```bash
pnpm install
```

### 环境变量

```bash
cp .env.example .env
```

### 启动

```bash
pnpm dev
```

默认情况下，开发运行会在 Electron 默认的 `userData` 目录名后追加 `Dev`，使本地开发数据与打包应用数据相互隔离。如需运行完全隔离的开发配置目录，请在 `.env` 中设置绝对路径作为配置根目录：

```bash
CS_DEV_PROFILE_ROOT=/absolute/path/to/cherry-profile
```

此设置会将 Cherry 主目录、BootConfig、旧版配置发现、Electron `userData` 和日志全部保存在该根目录下。该根目录不能是相对路径或文件系统根目录，且打包构建会忽略该设置。设置后，它的优先级高于 `CS_DEV_USER_DATA_SUFFIX`。

| 数据 | 隔离位置 |
|------|----------|
| Cherry 主目录与 BootConfig | `{profileRoot}/.cherrystudio` |
| Electron `userData` | `{profileRoot}/userData` |
| 应用日志 | `{profileRoot}/logs` |

如需轻量隔离多个开发实例，可为每个实例指定唯一的 userData 后缀。你可以在 `.env` 中设置：

```bash
CS_DEV_USER_DATA_SUFFIX=DevQuito
```

或在启动开发实例时行内传入：

```bash
CS_DEV_USER_DATA_SUFFIX=DevQuito pnpm dev
CS_DEV_USER_DATA_SUFFIX=DevParis pnpm dev
```

该后缀必须是单个路径组件（不能包含路径分隔符、盘符冒号、`* ? " < > |`、控制字符或末尾句点）。空值会回退为 `Dev`；任何其他违反上述规则的值都会中止开发运行而不会回退，以确保两个实例绝不会共用同一个目录。

### 调试

```bash
pnpm debug
```

随后在浏览器中输入 chrome://inspect

### 验证变更

```bash
pnpm check --plan
pnpm check
pnpm check --base <parent-branch> --plan
pnpm check:all
```

`check` 包含自与 `origin/main` 合并基线以来的所有分支变更，以及已暂存、未暂存和未跟踪的文件。对于堆叠分支，请使用 `--base` 指定父分支。普通 Markdown 文件仅会选择格式和文档检查；运行时资源和未知路径会保守地选择更多检查。缺少比对历史时会选择全量门禁。

`pnpm lint` 会以 `--deny-warnings` 运行 Oxlint，然后检查文件名大小写冲突。使用 `pnpm lint:fix` 应用 lint 修复，使用 `pnpm format` 格式化文件。类型检查和 i18n 校验是由 `check` 选择的独立任务。`pnpm typecheck` 会串行运行编译器。本地 Vitest 使用两个 worker；需要时可通过 `--maxWorkers=N` 覆盖。CI 保留其 runner 的 worker 数量限制。

`pnpm lint:changed --base <ref>` 仅对相对指定 Git 基线发生变更的文件（自合并基线以来已提交的文件，加上已暂存、未暂存和未跟踪的 JS/TS 文件，包括 Vue、Svelte 和 Astro）运行相同的 Oxlint 规则，随后执行文件名大小写冲突检查。它是面向本地和智能体驱动场景的 `pnpm lint` 形式：全量运行会为整个仓库加载类型感知规则（约占 4 GB 内存、耗时 35 秒），在多个 worktree 同时验证时会造成问题。变更集为空时直接以退出码 0 退出而不调用 Oxlint，符合 Oxlint 忽略模式的文件也会跳过。CI 仍继续运行全量 `pnpm lint`。

### 测试

```bash
pnpm test:main src/main/path/to/example.test.ts
pnpm test:renderer src/renderer/path/to/example.test.ts
pnpm test
```

`pnpm test` 会在一次调用中运行所有已注册的项目；传入的文件参数会应用于所有项目。每个编程智能体都应使用独立的 worktree 和依赖安装。主进程测试会针对 Node 重新编译 SQLite，而 `pnpm dev` 会针对 Electron 重新编译 SQLite：请勿针对同一个 worktree 的原生二进制文件同时运行两者。

关于选择规则和任务分组，请参阅[验证工具说明](../../../scripts/validation/README.md)。

### 构建

```bash
# For windows
$ pnpm build:win

# For macOS
$ pnpm build:mac

# For Linux
$ pnpm build:linux
```

关于特定架构的构建命令以及锁定的 `better-sqlite3` 预构建工作流，请参阅 [Linux 打包指南](./linux-packaging.md)。
