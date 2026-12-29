---
description: WindowManager 领域契约 — 归属权、生命周期与配置模型、编译期不变量、反模式与导航
sources:
  - src/main/core/window
---

# WindowManager 参考

[English](README.md) | 中文

`WindowManager` 是负责创建、跟踪、预热与复用 Electron `BrowserWindow` 实例的生命周期服务，支持 `default`、`singleton` 与 `pooled` 三种生命周期模式，并统一管理导航守卫、位置尺寸持久化、IPC 广播以及声明式行为/怪癖分层配置。

## 归属权与防腐边界

- **窗口生命周期与池化（`@ref src/main/core/window/WindowManager.ts#WindowManager`）**：`open()`、`close()`、窗口池预热/回收/挂起、`will-navigate` / `will-frame-navigate` 安全守卫、位置尺寸持久化（`window.bounds` 持久化缓存）以及定向 `window.reused` IPC 投递的唯一权威。
- **行为控制器（`@ref src/main/core/window/behavior.ts#BehaviorController`，经由 `wm.behavior`）**：拥有需维护状态或由注册表推导参数的运行时行为设置器（`setHideOnBlur`、`setAlwaysOnTop`、`setMacShowInDockByType`、`hideMacDockWhileShown`）。WindowManager 刻意**不**抽象统一的 `pin` 概念。
- **声明式注册表（`src/main/core/window/windowRegistry.ts`）**：将按窗口类型声明的元数据严格划分为三层（`windowOptions`、`behavior`、`quirks`），并配套 `lifecycle`、`showMode`、`rememberBounds` 及 preload/sandbox 声明。
- **消费者边界**：业务服务仅调用 `open()` 与 `close()`，在 `onWindowCreated`/`onWindowCreatedByType` 中注入单实例初始化逻辑，在 `onWindowReleasedToPoolByType` 中清理会话状态，自行掌握构造后 `maximize()` 时机与 pin 语义组合，并在渲染进程通过 `useWindowInitData` 读取初始化数据。

## 领域模型

窗口生命周期与预热模式均为编译期封闭契约（`@ref src/main/core/window/types.ts#WindowLifecycleMode`、`@ref src/main/core/window/types.ts#WarmupMode`）：

```ts type-equiv from="src/main/core/window/types.ts#WindowLifecycleMode"
type ManagedWindowLifecycleMode = 'default' | 'singleton' | 'pooled'
```

```ts type-equiv from="src/main/core/window/types.ts#WarmupMode"
type ManagedWindowWarmupMode = 'eager' | 'lazy'
```

- **三层配置**：`windowOptions` 对应 Electron 构造参数；`behavior` 表达跨平台声明式行为；`quirks` 应用操作系统专用的方法槽位绕过。无论位于哪一层，仅在单一平台生效的字段一律带 `mac`/`win`/`linux` 前缀。
- **位置尺寸与默认大小划分**：`rememberBounds`（仅限 singleton）在上次所在显示器的工作区内保存并钳制几何尺寸；主窗口的默认初始尺寸（工作区 90%，上限 1440×900，下限 960×600）由 `MainWindowService` 通过 `OpenWindowArgs.configureOptions` 提供；`maximize()` 保持由消费者控制。
- **正交原语**：仅当 WM 必须维护状态或从注册表推导参数时才提供运行时设置器；按次变化的参数调用（如 `setVisibleOnAllWorkspaces`）保留在 `BrowserWindow` 上直接驱动。

## 不变量

