# Agent Note: 官方插件共用一个 WebView 入口

Status: implemented

[English](2026-12-30-official-plugin-page-entry.md) | 中文

## 问题

GitHub 的评审详情和议题列表是同一应用的两个视图。按目的地命名 HTML 文件，会让插件为每个视图重复打包同一份文档。

## 当前行为与证据

在 `24a788d24aa3` 上，全新构建 GitHub 插件会为 `create`、`detail`、`inbox` 和 `issues` 各生成一份完全相同的 16,278 字节文件。[页面](https://github.com/CherryHQ/cherry-studio/blob/24a788d24aa3/plugins/github/src/page.html)已经根据模型中的 `route` 切换视图。[声明收敛决策](2026-12-29-plugin-contribution-declarations.md)合并了清单，但仍按路由选择文件。

## 限界上下文与领域模型

入口是签名包内的一份 HTML 文档。展示位置是用户可以打开页面的地方。路由是插件在文档内定义的目的地。每次打开都使用独立的访客页面和请求生命周期。

## 所有权与边界

打包契约决定入口路径。服务端通过启动项、固定的顶部操作或已绑定的动作指定目的地。宿主按[界面契约](../architecture/2026-12-27-plugin-ui-surfaces.md)控制页面打开和通信。插件负责解释目的地。

## 不变量

1. 文档本身不授予展示位置或命令权限。没有页面展示位置的插件无需 HTML。
2. 只有声明的启动项、带面板的固定顶部操作或有效的当前选择才能打开视图。路由不能选择文件。
3. 页面模型、审批和撤销仍受调用方与激活代次约束。

## 生命周期、失败与恢复

```mermaid
flowchart LR
    A[Verified apps/index.html] --> C{Page placement?}
    S[Server setup] --> C
    C -->|Missing required HTML| F[Discard candidate]
    C -->|Valid| P[Publish]
    P --> D{Bound destination?}
    D -->|No| R[Reject open]
    D -->|Yes| W[Isolated WebView]
    W --> M[Plugin renders the requested view]
    M -->|Unhandled React render error| X[Host closes the guest and retires approvals]
    X -->|User retries| D
```

候选版本提供面板或启动项却缺少入口时，在公开任何贡献前拒绝该版本。修正后的包可以重试。过期的选择不能回退到启动项。

## 可证伪假设与重新评估条件

如果同一官方插件的不同视图需要各自的文档安全策略，再评估单入口约束。单纯增加路由不需要拆分文档。

## 考虑过的替代方案

共用路由表仍会重复打包 HTML。按路由找不到文件时回退到默认页会掩盖打包错误，还要保留两种解析方式。

## 决策

[构建脚本](../../../../plugins/github/vite.config.ts)生成 `com.cherryai.studio/apps/index.html`。声明面板或启动项时，[激活流程](../../../../src/main/services/plugins/SurfacePublication.ts)要求包内存在这份文档。即使初始化代码捕获异常，注册表仍会记录注册失败。[服务端](../../../../plugins/github/src/server/surfaces.tsx)通过入口或已绑定的动作提供 `route`。宿主把目的地传给 `readPage` 和访客页面的模型。只有插件决定显示哪些数据和视图。

宿主与 WebView 各有独立的 React 树。构建 React 页面时，CLI 在 WebView 内用 [SDK 错误边界](../../../../packages/plugin-sdk/src/page/react.ts)包住默认导出的组件。渲染异常未被页面捕获时，错误边界调用 `window.close()` 请求关闭。[宿主](../../../../src/renderer/components/plugins/PluginPage.tsx)立即撤销待处理的审批，显示**重试**。只有用户点击重试，宿主才会为原目的地新建页面，且不会重放命令。仅保存在故障页面内的状态会丢失。读取模型失败时仍可在原页面重试。

## 兼容性与迁移

首发前的官方包需改为单文档并重新构建，删除 `SurfaceDeclaration.routes`。宿主拒绝按路由命名的 HTML 和旧路由表。社区包检查和插槽 ID 规则保持不变，Worker 校验遵循[插槽 Worker 契约](../architecture/2026-12-27-plugin-slot-web-worker.md)。

## 影响

新增视图无需改变包布局。宿主无法得知插件支持哪些内部目的地，服务端必须在读取数据前拒绝未知目的地。

## 验证

- AC1 — [CLI 构建测试](../../../../packages/plugin-cli/tests/vite.test.ts)检查自包含的单页产物，并拒绝未解析的资源。测试还会在打包后的 React 页面中触发渲染异常。`PluginPage.test.tsx` 验证迟到的审批结果会失效，用户可手动恢复页面。打包和社区测试会拒绝额外的官方 HTML，同时允许具名的社区页面。
- AC2 — `SurfacePublication.test.ts` 和 `PluginSurfaceSlots.test.tsx` 覆盖独立展示位置、缺少文档、启动项不匹配、过期选择和旧路由表。`PluginManagerService.test.ts` 确认初始化时即使捕获入口缺失异常，也无法发布先前注册的 MCP 服务。
- AC3 — 在 macOS arm64 上，`trial.sh --verify` 打开收件箱、议题、评审和创建视图，确认创建后经历崩溃和重启也只执行一次。`trial.sh --updates` 拒绝旧点击，两个窗口先后显示 1.1.0 和 1.3.0，重启后使用 1.4.0 打开 PR 17。GitHub 提供方测试确认即使评审目标有效，也会拒绝未知目的地。
