# Agent Note: 插件缓存、类型安全事件与查询刷新架构

Status: proposed

[English](2026-12-25-plugin-cache-events-query.md) | 中文

## Problem

插件的数据新鲜度和跨 slot 一致性目前按界面分散实现：

1. GitHub 各个 UI slot 各自 fetch、各自维护本地 state、cache TTL 和手动刷新路径，导致同一 PR 状态在 sidebar badge、summary、header 和右面板之间可能不一致。
2. 插件持久化分散在 renderer 和 main 两套独立生命周期的 cache 中；可丢弃的远程结果可能进入 `persistCache`，而全局单一 JSON bucket 会让一个插件的写入影响所有插件。
3. 事件 payload 没有运行期 schema 校验，跨窗口刷新依赖零散的 renderer 事件；没有 webhook 时，外部 GitHub 变化只能靠手动刷新或每个组件自己的 timer 发现。
4. 第三方插件代码不受仓库 lint/TypeScript 约束；宿主必须在运行期强制能力边界、payload 合法性、资源限制和生命周期围栏。

## Proposal

### 1. 分层插件数据架构

- 权威持久数据继续放 `ctx.storage`（SQLite、revision、实体关联）。
- 向插件 UI 暴露按插件隔离的跨窗口内存缓存 `useSharedCache`。
- `usePersistCache` 与 `ctx.persistCache` 改为按插件隔离：独立 localStorage key/文件、单一 per-plugin 磁盘安全上限、旧 UI 数据迁移，不再使用全局共享 bucket。
- 提供统一 server cache 原语 `ctx.cache.namespace`，统一 memory + 可选 disposable disk persistence、TTL、single-flight、force 刷新顺序、epoch fencing 与前缀失效。

### 2. Schema 驱动的语义事件

- 通过 `defineEvents(pluginId, definitions)` 定义事件，每个事件携带 Standard Schema 和 visibility。
- 生成不可伪造的 typed token；emit/subscribe payload 类型由 schema 推导，并使用 `NoInfer` 防止 handler 放宽 token payload 类型。
- 发送和接收端都做运行期 payload 校验；拒绝不可序列化、循环引用和超深嵌套 payload。
- 事件可携带 envelope 元数据：`eventId`、`occurredAt`、`source`（`mutation | poll | webhook | manual`）、`version`。
- 保持旧 `defineEvent<TPayload>` 兼容。

### 3. 事件驱动刷新、轻量轮询与未来 webhook

- 事件表示语义事实；轮询和 webhook 是可互换的事件生产者，更新 server cache 后发出同一组领域事件。
- 没有 webhook 时，由 renderer query coordinator 按资源做轻量轮询：jitter、错误/限流退避、页面隐藏暂停、focus/online 重验证、终态停止。
- 未来 webhook ingress 验签、按 deliveryId 去重、schema 校验、更新 `ctx.cache` 并发出同一组领域事件；webhook 健康时轮询降为低频心跳。
- 不引入 tag invalidation 注册表；订阅方根据语义事件决定 invalidate/refetch。

### 4. 统一 Renderer 查询协调器

- 每个插件/窗口一个 query store/coordinator：共享 query key、single-flight、事件订阅、轮询策略、手动刷新、abort 和插件 generation fence。
- slot 只消费 query 投影，不允许 slot 内直接 fetch、用 `useState` 当真源、`setInterval` 或直接 `force: true` RPC。
- 将 GitHub sidebar badge、summary、header、右面板和 inbox 迁移到共享 session/PR query；右面板刷新触发统一刷新路径。

### 5. 第三方约束

- SDK 消费方通过类型/schema 推导获得编译期约束。
- 通过 `plugin-cli`/manifest/市场校验第三方构建（事件声明、权限、import 边界）。
- 宿主运行期强制：能力隔离、schema 校验、per-plugin 配额/限流、事件 visibility/token 校验、webhook 鉴权、generation fence、disable/clear/uninstall 时取消与清理，以及不可信插件 UI 的隔离执行。

## Alternatives considered

- 基于 tag 的 cache invalidation：过于机械且对当前插件生态抽象过度，不采用。
- 每个 slot 自己轮询/定时器：会重复请求远端并导致 slot 状态分叉，不采用。
- 将远程缓存结果放进 `ctx.storage` 或 `persistCache`：远程响应可重建，应使用带 TTL 与 single-flight 的 disposable cache 原语。
- 立即把轮询放进 Main：暂缓；renderer coordinator + server cache single-flight 初始更简单，多窗口流量需要时再引入 server-side watch lease。

## Acceptance criteria

- AC1 — 插件 shared cache 对外暴露，persist cache 按插件隔离并有磁盘安全上限和旧 UI 数据迁移（verification: unit）。
- AC2 — `ctx.cache.namespace` 提供 memory/persist 两层、TTL、single-flight、force 顺序、epoch/前缀失效，GitHub server 的所有 cache namespace 都使用它（verification: unit）。
- AC3 — `defineEvents` token 编译期由 schema 推导、运行期在发送和接收端校验，envelope 元数据兼容 mutation/poll/webhook 来源（verification: unit）。
- AC4 — Renderer query coordinator 提供共享 query key、事件驱动刷新、带 jitter/退避/可见性/focus/手动刷新的轻量轮询，以及生命周期取消（verification: renderer）。
- AC5 — GitHub sidebar badge、summary、header、右面板和 inbox 都使用统一 query store；外部 PR 变化在轮询策略内自动出现，不再有 slot 内重复 fetch/cache/timer（verification: renderer）。
- AC6 — 第三方约束通过运行期能力隔离、schema 校验、配额/限流、生命周期 fence 与文档化的构建期检查落实（verification: unit）。

## Risks

- 轮询间隔过于激进会放大 GitHub rate limit；通过分资源分级、jitter、退避、隐藏暂停和 server single-flight 缓解。
- 事件投递是 best-effort 且可能乱序；query 刷新应把事件作为失效提示，或用 version/fingerprint 保护乐观 patch。
- 迁移 5 个 GitHub slot 期间可能出现暂时状态分叉；先落平台层，验证统一 query 行为前保留旧路径。
- 第三方运行期约束增加宿主复杂度；限制和校验应集中在 plugin host，而不是每个插件重复实现。
