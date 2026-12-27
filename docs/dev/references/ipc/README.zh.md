---
description: IpcApi 领域契约 — 命令式 IPC 归属权、路由/事件命名、安全与路由不变量、反模式与导航
sources:
  - src/main/ipc
  - src/shared/ipc
---

# IpcApi 参考

[English](README.md) | 中文

**IpcApi** 是 Cherry Studio 统一的强类型 RPC-over-IPC 通道，承载从渲染进程发往主进程的命令式能力调用以及强类型主进程→渲染进程事件。它是与 BootConfig、Cache、Preference、DataApi 并列的**第五个子系统**，承接窗口、系统、Shell、通知、外部服务与文件等命令调用，绝不吞并 CRUD 或状态层。

> **迁移状态：**框架本体与大多数业务域已上线。`src/shared/IpcChannel.ts` 中仍保留 DataApi/Preference/Cache 传输通道、尚未退场的遗留通道（app、backup、file、Copilot 及小型域），以及刻意豁免的 `Tab_MoveWindow` 与 Python 反向 RPC 通道。

## 归属权与防腐边界

- **主进程协调器（`@ref src/main/ipc/IpcApiService.ts#IpcApiService`）**：`BeforeReady` 生命周期服务，负责注册 `IpcApi_Request`（`ipc-api:request`）处理器、执行发送方信任门控（`validateSender`）、封装结构化 `IpcResult` 信封，并通过 `IpcApi_Event`（`ipc-api:event`）提供 `broadcast`/`send`。
- **路由器（`@ref src/main/ipc/IpcRouter.ts#IpcRouter`）**：负责自身属性路由查找、Zod 入参解析以及携带 `IpcContext`（`{ senderId }`）的处理器分发。
- **可审计暴露面（`src/shared/ipc/schemas/ipcSchemas.ts`、`src/main/ipc/handlers/ipcHandlers.ts`）**：编译期穷尽校验的唯一真源，将 `ipcRequestSchemas`（`IpcRoute`）映射到 `ipcHandlers`（`IpcHandlersFor`），并声明纯类型 `IpcEventSchemas`（`IpcEventName`）。
- **预加载与渲染进程门面（`src/preload/ipc.ts`、`src/renderer/ipc/index.ts`、`src/renderer/ipc/useIpcOn.ts`）**：通用预加载转发器（`window.api.ipcApi`），配套渲染进程强类型 `ipcApi.request` 门面与 `useIpcOn` Hook。

| 需求 | 归属子系统 | API |
| --- | --- | --- |
| 读写 SQLite 业务数据 | DataApi | `useQuery` / `useMutation` |
| 用户设置（跨窗口同步） | Preference | `usePreference` |
| 可丢失/共享临时状态 | Cache | `useCache` / `useSharedCache` / `usePersistCache` |
| 生命周期前启动配置 | BootConfig | `usePreference('BootConfig.*')` |
| 发往主进程的命令式调用 | **IpcApi** | `ipcApi.request` / `useIpcOn` |

## 领域模型

每次请求跨越 IPC 边界都解析为 `@ref src/shared/ipc/errors/IpcError.ts#IpcResult`（`{ ok: true, data }` 或 `{ ok: false, error }`），确保结构化 `@ref src/shared/ipc/errors/IpcError.ts#IpcError` 元数据（`code`、`data`、`reportingHandled`）完整穿越 Electron `invoke` 边界。框架错误码（`ROUTE_NOT_FOUND`、`VALIDATION_FAILED`、`FORBIDDEN_SENDER`、`INTERNAL`）定义在 `IpcErrorCode`；业务错误码分域存放在 `src/shared/ipc/errors/<domain>.ts` 中，不设聚合 barrel。

| 概念 | 标识符 / 位置 |
| --- | --- |
| 通道名称 | `IpcApi_Request`（`ipc-api:request`） / `IpcApi_Event`（`ipc-api:event`） |
| 路由与事件命名 | 点分 `snake_case`，层级 ≥ 2（`resource.verb`，如 `file.read_doc`）；载荷字段保持 `camelCase` |
| 路由定义与类型 | `src/shared/ipc/define.ts`（`defineRoute`、`RouteDef`）、`src/shared/ipc/types.ts`（`InputFor`、`OutputFor`、`EventPayload`、`IpcContext`、`WindowId`） |
| 发送方信任门控 | `src/main/core/security/validateSender.ts`（`validateSender`、`isAppRendererUrl`） |
| 渲染进程门面与桥接 | `window.api.ipcApi`（`{ request, on }`）、`ipcApi.request(...)`、`useIpcOn(...)` |

