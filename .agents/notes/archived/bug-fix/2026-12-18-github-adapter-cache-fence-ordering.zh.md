# Agent Note: GitHub 插件适配器中按序号排序的缓存与身份栅栏

Status: implemented

[English](2026-12-18-github-adapter-cache-fence-ordering.md) | 中文

## 问题

[GitHub CLI 适配器](../../../../plugins/github/src/server/githubAdapter.ts)在多个命名空间中同时维护内存缓存、持久化仓库列表快照以及按主机划分的登录身份状态。若在 loader 内未经按序号排序的栅栏约束即执行账号切换失效或持久化写入，会引发四类跨账号脏数据问题：账号切换会清掉触发请求自身刚写入的内存缓存；旧的在途响应会覆盖更新的持久化快照，或在鉴权失败时误清更新会话的缓存；将 PR 详情的身份识别推迟到检查分页之后，会在后续分页失败时漏清旧账号缓存，或在冷启动时与跨命名空间刷新产生竞态；而旧的账号切换响应触发全量缓存失效时，还会提前作废更新的并发刷新请求。

## 决策

所有托管缓存命名空间读取、鉴权状态探测和工作区状态查询共享同一个适配器级单调递增序号（`globalFlightSeq`），`lastAuthIdentityByHost` 同时记录归一化身份和确立该身份的序号（持久化快照冷启动回填使用序号 `0`）。

- 由账号变化触发的失效（`invalidateCachesBefore(sourceSeq)`）会清空内存缓存条目和持久化仓库快照，同时保持当前缓存 epoch 不变，仅作废 `seq < sourceSeq` 的较旧在途请求，确保较旧的账号切换响应不会撤销更新的并发刷新。
- 显式写操作（`invalidateCaches()`）与外部 `memoryCache.clear()` 仍无条件作废所有在途请求。
- 缓存提交回调（`onCommit`）和错误回调（`onError`）在飞行栅栏内先于内存与持久化写入执行；当旧飞行观测到与更新序号不同的身份时，会立即自我失效并跳过所有缓存、节点及持久化副作用。
- `getRepoPullRequestDetail` 在解析第一页响应后、等待检查上下文分页之前即在当前飞行守卫下同步初始 `viewer.login`，同时保留最终详情与 `prNodeCache` 写入在提交时的栅栏保护。

## 考虑过的替代方案

- 在每次账号切换时直接调用全量 `invalidateCaches()` 的方案被否决，因为轮转 epoch 并作废全部在途请求会破坏并发收敛性，导致较旧的账号切换请求先返回时误杀更新的强制刷新。
- 将 `getRepoPullRequestDetail` 的身份同步推迟到所有检查分页完成之后的方案被否决，因为第二页检查失败时会保留上一个账号的内存和持久化仓库列表，且冷启动期间跨命名空间的插入刷新仍可能被覆盖。
- 在冷启动首次观测到身份时无条件作废所有较旧飞行的方案被否决，因为同一账号在启动阶段并发发起的各命名空间读取应当继续落入各自缓存；仅拒绝身份与更新记录不一致的较旧飞行，既能保留同账号并发缓存，又能阻断跨账号泄漏。

## 影响

`repoListCache`、`prInboxCache`、`prDetailCache`、`issueListCache`、`prNodeCache`、`authStatusCache`、`workspaceInFlight` 以及持久化仓库快照在并发账号切换、登出和多页检查加载下均会收敛到最新发起的请求。后续新增的带 viewer 身份的适配器命名空间必须通过 `ManagedCacheNamespace` 与 `flight.syncAuthIdentity` 接入，避免在 loader 中直接执行无作用域限制的缓存失效。

## 验证

- Regression — `pnpm exec vitest run plugins/github/`：覆盖账号切换后新内存缓存保留、旧持久化写入与鉴权错误清理栅栏、冷启动登出竞态、账号切换后 PR 检查分页失败即时清理旧账号缓存、冷启动 PR 详情分页与跨命名空间仓库刷新竞态，以及从已回填身份出发重叠强制刷新按请求顺序收敛的场景。
