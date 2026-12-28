---
description: 生命周期与应用编排领域契约 — IoC 容器归属权、分阶段启动模型、退出与关闭不变量、反模式与导航
sources:
  - src/main/core/lifecycle
  - src/main/core/application
---

# 生命周期与应用参考

[English](README.md) | 中文

本文是 Cherry Studio 主进程服务生命周期与应用编排的领域契约，涵盖 IoC 单例管理、分阶段启动、条件激活、退出守卫与有界关闭流程。

## 归属权与防腐边界

- **应用编排器（`@ref src/main/core/application/Application.ts#Application`）**：主进程启动编排、路径注册表访问（`application.getPath`）、退出守卫（`registerQuitGuard`）、操作系统终止信号（`SIGINT`/`SIGTERM`）、Electron 退出事件（`before-quit`、`will-quit`、`window-all-closed`）以及优雅关闭的唯一权威。
- **IoC 容器与注册表（`@ref src/main/core/lifecycle/ServiceContainer.ts#ServiceContainer`、`src/main/core/application/serviceRegistry.ts`）**：负责所有生命周期服务的强类型单例注册，并通过 `application.get('<ServiceName>')` 解析实例。
- **生命周期引擎（`@ref src/main/core/lifecycle/LifecycleManager.ts#LifecycleManager`、`DependencyResolver`）**：负责分阶段启动（`BeforeReady` → `Background` → `WhenReady`）、同阶段拓扑依赖解析、暂停/恢复、`Activatable` 开关以及带超时上限的逆序销毁（`TeardownSummary`）。
- **生命周期服务与直接导出单例边界**：持有长生命周期资源（连接、定时器、服务器、子进程）或持久副作用（监听器、快捷键、订阅）的服务纳入生命周期容器；无状态或方法级作用域服务采用直接导出单例（`export const x = new X()`）。

## 领域模型

单个服务的销毁结局封闭为三种经编译期校验的状态（`@ref src/main/core/lifecycle/types.ts#TeardownOutcome`）：

```ts type-equiv from="src/main/core/lifecycle/types.ts#TeardownOutcome"
type ServiceTeardownOutcome = 'completed' | 'timed_out' | 'failed'
```

- **启动阶段与状态机**：服务注册在 `BeforeReady`、`Background`（即发即忘）或 `WhenReady`（默认）阶段，按 `Created → Initializing → Ready ⇄ Paused → Stopping → Stopped → Destroyed` 演进。`Activatable` 与 `LifecycleState` 正交（`Ready` 服务切换 `isActivated` 时不离开 `Ready` 状态）。
- **跨阶段顺序保障**：`BeforeReady` 必然在任意 `WhenReady` 服务启动前完成，因此 `WhenReady` 服务绝不需要对 `BeforeReady` 服务（`PreferenceService`、`DbService`、`CacheService`、`DataApiService`）声明 `@DependsOn`。`@DependsOn` 仅用于同阶段依赖。

| 维度 | 生命周期服务 | 直接导出单例 |
| --- | --- | --- |
| 示例 | `DbService`、`CacheService`、`MainWindowService` | `regionService`、`MessageRepository` |
| 长生命周期资源 / 持久副作用 | 有 | 无（或请求级作用域） |
| `onInit` / `onStop` | 有实际清理/初始化逻辑 | 为空实现 |
| 实现模式 | `@Injectable` + `application.get()` | `export const x = new X()` |

## 不变量

- `INV-LIFECYCLE-01` — `BeforeReady` 服务必然在任意 `WhenReady` 服务启动前完成初始化，且 `@DependsOn` 按拓扑顺序解析同阶段依赖图并以 `CircularDependencyError` 拒绝循环依赖。（执行保障：`src/main/core/lifecycle/__tests__/LifecycleManager.test.ts`、`src/main/core/lifecycle/__tests__/DependencyResolver.test.ts`）
- `INV-LIFECYCLE-02` — 所有应用退出处理（`app.quit`、`app.exit`、`app.relaunch`、`before-quit`、`will-quit`、`window-all-closed`、`SIGINT`/`SIGTERM`）均集中归口于 `Application.ts`，并受有序退出守卫门控。（执行保障：`scripts/lint/lifecycle.mjs`、`src/main/core/application/__tests__/Application.quitGuards.test.ts`）
- `INV-LIFECYCLE-03` — 服务销毁（`stopAll` / `destroyAll`）在单服务超时上限约束下按逆依赖顺序执行，记录 `TeardownOutcome`，且仅在结果为 `completed` 时派发 stopped/destroyed 事件。（执行保障：`src/main/core/lifecycle/__tests__/LifecycleManager.test.ts`、`src/main/core/application/__tests__/Application.shutdown.test.ts`）
- `INV-LIFECYCLE-04` — 激活态（`Activatable`）与 `LifecycleState` 保持正交，并在 `_doStop()` 与 `_doDestroy()` 期间自动去激活。（执行保障：`src/main/core/lifecycle/__tests__/Activatable.test.ts`、`src/main/core/lifecycle/__tests__/BaseService.test.ts`）
- `INV-LIFECYCLE-05` — 通过 `application.get()` 的容器解析仅在启动注册开始后（在 `onInit()` 或运行时方法内）解析已注册的生命周期服务，绝不在模块顶层调用。（执行保障：`src/main/core/lifecycle/__tests__/ServiceContainer.test.ts`、`src/main/core/application/__tests__/Application.bootstrap.test.ts`）

## 已废弃与反模式

- **禁止在 `Application.ts` 之外直接调用退出 API**：绝不在功能模块或服务中直接调用 `app.quit()`、`app.exit()`、`app.relaunch()`，或自行监听 `before-quit`/`SIGINT`/`SIGTERM`。
- **禁止在模块顶层调用 `application.get()`**：模块加载早于引导注册，必须在 `onInit()` 或实例方法内部解析服务。
- **禁止无必要的生命周期包装或手写 `getInstance()`**：无状态服务（`ExportService`、各类 Repository）保持直接导出单例；`@Injectable` 服务的单例身份由容器统一托管。
- **禁止冗余的跨阶段 `@DependsOn`**：绝不在 `WhenReady` 服务的 `@DependsOn` 中声明 `BeforeReady` 服务（`PreferenceService`、`DbService`、`CacheService`、`DataApiService`）。

## 文档地图

| 文档 | 覆盖范围 |
| --- | --- |
| [生命周期总览](./lifecycle-overview.md) | 启动阶段、钩子、状态、事件、并行初始化与[依赖规则](./lifecycle-overview.md#dependency-rules) |
| [应用总览](./application-overview.md) | 启动/关闭编排、`serviceRegistry.ts`、退出守卫与运行时控制 |
| [生命周期用法](./lifecycle-usage.md) | 装饰器、错误处理、条件激活（`Activatable`）与暂停/恢复 |
| [生命周期决策指南](./lifecycle-decision-guide.md) | 完整决策框架、示例、条件表与[常见错误](./lifecycle-decision-guide.md#common-mistakes) |
| [生命周期迁移指南](./lifecycle-migration-guide.md) | 将旧式单例/服务模式迁移至生命周期服务 |
| [测试 Mocks — 作用域](../../../../tests/__mocks__/README.md#scope) | 哪些生命周期服务使用全局 mock，哪些使用局部 stub（[测试其他生命周期服务](../../../../tests/__mocks__/README.md#testing-other-lifecycle-services)） |