## 不变量

- `INV-IPC-01` — 每个 `IpcApi_Request` 在路由前必须通过 `validateSender` 校验；不受信任的 frame、webview、外部 URL 与应用根目录外的 `file://` 来源一律以 `FORBIDDEN_SENDER` 拒绝。（执行保障：`src/main/core/security/__tests__/validateSender.test.ts`、`src/main/ipc/__tests__/IpcApiService.test.ts`）
- `INV-IPC-02` — `IpcRouter` 使用自身属性检查查找路由并在调用处理器前通过 Zod 校验入参，未知键或原型链继承键（`__proto__`、`constructor`）以 `ROUTE_NOT_FOUND` 拒绝，非法载荷以 `VALIDATION_FAILED` 拒绝。（执行保障：`src/main/ipc/__tests__/IpcRouter.test.ts`）
- `INV-IPC-03` — `IpcApiService` 始终通过结构化 `IpcResult<T>` 信封返回结果而绝不直接向 `ipcMain.handle` 抛异常，确保 `IpcError` 的 `code`、`data` 与 `reportingHandled` 经结构化克隆后不丢失。（执行保障：`src/main/ipc/__tests__/IpcApiService.test.ts`）
- `INV-IPC-04` — `src/shared/ipc/schemas/` 下所有 IpcApi 路由键与事件键必须遵守至少两段的小写点分 `snake_case` 命名规范（`namespace.verb`）。（执行保障：`scripts/lint/data-schema-key.mjs`）
- `INV-IPC-05` — `src/main/ipc/handlers/ipcHandlers.ts` 中的全局 `ipcHandlers` 映射与 `ipcRequestSchemas`（`IpcHandlersFor`）在编译期穷尽对齐，防止出现未实现路由或未声明处理器的暴露。（执行保障：`src/main/ipc/handlers/ipcHandlers.ts`、`src/shared/ipc/types.ts`）

## 已废弃与反模式

- **禁止新增裸 `ipcMain.handle` 或手写预加载包装**：新增与迁移能力统一纳入 `ipcRequestSchemas` + `ipcHandlers`；除显式豁免外禁止渲染进程→主进程单向 `ipcRenderer.send`。
- **禁止吞并 DataApi / Preference / Cache**：同处 `BeforeReady` 阶段不等于职责相同——SQLite CRUD 留在 DataApi，用户设置留在 Preference，临时/共享状态留在 Cache。
- **禁止向 `ipcMain.handle` 直接抛错或新建 `errors/` 聚合 barrel**：业务失败一律通过 `IpcError` 封装为 `IpcResult`，并直接按域导入 `src/shared/ipc/errors/<domain>.ts`。
- **禁止无自身属性保护的 `schemas[route]` 查找或 camelCase 路由名**：原型链键绝不能穿透路由查找，路由与事件键必须保持点分 `snake_case`。

## 文档地图

| 文档 | 覆盖范围 |
| --- | --- |
| [IpcApi 总览](./ipc-overview.md) | 范式划分（RPC vs REST）、暴露面收敛、方向速查表、信任边界、`IpcContext`、错误模型与安全机制 |
| [IpcApi 用法](./ipc-usage.md) | 新增请求（schema + 处理器）与事件（`broadcast`/`send` + `useIpcOn`），含三进程端到端示例 |
| [IpcApi Schema 指南](./ipc-schema-guide.md) | 路由/事件命名、`*RequestSchemas`/`*EventSchemas`、`IpcRoute`/`IpcEventName` 与 lint 键校验 |
| [IpcApi 迁移指南](./ipc-migration-guide.md) | 按域归拢遗留 `ipcMain.handle`/preload、`send` 清单、豁免条件与暴露面审计 |
| [数据系统参考](../data/README.md) | 与 BootConfig、Cache、Preference 及 DataApi 的职责边界 |
| [架构参考](../architecture/README.md) | 跨进程分层与预加载信任边界 |
