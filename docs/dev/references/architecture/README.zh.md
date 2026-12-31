---
description: 跨进程架构领域契约 — 进程归属权、数据流、Monorepo 边界、Lint/沙箱不变量、反模式与导航
sources:
  - src/main
  - src/renderer
  - src/preload
  - src/shared
---

# 架构参考

[English](README.md) | 中文

本文是 Cherry Studio 的跨进程架构契约，涵盖 Electron 进程模型、数据流、数据系统、Monorepo 结构与强制执行的边界不变量。各进程的目录布局与依赖规则由对应子参考文档维护。

## 归属权与防腐边界

- **主进程（`src/main/`）**：Node.js 运行时权威，划分为 `core/`（IoC 生命周期、路径、日志、窗口、调度器/任务）、`data/`（Db、Cache、Preference、DataApi、BootConfig）、`ai/`（提供商、中间件、MCP、智能体、流式管道）、`features/`（高内聚领域模块）、`services/`（小型业务服务）与 `ipc/`（`IpcApi` 边界），同时承载统一网关 HTTP 服务、MCP 服务与知识库/RAG 管道。
- **预加载脚本（`src/preload/`）**：最小化的沙箱 `contextBridge` 转发层，绝不导入主进程业务逻辑或渲染进程 UI 模块。
- **渲染进程（`src/renderer/`）**：Chromium React 19 界面层，划分为 `windows/`（多窗口入口根）、`pages/`（路由视图）、`features/`（领域 UI 模块）、共享按类型分桶目录（`components/`、`hooks/`、`services/`、`utils/`）及 `data/` Hooks（`useQuery`、`useMutation`、`usePreference`、`useCache`）。
- **共享层（`src/shared/`）**：跨进程基础原语——可供 `main` 与 `renderer` **双方**导入的类型、Zod schema/契约与纯逻辑，对任一应用进程代码零依赖。
- **Workspace 包（`packages/`）**：可复用包（`@cherrystudio/ui`、`@cherrystudio/ai-core`、自定义 AI SDK 提供商、提供商注册表、TipTap 扩展），保持宿主与插件契约解耦。

## 领域模型

```
Main Process (Node.js · src/main/)
  core/ · data/ · ai/ · features/ · services/ · ipc/
         ↕  IPC over contextBridge (src/preload/)
Renderer Process (Chromium · src/renderer/)
  windows/ · pages/ · features/ · data hooks · React 19 + @cherrystudio/ui
```

- **请求与状态流**：聊天轮次向主进程发起流（`AiStreamManager`）并通过 DataApi 持久化消息块到 SQLite；设置变更经 `usePreference` → `PreferenceService` 写入并广播至全部窗口；业务记录经 `useQuery`/`useMutation` → DataApi 处理器 → 服务层 → 仓储层 → Drizzle/SQLite 流转。
- **四大核心数据系统**：`BootConfig`（启动前同步 JSON）、`Cache`（Memory / 主进程中继 Shared / Persist）、`Preference`（SQLite 用户设置）与 `DataApi`（SQLite Drizzle 业务记录）。
- **按功能与按类型分桶放置**：高内聚领域放入 `features/`，独立小型构件放入类型分桶（`services/`、`utils/`、`components/`、`hooks/`）；详见[命名规范 §4.10](./naming-conventions.md)。多窗口生命周期由 `WindowManager` 统一管理。

| 层级 | 目录 | 允许依赖 |
| --- | --- | --- |
| 主进程 | `src/main/` | `src/shared/`、workspace 包、Node/Electron |
| 预加载脚本 | `src/preload/` | `src/shared/`、沙箱允许的 `electron` API |
| 渲染进程 | `src/renderer/` | `src/shared/`、`@cherrystudio/ui`、preload 桥接 |
| 共享原语层 | `src/shared/` | 仅纯工具库（零 `main`/`renderer` 导入） |

## 不变量

- `INV-ARCHITECTURE-01` — 主进程与预加载脚本绝不导入渲染进程代码（`@renderer/**`），`src/shared/` 严格保持跨进程原语定位且不依赖 `main` 或 `renderer` 应用代码。（执行保障：`scripts/lint/import-boundaries.mjs`）
- `INV-ARCHITECTURE-02` — 渲染进程分层禁止共享分桶（`components/`、`hooks/`、`services/`、`utils/`）反向导入 `pages/`，隔离同级页面域，并限制外部调用方仅通过主题服务目录的 `index.ts` barrel 导入。（执行保障：`scripts/lint/import-boundaries.mjs`）
- `INV-ARCHITECTURE-03` — 构建后的沙箱预加载产物仅加载 Chromium 沙箱允许的模块（`electron`），绝不拉入未打包的 Node 或主进程内部模块。（执行保障：`scripts/__tests__/preload-sandbox.test.ts`）
- `INV-ARCHITECTURE-04` — 各进程的文件、目录、barrel 与导入布局必须符合仓库命名与模块边界 lint 门禁。（执行保障：`scripts/lint/naming.mjs`、`scripts/lint/barrel.mjs`、`scripts/lint/__tests__/import-layout.test.ts`）
- `INV-ARCHITECTURE-05` — 宿主与插件包之间维持严格隔离边界，防止插件绕过 peer dependencies 或侵入宿主私有内部实现。（执行保障：`scripts/lint/__tests__/plugin-isolation-boundary.test.ts`、`scripts/lint/plugin-contract.mjs`）

## 已废弃与反模式

- **禁止跨进程泄漏**：绝不在 `src/main/` 或 `src/preload/` 中导入 `@renderer/**`，绝不将仅单进程使用的类型或工具放入 `src/shared/`。
- **禁止跨页面耦合或深层导入服务内部**：绝不在同级 `src/renderer/pages/<page>/` 之间互相导入，也绝不绕过 `src/renderer/services/<topic>/index.ts` barrel。
- **禁止私建临时 IPC 通道**：SQLite CRUD 走 DataApi，用户设置走 Preference，临时/共享态走 Cache，命令式调用走 IpcApi。
- **禁止误用生命周期容器或依赖打包分类**：无状态服务不注册进 IoC 容器，主进程依赖遵循 `AGENTS.md` 中的打包规则（`devDependencies` 与原生 `dependencies`）。

## 文档地图

| 领域 | 参考文档 |
| --- | --- |
| 主进程目录职责与依赖规则 | [主进程架构](./main-process.md) |
| 渲染进程目录分层与依赖规则 | [渲染进程架构](./renderer.md) |
| 跨进程原语层（`@shared`） | [共享层架构](./shared-layer.md) |
| 命名规范（文件、目录、标识符） | [命名规范](./naming-conventions.md) |
| 独立工具进程（崩溃隔离、生命周期、入口构建） | [Utility Process 架构](./utility-process.md) |
| 数据系统（BootConfig / Cache / Preference / DataApi） | [数据系统参考](../data/README.md) |
| 命令 IPC（`IpcApi`） | [IPC 参考](../ipc/README.md) |
| 服务生命周期（IoC、分阶段启动） | [生命周期参考](../lifecycle/README.md) |
| 窗口管理（多窗口、池化复用） | [Window Manager 参考](../window-manager/README.md) |
| 调度器与后台任务 | [任务与调度器参考](../job-and-scheduler/README.md) |
| AI 子系统 | [AI 参考](../ai/README.md) |
| 路径注册表 | [paths/README](../../../../src/main/core/paths/README.md) |