- `INV-WINDOW-MANAGER-01` — `onWindowCreated` 在内容加载前针对每个物理 `BrowserWindow` 仅触发一次（池复用绝不重触发），而回收池化窗口时触发 `onWindowReleasedToPool` 而非 `onWindowDestroyed`。（执行保障：`src/main/core/window/__tests__/WindowManager.test.ts`）
- `INV-WINDOW-MANAGER-02` — 主框架 `will-navigate` 阻断非 http(s) 与跨源 URL，子框架 `will-frame-navigate` 默认失败关闭，仅放行由应用自身主框架发起的加载。（执行保障：`src/main/core/window/__tests__/WindowManager.test.ts`）
- `INV-WINDOW-MANAGER-03` — 每个启用 `behavior.visibleOnAllWorkspaces.visibleOnFullScreen` 的注册表条目都必须声明 `skipTransformProcessType: true`，防止 macOS 将应用转换为 UIElement 并隐藏 Dock 图标。（执行保障：`src/main/core/window/__tests__/windowRegistry.invariants.test.ts`）
- `INV-WINDOW-MANAGER-04` — 使用共享 `preload.js` 的窗口必须禁用 `sandbox`，而独立 preload（如使用 `databaseUpgrade.js` 的 `DatabaseUpgrade`）必须强制 `sandbox: true`。（执行保障：`src/main/core/window/__tests__/windowRegistry.invariants.test.ts`）
- `INV-WINDOW-MANAGER-05` — `rememberBounds` 仅适用于 singleton 窗口，恢复时将几何尺寸钳制在上次所在显示器的工作区内而不重置回主显示器，`maximize()` 留给消费者调用，且运行时关闭会立即清除已保存记录。（执行保障：`src/main/core/window/__tests__/windowBoundsTracker.test.ts`、`src/main/core/window/__tests__/WindowManager.test.ts`）
- `INV-WINDOW-MANAGER-06` — macOS 方法槽位怪癖（`macRestoreFocusOnHide`、`macClearHoverOnHide`、`reapplyAlwaysOnTop`）、失焦隐藏覆盖（在归还窗口池时重置）以及 Dock 可见性聚合均严格通过 `BehaviorController` 与 `quirks.ts` 执行，不引入统一的 `pin` 抽象。（执行保障：`src/main/core/window/__tests__/WindowManager.quirks.test.ts`、`src/main/core/window/__tests__/WindowManager.test.ts`）

## 已废弃与反模式

- **禁止在业务代码中调用 `wm.create()` / `wm.destroy()`**：始终使用 `open()` + `onWindowCreatedByType` 与 `close()`（关闭整个窗口池时使用 `suspendPool(type)`）。
- **禁止在 `wm.open()` 返回后绑定监听器**：复用的 singleton/pooled 窗口会累积重复监听器；单实例监听器必须在 `onWindowCreatedByType` 内绑定。
- **禁止池化会话状态泄漏到归还之后**：对于复用池，必须在 `onWindowReleasedToPoolByType` 中清理单窗口会话状态，不能仅在 `onWindowDestroyedByType` 中清理。
- **禁止对池化窗口设置 `paintWhenInitiallyHidden: false` 或手抄 Electron 联合类型**：请使用 `showMode: 'manual'` 或 `window.reused` 载荷，避免抑制 `ready-to-show`；内联 Electron 联合类型须通过 `Parameters<...>` 推导。

## 文档地图

| 文档 | 覆盖范围 |
| --- | --- |
| [配置分层、位置持久化与策略](./configuration-and-policies.md) | `windowOptions`/`behavior`/`quirks` 分层、`rememberBounds`、主窗口尺寸、正交 pin/设置器、Electron 边界行为、反模式表与源码地图 |
| [架构概览](./window-manager-overview.md) | 核心类型、三种生命周期模式与事件时序契约 |
| [使用指南](./window-manager-usage.md) | 快速上手、领域服务集成、消费者与内部 API 分层以及 `useWindowInitData` |
| [预热机制](./window-manager-warmup-mechanics.md) | 池化双轴预热状态机、singleton 变体、GC 定时器、挂起/恢复与 `window.reused` |
| [平台配置](./window-manager-platform.md) | 静态 `platformOverrides`、声明式 `behavior` 与操作系统 `quirks` |
| [API 参考](./window-manager-api-reference.md) | 打开/关闭、查询、广播、初始化数据、池管理、运行时设置器与事件完整方法表 |
| [迁移指南](./window-manager-migration-guide.md) | 将直接使用 `BrowserWindow` 迁移至 `WindowManager` |
| [渲染进程窗口规范](../../../../src/renderer/windows/README.md) | 渲染窗口入口约定（`entryPoint.tsx` + `XxxApp.tsx`） |
