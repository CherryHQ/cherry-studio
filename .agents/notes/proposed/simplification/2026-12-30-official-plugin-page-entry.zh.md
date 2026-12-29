# Agent Note: 官方插件共用一个 WebView 入口

Status: proposed

[English](2026-12-30-official-plugin-page-entry.md) | 中文

## 问题

GitHub 的评审详情和议题列表是同一应用的两个视图。按目的地命名 HTML 文件，会让插件为每个视图重复打包同一份文档。

## 当前行为与证据

在 `24a788d24aa3` 上，全新构建 GitHub 插件会为 `create`、`detail`、`inbox` 和 `issues` 各生成一份完全相同的 16,278 字节文件。[页面](../../../../plugins/github/src/page.html)已经根据模型中的 `route` 切换视图。[声明收敛决策](../../implemented/simplification/2026-12-29-plugin-contribution-declarations.md)合并了清单，但仍按路由选择文件。

## 限界上下文与领域模型

入口是签名包内的一份 HTML 文档。展示位置是用户可以打开页面的地方。路由是插件在文档内定义的目的地。每次打开都使用独立的访客页面和请求生命周期。

## 所有权与边界

打包契约决定入口路径。服务端通过启动项、固定的顶部操作或已绑定的动作指定目的地。宿主按[界面契约](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md)控制页面打开和通信。插件负责解释目的地。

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
```

候选版本提供面板或启动项却缺少入口时，在公开任何贡献前拒绝该版本。修正后的包可以重试。过期的选择不能回退到启动项。

## 可证伪假设与重新评估条件

如果同一官方插件的不同视图需要各自的文档安全策略，再评估单入口约束。单纯增加路由不需要拆分文档。

## 考虑过的替代方案

共用路由表仍会重复打包 HTML。按路由找不到文件时回退到默认页会掩盖打包错误，还要保留两种解析方式。

## 提案

采用可选的固定文件 `com.cherryai.studio/apps/index.html`。移除 `SurfaceDeclaration.routes` 和 GitHub 的构建列表。显式入口和动作继续用 `route` 传递目的地。只有插件决定显示哪个视图及其数据。

## 兼容性与迁移

首发前同步替换官方包布局和 SDK，拒绝按路由命名的文件和旧路由表。保留社区包检查、现有插槽 ID、Worker 授权和审批校验。

## 验收标准

- AC1 — GitHub 构建只包含一份与源码相同的 HTML。包含其他 HTML 路径的官方包被拒绝。社区预览仍接受已有资源。（验证：打包测试）
- AC2 — 缺少入口时，页面展示位置在发布前被拒绝。无页面贡献仍可用。未知启动项、过期选择和旧路由表均被拒绝。（验证：宿主和渲染进程测试）
- AC3 — 收件箱、议题、PR 详情和创建共用同一文档。签名更新和重启试跑加载已批准版本，旧选择不会复活。（验证：Electron 和插件测试）

## 风险

只有插件处理内部目的地时，才可能发现该目的地不受支持。用已安装的包逐一验证所有入口，由服务端拒绝未知目的地。
