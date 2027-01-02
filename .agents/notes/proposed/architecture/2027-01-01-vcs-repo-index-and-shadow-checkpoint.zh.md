# Agent Note: VCS 仓库索引、CLI 命令合并与隔离式 Shadow Checkpoint 存储

Status: proposed

[English](2027-01-01-vcs-repo-index-and-shadow-checkpoint.md) | 中文

## 问题

在同一项目的多个 linked Git worktree 中并发运行多个智能体会话时，Cherry Studio 官方 Git 插件（`plugins/vcs`）目前会暴露三处相互叠加的基础设施瓶颈：

1. **多 worktree CLI 风暴打满磁盘 I/O。** 一次普通的智能体轮次加上 Changes 面板刷新，会在 `readRepo`、`getStatus`、`changesReader`、`diffScopes`、`readDiffSummary`、`agentContext` 与 `turnSnapshots` 之间派生约 45–65 个 `git` 子进程。多条热路径在单次刷新中重复扫描未跟踪文件三次、将 `staleTime` 设为 `0`，且对共享同一个 `commonDir` 的兄弟 worktree 没有任何仓库级并发限制。
2. **退化的 Git 对象库拖慢所有操作，迫使智能体介入维护。** 高频 worktree 操作与拉取会不断累积大量无索引 packfile（生产实测中达到 16,542 个 `.pack` 文件且缺少 `multi-pack-index`），使每次 Git 对象查找退化为对大量 `.idx` 文件的扫描。由于 Cherry Studio 缺乏仓库级索引健康管理，智能体不得不自行排查磁盘 I/O 拥塞，甚至在兄弟 worktree 活跃时冒险对共享 `commonDir` 执行不安全的维护命令（如 `git gc --prune=now`）。
3. **按轮快照每次冷扫工作树并直接污染用户的 `.git/objects`。** 当前每个轮次边界都会新建一个一次性空 `GIT_INDEX_FILE`，执行 `read-tree HEAD` + `add -A` + `write-tree`（即便工作树完全干净也照跑不误），并将悬空的松散 blob 与 tree 对象直接写进 `<commonDir>/objects`。若在此基础上引入可回滚、需持久保留的 **Turn Git Checkpoint**，将成倍放大对象库膨胀、与用户 GC 冲突，并进一步恶化磁盘延迟。

仓库健康度、索引加速、CLI 并发调度与 Checkpoint 对象存储属于 `plugins/vcs` 按 `commonDir` 统一托管的基础设施职责，绝不应交由编码智能体维护。

## 当前行为与证据

基于 `origin/main`（`08d69bf46d5`）对 `plugins/vcs/src/server/` 进行实测与代码审计：

| 热路径 | 当前 CLI 进程数 | 源码中确认的瓶颈 |
| --- | --- | --- |
| `readRepo`（[repo.ts](../../../../plugins/vcs/src/server/repo.ts)） | 3 | 拆成 3 次独立的 `git rev-parse` 调用（`--show-toplevel`、`--git-dir`、`--git-common-dir`）；仅在 [vcsProvider.ts](../../../../plugins/vcs/src/server/vcsProvider.ts) 内局部缓存 2 秒，未与 [refs.ts](../../../../plugins/vcs/src/server/refs.ts)、[agentContext.ts](../../../../plugins/vcs/src/server/agentContext.ts) 和 [worktreeProvisioner.ts](../../../../plugins/vcs/src/server/worktreeProvisioner.ts) 共享。 |
| `getStatus`（[vcsProvider.ts](../../../../plugins/vcs/src/server/vcsProvider.ts)） | 11–18 | 叠加了 `readRepo`（3）、`symbolic-ref HEAD`（1）、`status --porcelain=v1 -z --untracked-files=all`（1，[status.ts](../../../../plugins/vcs/src/server/status.ts)）、`readTracking`（2）、`rev-parse HEAD`（1）、`readPushConfig`（5 次 `git config --get` 加 3–5 次回退的 `resolveDefaultBranchName`）以及 `readBranchFetchSource`（[worktreeProvisioner.ts](../../../../plugins/vcs/src/server/worktreeProvisioner.ts) 中 2 次 `git config --local --get`）。 |
| `changes.overview` + `diffScopes.scopes`（[changesReader.ts](../../../../plugins/vcs/src/server/changesReader.ts)、[diffScopes.ts](../../../../plugins/vcs/src/server/diffScopes.ts)、[diff.ts](../../../../plugins/vcs/src/server/diff.ts)） | 22–32 | `changesReader` 设置了 `staleTime: 0`；`diffScopes.scopes` 绕过缓存直接调用 `provider.getStatus`；未跟踪文件在单次刷新中被全盘扫描 **三次**（`git status`、`working` 的 `ls-files --others` 以及 `target` 的 `ls-files --others`）；即使 `mergeBase === headOid`，`working` 与 `target` 仍各自重扫一遍工作树；`resolveTargetBranch` 每次加载都重跑引用与远端检查。 |
| `turnSnapshots`（`before` + `after`）（[turnSnapshots.ts](../../../../plugins/vcs/src/server/turnSnapshots.ts)、[snapshot.ts](../../../../plugins/vcs/src/server/snapshot.ts)） | 19+ | `onTurnBefore` 仅为获取 `repo.root` 调用 `detectRepository`，连带触发 `listRemotes`（对每个远端执行 `git remote` + `remote get-url` + `config --local --get`，白白浪费 6+ 次调用）。每次 `captureTreeSnapshot` 派生 6 个进程（`status`、`rev-parse --verify HEAD`、`read-tree HEAD`、`add -A`、`write-tree`、以及结果未被使用的 `rev-parse HEAD`），即便 `changedPaths === 0` 也会用全新空索引冷扫全仓，并将松散对象写入 `<commonDir>/objects`。 |
| `listCheckoutRefs`（[refs.ts](../../../../plugins/vcs/src/server/refs.ts)） | 8 | 依次或并发执行 `readRepo`（3）、`pickerBranchName`（1）、`for-each-ref`（1）、`worktree list`（1）、`symbolic-ref origin/HEAD`（1）与 `config --get-regexp remote.*.fetch`（1）。 |
| `agentContextProvider`（[agentContext.ts](../../../../plugins/vcs/src/server/agentContext.ts)） | 4–5 | 每轮对话前都重复执行 `readRepo`（3）与 `symbolic-ref HEAD`（1）（分离头指针时再加 1 次 `rev-parse --short HEAD`）。 |
| 全局 `GIT_OPTIONAL_LOCKS=0`（[git.ts](../../../../plugins/vcs/src/server/git.ts)） | N/A | 在 `sanitizeGitEnv` 中统一注入所有命令；虽避免了 `.git/index.lock` 竞争，但也导致只读查询永远无法刷新陈旧的 stat 缓存，同时缺少 `RepoHealthAndMaintenance` 与按 `commonDir` 的并发限流器。 |

- **与现有架构决策的对账关系：**
  - [Git 与 GitHub 插件](../../implemented/feature/2026-12-03-git-github-plugins.md) — 部分替代：用按 `commonDir` 组织的 `RepoEngine`、合并后的 CLI 查询与隔离式 `ShadowCheckpointStore`，替代原先基于一次性临时索引并直接写入用户对象库的按轮快照实现以及无节流的按工作区轮询；同时保留 `VcsProvider` 契约、worktree 安全与清理规则、`ctx.cache` 可丢弃按轮摘要元数据语义以及零新增插件 SQLite 表。
  - [从官方目录安装 Git 插件](../../implemented/architecture/2026-12-28-git-official-package.md) — 持续有效：`cherry.git` 保持为位于 `plugins/vcs/` 下的纯服务端官方包，仅使用 `@cherrystudio/plugin-sdk/server` 原语（`ctx.paths`、`ctx.query`、`ctx.cache`、`ctx.storage`、`ctx.system`、`ctx.events`），不在宿主 `src/main/` 引入 VCS 领域服务。
  - [在插件 SDK 中分离共享查询与可丢弃键值缓存](../../implemented/architecture/2026-12-30-github-server-queries.md) — 持续有效：`ctx.query` 继续作为单次激活内的唯一共享查询所有者，`ctx.cache` 在 Clear Cache 时仍可丢弃；`RepoEngine` 位于 `ctx.query` 加载器下方，负责调度 CLI 访问、缓存基于文件指纹的 Git 元数据并隔离 Checkpoint 对象，不重复承担订阅或缓存代次所有权。
  - [差异审阅状态持久化、布局对齐、筛选、已阅追踪与性能优化](2026-12-27-diff-review-state-layout-and-performance.md) — 互补协同：该提案拥有渲染进程差异面板状态、布局、延迟加载历史范围及单文件 diff 快路径；本 Spec 拥有主进程 `plugins/vcs` 仓库索引、CLI 命令合并、按 `commonDir` 的并发调度、对象库维护与 Shadow Checkpoint 存储。双方保持 `DiffFileSummary.contentDigest` 与 `agentDiffSourcePoint` 语义一致。

## 限界上下文与领域模型

本架构将核心职责收敛为五个显式概念，清晰绑定到两个物理身份：共享的 **仓库（`commonDir`）** 与各自的 **检出目录（`worktreeRoot`）**。

| 概念 | 身份与生命周期 | 职责 |
| --- | --- | --- |
| `RepoEngine` | `<commonDir>` 的规范真实路径（`repoKey = sha256(normalizedCommonDir).slice(0, 16)`），归属单次插件激活并在空闲 10 分钟后自动回收 | 同一 Git 仓库下主检出目录与所有 linked worktree 共用的单一协调器，持有 `RepoScheduler`、`RepoMetaIndex`、`RepoHealthAndMaintenance` 与 `ShadowCheckpointStore`。 |
| `RepoScheduler` | 每个 `RepoEngine` 的独立队列 + 插件全局 I/O 信号量 | 强制执行重 I/O 读并发上限（单仓 ≤ 2、全局 ≤ 4）、按 `commonDir` 严格串行化写操作、同键 in-flight 去重以及四级优先级调度（`P0` 活跃用户交互/turn-before > `P1` 可见 UI > `P2` 异步 turn-after > `P3` 后台预加载/维护）。 |
| `RepoMetaIndex` | 按 `RepoEngine` 与检出目录维护的 `(mtimeMs, size)` 文件指纹索引 | 通过纯 Node 解析 `.git` 拓扑（`resolveRepoFast`），以元数据文件指纹缓存 `git config --list -z` 及引用/merge-base 投影，并解析统一的 `git status --porcelain=v2 --branch --ahead-behind -z` 快照。 |
| `CheckoutTracker` | `RepoEngine` 内按规范 `<worktreeRoot>` 建键的追踪器 | 维护 `dirtyGeneration`（`worktreeGen`、`gitMetaGen`），持有最新 `CheckoutStatusSnapshot`（含共享 `untrackedPaths`），让非活跃后台 worktree 保持静默，并将 `.git` 元数据监听桥接到 `ctx.query` 失效通知。 |
| `ShadowCheckpointStore` | 由 `<ctx.paths.data>/checkpoints/<repoKey>.git` 与 `<ctx.paths.cache>/vcs/shadow-indexes/<repoKey>/<worktreeHash>.index` 支撑的 `(repoKey, worktreeHash)` 存储 | 将所有按轮快照及未来可回滚 Turn Git Checkpoint 隔离在插件私有裸仓库中，通过 `objects/info/alternates` 借用 `<commonDir>/objects`，并为每个 worktree 维护一份热持久化影子索引。 |

```mermaid
flowchart TD
  subgraph Consumers["plugins/vcs Server Consumers"]
    Provider["VcsProvider / ChangesReader / DiffScopes"]
    Refs["GitRefReader"]
    AgentCtx["AgentContextProvider"]
    Turns["TurnSnapshot / Checkpoint Manager"]
  end

  subgraph Engine["RepoEngineRegistry (singleton per canonical commonDir)"]
    Scheduler["RepoScheduler\n(bounded read semaphore + serialized writes + priority)"]
    Meta["RepoMetaIndex\n(Node .git discovery + mtime config/ref cache + porcelain v2)"]
    Tracker["CheckoutTracker (per worktreeRoot)\n(dirtyGeneration + shared CheckoutStatusSnapshot)"]
    Maint["RepoHealthAndMaintenance\n(Node fs probe + MIDX / commit-graph / gated incremental-repack)"]
    Shadow["ShadowCheckpointStore\n(private bare repo + alternates + persistent shadow index)"]
  end

  subgraph Storage["Storage Boundaries"]
    UserGit["User <commonDir>/.git\n(read-only queries + non-destructive derived indexes)"]
    CacheDir["ctx.paths.cache/vcs/\n(persistent shadow indexes; Clear Cache rebuilds)"]
    DataDir["ctx.paths.data/checkpoints/\n(shadow bare repos; Clear Data / Uninstall purges)"]
  end

  Provider & Refs & AgentCtx --> Scheduler
  Provider & Refs & AgentCtx --> Meta
  Provider --> Tracker
  Turns --> Shadow
  Turns --> Tracker
  Scheduler --> UserGit
  Maint --> Scheduler
  Shadow --> CacheDir
  Shadow --> DataDir
  Shadow -. "objects/info/alternates (read-only)" .-> UserGit
```

## 所有权与边界

| 负责人 | 写入范围 | 消费方 | 边界约束 |
| --- | --- | --- | --- |
| `plugins/vcs`（`RepoEngineRegistry`、`RepoScheduler`） | 内存队列、信号量与取消作用域 | `plugins/vcs` 全部服务端模块 | 严格位于 `plugins/vcs/src/server/` 内；不在宿主 `src/main/` 引入 VCS 服务或新 IPC 通道。 |
| `plugins/vcs`（`RepoMetaIndex`、`CheckoutTracker`） | 内存元数据缓存、`dirtyGeneration`、单层 `.git` 目录 `fs.watch` 句柄 | `vcsProvider`、`changesReader`、`diffScopes`、`gitRefReader`、`agentContext`、`turnSnapshots` | 支撑现有 `ctx.query` 加载器与失效钩子；绝不跨 RPC 或向 `plugins/github` 暴露内部缓存句柄。 |
| `plugins/vcs`（`RepoHealthAndMaintenance`） | `<commonDir>/objects` 内的派生索引文件（`multi-pack-index`、`commit-graph`）及显式门控的 `incremental-repack` / `pack-refs` | 同一仓库所有 worktree 上的 Git CLI 操作 | 绝不对用户仓库执行 `git gc --prune=now`；绝不修改 `~/.gitconfig`；严格遵守用户设置与活跃轮次空闲检查。 |
| `plugins/vcs`（`ShadowCheckpointStore`） | `ctx.paths.data/checkpoints/<repoKey>.git` 私有裸仓与 `ctx.paths.cache/vcs/shadow-indexes/` 热影子索引 | `turnSnapshots`、未来 Turn Git Checkpoint 回滚接口、`diff.ts`（`turn` 范围） | 绝不向用户 `<commonDir>/objects` 或 `<commonDir>/refs` 写入 blob、tree、commit 或 ref；清理缓存或数据时绝不触碰 `ctx.paths.userAssets` 下的 worktree。 |
| 宿主（`@cherrystudio/plugin-sdk/server`、[DirectoryTreeManager.ts](../../../../src/main/services/file/tree/DirectoryTreeManager.ts)） | 插件激活生命周期、`ctx.paths.{cache,data,userAssets}`、`ctx.query`、`ctx.cache` 以及后续可选的工作区文件变更订阅 | `plugins/vcs` 服务端激活实例 | 宿主保持领域无关；`plugins/vcs` 在保持既有 SDK `^1.1.0` 兼容性下限（`hostAccess: model.generate`）的前提下以官方包发布。 |
| 编码智能体（Pi、Claude Code、Codex、ACP） | 代码修改与用户显式意图的 Git 操作 | 用户 worktree | 绝不承担仓库 packfile 清理、`multi-pack-index`、`commit-graph` 或影子 Checkpoint 存储职责。 |

## 不变量

1. **Checkpoint 零污染用户 Git 仓库。** 按轮快照与 Turn Git Checkpoint 必须仅将 blob、tree、commit 与 ref 写入 `<ctx.paths.data>/checkpoints/<repoKey>.git`。快照或 Checkpoint 捕获过程不得对用户的 `<commonDir>/objects`、`<commonDir>/refs`、用户索引或 reflog 产生任何字节变更。
2. **仅对用户仓库执行无损维护。** `RepoHealthAndMaintenance` 绝不得对用户仓库执行清理对象的命令（如 `git gc --prune=now` 或 `git prune`），绝不得修改全局 `~/.gitconfig`，且仅可在 `RepoScheduler` 确认该 `commonDir` 无活跃写操作及运行中轮次时执行维护任务。
3. **按 `commonDir` 与全局严格限制 I/O 并发。** 任何 UI 刷新风暴、焦点切换或并行 worktree 轮次都不得突破重 I/O 并发上限（默认单仓 ≤ 2、全局 ≤ 4）；非活跃后台 worktree 绝不得执行推测性后台扫盘。
4. **单检出代次内保持单一事实源。** 在同一份 `CheckoutStatusSnapshot` 内，`getStatus`、`diffScopes.scopes` 与 `readDiffSummary` 必须复用同一份已解析状态与 `untrackedPaths` 列表，不得重复执行 `git status` 或 `git ls-files --others`；且当 `mergeBase === headOid` 时，`target` 差异必须直接复用 `working` 差异结果。
5. **纯 Node 元数据读取的安全回退。** `resolveRepoFast` 与纯 Node `HEAD` 解析必须严格校验文件系统结构，遇到非标准布局（裸仓、相对或损坏的 `gitdir:` 指针、reftable 后端或不可读路径）时必须回退到 `git rev-parse` / `git symbolic-ref`，绝不得产生误判的仓库匹配。
6. **缓存层与持久存储严格分离。** 持久化影子索引存放于 `ctx.paths.cache`，在 `Clear Cache` 后必须能透明重建；影子裸仓库存放于 `ctx.paths.data`，跨 `Clear Cache` 保留，在 `Clear Data` / `Uninstall` 时清除，且绝不删除或修改 `ctx.paths.userAssets` 下的用户 worktree。
7. **停用时的确定性资源回收。** 禁用、重载或卸载 `cherry.git` 时，必须中止所有排队中的 `RepoScheduler` 任务、关闭所有 `.git` `fs.watch` 句柄、清除维护定时器并释放 `RepoEngineRegistry` 条目，不得泄漏文件描述符或在释放后触发失效回调。

## 生命周期、故障与恢复

```mermaid
flowchart TD
  Trigger["Turn / UI Read / Mutation / External FS Event"] --> Resolve["resolveRepoFast (Node) -> RepoEngine"]
  Resolve --> Mode{Operation kind?}

  Mode -->|Metadata / Status / Diff| CheckGen{dirtyGeneration unchanged?}
  CheckGen -->|Yes| Hit["Return cached snapshot (0 git spawns)"]
  CheckGen -->|No| QueueRead["Enqueue in RepoScheduler (P0/P1, single-flight)"]
  QueueRead --> RunV2["porcelain=v2 + mtime config cache"]
  RunV2 --> Share["Publish CheckoutStatusSnapshot to query + diff"]

  Mode -->|Turn Snapshot / Checkpoint| FastPath{Clean tree or unchanged worktreeGen?}
  FastPath -->|Unchanged from prev after| Reuse["Reuse prev afterTreeOid (0 git spawns)"]
  FastPath -->|Clean checkout| HeadTree["Resolve HEAD^{tree} (0-1 git spawn)"]
  FastPath -->|Dirty checkout| WarmIdx["Update persistent shadow index -> write-tree in shadow bare repo"]
  WarmIdx -->|Index corrupt or missing| RebuildIdx["Re-seed shadow index from HEAD and retry once"]
  WarmIdx -->|Oversized untracked file| SkipBig["Exclude >5 MiB untracked artifact; record reason"]
  WarmIdx -->|Timeout / quota| Incomplete["Record incomplete snapshot; never block turn"]

  Mode -->|Idle Health Check| Probe["Node fs.readdir/stat on commonDir/objects/pack"]
  Probe -->|Healthy| Noop["Do nothing (0 git spawns)"]
  Probe -->|Degraded & repo idle| Maintain["P3: multi-pack-index write / commit-graph / gated incremental-repack"]
  Maintain -->|Lock error or new turn starts| Defer["Abort / defer to next idle window"]
```

- **影子索引损坏或被 `Clear Cache` 清除：** 若 `<ctx.paths.cache>/vcs/shadow-indexes/...` 缺失或被 Git 拒绝，`ShadowCheckpointStore` 删除损坏的索引文件、从 `HEAD`（或未出生分支上的空树）重新初始化一次并完成快照，不中断智能体轮次。
- **`alternates` 失效或外部 GC 回收对象：** 由于 `repoKey` 由规范 `commonDir` 路径派生，影子存储按路径绑定；移动仓库目录会打开新的路径绑定影子存储，而不会跨路径重映射历史 Checkpoint。在同一存储内，`ShadowCheckpointStore` 校验 `<shadowRepo>/objects/info/alternates` 是否指向当前 `<commonDir>/objects` 并在失效或缺失时自动修复。由于用户自行执行的 `git gc` 不在插件控制范围内且可能回收经 `alternates` 引用的用户对象，恢复与轮次差异路径显式校验对象可达性并快速安全报错，绝不静默破坏工作树（明确选择诚实缺口报告而非写时复制冗余副本）。
- **安全 Checkpoint 回滚：** 未来 Turn Git Checkpoint 恢复前须先检查目标树路径与当前工作树中 `.gitignore` 忽略文件及超限未跟踪文件的碰撞。凡是 `read-tree` 可能覆写的碰撞路径，必须被无上限捕获进恢复前安全快照，否则在改动工作树前快速安全拒绝恢复。恢复同时在存在未解决合并冲突且未经明确确认时拒绝覆写，随后通过 `git --git-dir=<shadowRepo> --work-tree=<worktreeRoot> read-tree -u --reset <targetTree>` 恢复已跟踪与未跟踪状态，同时保持用户的 `HEAD`、分支引用与 reflog 完好无损。
- **维护锁冲突或旧版 Git 不支持：** 若 `multi-pack-index`（Git ≥ 2.20）、`commit-graph` 或 `git maintenance`（Git ≥ 2.29）/ `repack --geometric --write-midx`（Git ≥ 2.34）因外部并发锁或旧版 Git 不支持而失败，`RepoHealthAndMaintenance` 记录单次日志，对不支持的二级 repack 显式报告能力缺失并跳过（同时保留受支持的一级派生索引维护），出错时进入按仓库退避冷却期（至少 30 分钟），绝不向用户抛出阻塞错误或紧密重试。
- **`fs.watch` 不可用或触发 `EMFILE`：** 单层 `.git` 元数据监听优雅降级为焦点/轮次/写操作触发加有界 TTL，不导致插件激活崩溃。

## 可证伪假设与重审条件

- **合并 Git CLI 调用并引入 `RepoEngine` 后，暂无需引入原生 `libgit2` / `gitoxide` 扩展。** 若在完成阶段 1–3 后，10 万+ 跟踪文件仓库上的稳态 `getStatus` 或热索引 `write-tree` p95 仍超过 150 ms（例如受 Windows 进程启动开销限制），则重审并在 `RepoMetaIndex` 后评估可选原生 N-API 后端。
- **单层 `.git` 目录监听加宿主焦点/轮次事件已足以覆盖绝大多数外部 CLI 变更，无需额外开启递归工作树监听。** 若用户频繁在 Cherry Studio 外部编辑文件且不重新聚焦窗口就直接查看常驻的 Changes 面板，则通过阶段 4 复用宿主已有的 [DirectoryTreeManager.ts](../../../../src/main/services/file/tree/DirectoryTreeManager.ts) 提供轻量只读工作区变更订阅，而非在 `plugins/vcs` 内重复开启递归 watcher。
- **`objects/info/alternates` 在 Windows、macOS 与 Linux 上均可安全共享对象。** 若 Windows 长路径、UNC 共享或非 ASCII 路径导致 Git 拒绝 `alternates` 条目，则重审并采用规范转义/相对路径格式，或对受影响仓库退化为独立自包含影子对象库。
- **Reftable 仓库（Git 2.45+ 实验性 `extensions.refStorage=reftable`）目前占比较低。** `resolveRepoFast` 与 `RepoMetaIndex` 检测到仓库配置中的 `extensions.refStorage`（或 `reftable/` 目录）时，直接回退到 CLI `symbolic-ref` / `for-each-ref`，不直接读取松散引用文件。

## 备选方案

1. **让编码智能体在命令变慢时自行检测并执行 `git gc` / `git repack`。** 否决：浪费模型上下文与响应时间，破坏职责边界，且存在误删并行 worktree 或活跃轮次所需松散对象的严重风险。
2. **为所有 worktree 自动开启 `core.fsmonitor=true`。** 不作为默认方案：Git 内置的 `fsmonitor--daemon` 会为每个 worktree 常驻一个守护进程，10–20 个并行 worktree 会成倍放大内存与 FD 占用；优先使用 worktree 局部 `core.untrackedCache=true` + `index.version=4`，并复用 Cherry 单一宿主 watcher。
3. **将 Turn Git Checkpoint 以引用（`refs/cherry/checkpoints/*`）形式直接存入用户的 `.git` 目录。** 否决：把临时 AI 回滚历史混入用户仓库存储，阻止正常 `git gc` 回收 Checkpoint 对象，向普通 `git for-each-ref` 与外部 IDE 泄漏内部引用，并持续撑大用户 `.git/objects/pack`。
4. **立即内嵌原生 Git 库（`nodegit` / `libgit2` / Rust N-API）。** 本 Spec 阶段否决：会给纯服务端官方插件包（见[官方 Git 插件包](../../implemented/architecture/2026-12-28-git-official-package.md)）引入跨平台原生二进制分发复杂度；而将 50+ 次冗余 CLI 合并到 1–3 次并配合热影子索引与 MIDX 维护，仅用纯 TypeScript 与标准 Git 即可消除 90% 以上的实测延迟。
5. **在 `plugins/vcs` 后台直接运行 `git gc --auto`。** 否决：完整 `git gc` 会重写整个基础 packfile，在大型单体仓库上造成数十秒的 I/O 阻塞，并可能清理兄弟 worktree 的未引用对象；派生索引（`multi-pack-index`、`commit-graph`）与受控的 `--geometric=2` `incremental-repack` 才具备增量且无损的特性。

## 方案提案

本架构按四个可独立交付的阶段叠栈推进，核心实现全部收敛在 `plugins/vcs/src/server/`（阶段 4 可选在 `@cherrystudio/plugin-sdk/server` 增加一条领域无关的工作区文件变更订阅钩子）：

### 阶段 1：`RepoEngine`、`RepoScheduler` 与 CLI 命令合并

1. **按 `commonDir` 建立 `RepoEngineRegistry` 与 `RepoScheduler`：**
   - 以规范 `commonDir` 真实路径为键建立单例引擎；限制重 I/O 读并发（默认单仓 2、全局 4）、按 `commonDir` 串行化写操作、合并相同 in-flight 请求，并让前台交互与活跃 turn-before 优先于后台预热。
   - 保持非活跃后台 worktree 静默：仅递增其 `dirtyGeneration`，直到激活前不派生任何 Git 进程。
2. **纯 Node 仓库发现与缓存的 Git 配置/引用索引（`RepoMetaIndex`）：**
   - 实现向上查找 `.git` 目录/文件的 `resolveRepoFast`，非标准布局回退到 `git rev-parse`。
   - 将分散的 `git config --get` 调用（`readPushConfig`、`readBranchFetchSource`、`readBranchBaseRef`、`readRemoteFetchRefspecs`、`listRemotes`）合并为单次 `git config --list -z` 快照，按 `(commonDir/config, worktreeGitDir/config.worktree, ~/.gitconfig)` 的 `(mtimeMs, size)` 缓存失效。
   - 让 `agentContextProvider` 从 `RepoMetaIndex` 或直接读取 `HEAD` 文件获取分支/分离头信息（稳态 0 次 CLI 调用）。
3. **单趟 `porcelain=v2` 状态、共享 `CheckoutStatusSnapshot` 与分支列表合并：**
   - 用 1 条 `git status --porcelain=v2 --branch --ahead-behind -z --untracked-files=all` 替代原先的 `status --porcelain=v1` + `currentBranch` + `rev-parse HEAD` + `readTracking`（5 条合 1 条），在所有刷新中始终保留完整的文件级未跟踪路径，避免目录折叠（`--untracked-files=normal`）破坏审阅/提交修订校验或在模式间震荡。
   - 让 `changesReader`、`diffScopes.scopes` 与 `readDiffSummary` 共享同一份 `CheckoutStatusSnapshot`：直接复用 `untrackedPaths`（省去 2 次冗余 `ls-files --others`），缓存 `(headOid, targetRefOid) -> mergeBase`，并在 `mergeBase === headOid` 时让 `target` 差异复用 `working` 差异。
   - 将 `listCheckoutRefs` 合并为 1 条 `for-each-ref`（在 Git ≥ 2.23 上启用 `%(HEAD)`、`%(worktreepath)` 与涵盖 `refs/remotes/origin/HEAD` 的 `%(symref)`，低版本回退到 `worktree list`），并复用缓存的 fetch refspecs。

### 阶段 2：仓库对象库健康巡检与无损索引维护

4. **`RepoHealthAndMaintenance` 后台调度器：**
   - 在引擎激活时以及每个 `commonDir` 每小时至多一次，通过纯 Node `fs` 调用检查 `objects/pack/*.pack`、`objects/pack/multi-pack-index` 与 `objects/info/commit-graph` / `commit-graphs/commit-graph-chain`。
   - **一级维护（默认开启，可在 VCS 设置关闭）：** 当 `packCount >= 32` 且缺少最新 MIDX（Git ≥ 2.20）时，在 `P3` 空闲窗口运行 `git multi-pack-index write`；当 `commit-graph` 缺失或过期时运行 `git commit-graph write --reachable --changed-paths`。
   - **二级维护（显式配置 `git.autoIndexMaintenance = 'incremental-repack'` 且满足高阈值如 `packCount >= 200` 与零活跃轮次/写锁）：** 执行 `git maintenance run --task=incremental-repack`（Git ≥ 2.29）或仅在 Git ≥ 2.34 上使用 `git repack -d --geometric=2 --write-midx`，以及 `git maintenance run --task=pack-refs`；对不支持这些选项的旧版 Git，显式报告能力跳过二级 repack，同时继续执行受支持的一级派生索引维护。
5. **托管 worktree 默认索引优化：**
   - [worktreeProvisioner.ts](../../../../plugins/vcs/src/server/worktreeProvisioner.ts) 创建 Cherry 托管 worktree 时，在 Git 版本支持的前提下写入 worktree 局部 `core.untrackedCache=true` 与 `index.version=4`，不启用 `core.fsmonitor`。

### 阶段 3：隔离式 `ShadowCheckpointStore` 与高速增量按轮快照

6. **带 `alternates` 的影子裸仓库 + 持久化热影子索引：**
   - 在 `<ctx.paths.data>/checkpoints/<repoKey>.git` 初始化私有裸仓库（`core.bare=true`、`gc.auto=0`），并将 `<commonDir>/objects` 写入其 `objects/info/alternates`。
   - 在 `<ctx.paths.cache>/vcs/shadow-indexes/<repoKey>/<worktreeHash>.index` 为每个 worktree 持久化一份由 Cherry 独占的热影子索引（不设 `GIT_OPTIONAL_LOCKS=0`，持续保留 stat 缓存）。
   - 更新 `diff.ts`（`turn` 范围），使 `git diff <beforeTreeOid> <afterTreeOid>` 针对 `--git-dir=<shadowRepo>` 执行（通过 `alternates` 同时可见影子对象与用户对象），并对迁移前已缓存的旧轮次 OID 透明兼容。
7. **按轮快照三级快路径与 Checkpoint 能力就绪：**
   - 移除 [turnSnapshots.ts](../../../../plugins/vcs/src/server/turnSnapshots.ts) 与 [snapshot.ts](../../../../plugins/vcs/src/server/snapshot.ts) 中浪费的 `detectRepository()` 远端枚举及未使用的 `rev-parse HEAD`。
   - 引入三级捕获快路径：（a）`worktreeGen` 未变时直接复用上一轮 `afterTreeOid`；（b）`dirtyCount === 0` 时直接解析 `HEAD^{tree}`；（c）工作区有改动时对脏路径执行热影子索引增量更新，并对未跟踪产物设置单文件大小上限（默认 5 MiB）。
   - 在 `ShadowCheckpointStore` 上暴露内部原语（`createCheckpoint`、`restoreCheckpoint`、`pruneCheckpoints`），于影子裸仓内以 `commit-tree` + 私有 `refs/cherry/checkpoints/<sessionId>/<checkpointId>` 锚定对象，供未来 Turn Git Checkpoint 回滚功能零污染直接接入。

### 阶段 4：事件驱动 `CheckoutTracker`（消除空闲轮询）

8. **元数据监听与可选宿主文件变更订阅：**
   - 对 `<worktreeGitDir>` 与 `<commonDir>` 挂载单层非递归 `fs.watch`（250 ms 防抖），推进 `gitMetaGen` 并精准失效受影响的 `ctx.query` 键。
   - 用基于 `dirtyGeneration` 的新鲜度策略替代 `changesReader` 的 `staleTime: 0`，使无变更时的重挂与聚焦检查直接命中内存。
   - 可选在 `@cherrystudio/plugin-sdk/server` 暴露一条窄小、领域无关的工作区脏信号订阅接口，由宿主已有的 [DirectoryTreeManager.ts](../../../../src/main/services/file/tree/DirectoryTreeManager.ts) 驱动，在不新开第二套递归监听的前提下感知外部文件编辑。

## 兼容性与迁移

- **`VcsProvider`、`VersionControlContract` 与宿主 IPC 零破坏性变更：** 阶段 1–4 完全封装在 `plugins/vcs/src/server/` 内部，沿用现有 `@cherrystudio/official-git` 官方包契约（`SDK ^1.1.0`，与 `plugins/vcs/plugin.json` 一致）发布。
- **迁移前 `TurnVcsSnapshot` 历史记录无缝兼容：** 既有持久化在 `ctx.cache`（`turn-snapshots:workspace.*`）中、指向用户 `<commonDir>/objects` 的旧树 OID 仍可直接读取，因为影子裸仓库经由 `objects/info/alternates` 挂载了 `<commonDir>/objects`，`turn` 范围差异可同时解析新旧两类 OID。
- **设置项默认值与迁移：** 新增的 VCS 设置项（如 `git.autoIndexMaintenance` 默认 `'derived-indexes'`，可选 `'off'` / `'incremental-repack'`；`turnSnapshot.maxUntrackedFileBytes` 默认 5 MiB）沿用 [settings.ts](../../../../plugins/vcs/src/server/settings.ts) 中既有的 `settings.<key>` KV 结构，无需新增 SQLite 迁移。
- **叠栈落地计划：** 在本 Spec 之上分 4 层实现 PR 推进（PR 1：阶段 1 `RepoEngine` + `RepoScheduler` + CLI 合并；PR 2：阶段 2 `RepoHealthAndMaintenance` + 托管 worktree 索引默认值；PR 3：阶段 3 `ShadowCheckpointStore` + 增量 `turnSnapshots` + Checkpoint 原语；PR 4：阶段 4 `CheckoutTracker` 事件驱动失效并将本 Spec 转为 `implemented/`）。

## 验收标准

- AC1 — `RepoEngineRegistry` 与 `RepoScheduler` 严格限制重 I/O Git 读并发（单 `commonDir` ≤ 2、全局 ≤ 4）、按 `commonDir` 串行化写操作、去重相同 in-flight 请求、遵守 `P0`–`P3` 优先级，并使非活跃后台 worktree 在激活或显式查询前保持静默。（verification: 带插桩 Git 执行器的 VCS 插件单元测试）
- AC2 — `resolveRepoFast` 对标准仓库与 linked worktree（含空格或换行路径）通过纯 Node 文件系统读取解析 `root`、`gitDir`、`commonDir` 与 `isLinkedWorktree`，稳态下 0 次 `git` 子进程且在非标准布局时回退至 `git rev-parse`；`agentContextProvider` 在稳态下以 0 次 `git` 子进程解析分支或分离头上下文。（verification: 基于真实 Git worktree 夹具的 VCS 插件单元测试）
- AC3 — `getStatus` 通过单条 `git status --porcelain=v2 --branch --ahead-behind -z` 与按 mtime 失效的 `git config --list -z` 缓存（覆盖 push 配置、`cherrySource*`、`cherryBaseRef`、remotes 与 fetch refspecs）将稳态 `getStatus` CLI 调用从 11–18 次降至 1 次，并在未出生分支、分离头指针、合并冲突、重命名与 linked worktree 场景下保持完全等价行为。（verification: VCS 插件真实 Git 集成测试与子进程计数断言）
- AC4 — `changesReader`、`diffScopes` 与 `readDiffSummary` 在同一代次内共享单份 `CheckoutStatusSnapshot`（消除重复 `ls-files --others` 扫描并在 `mergeBase === headOid` 时复用 `working` 差异），`listCheckoutRefs` 在 Git ≥ 2.23 上合并为 1 条 `for-each-ref`（低版本优雅回退），将稳态 `changes.overview` CLI 调用从 22–32 次降至 ≤ 3 次。（verification: VCS 插件真实 Git 集成测试与子进程计数基准）
- AC5 — `RepoHealthAndMaintenance` 仅通过纯 Node `fs` 探测 packfile、`multi-pack-index` 与 `commit-graph` 健康度（健康仓库 0 次 `git` 调用），在空闲劣化仓库上默认仅执行无损派生索引命令（`multi-pack-index write`、`commit-graph write --reachable --changed-paths`），将 `incremental-repack` 置于显式策略与空闲锁检查之后，绝不执行 `git gc --prune=now` 且绝不修改 `~/.gitconfig`。（verification: VCS 插件真实 Git 多 packfile 退化夹具与并发锁竞争测试）
- AC6 — `ShadowCheckpointStore` 将全部按轮快照对象写入通过 `objects/info/alternates` 关联至 `<commonDir>/objects` 的 `<ctx.paths.data>/checkpoints/<repoKey>.git`，并将热影子索引持久化于 `<ctx.paths.cache>/vcs/shadow-indexes/`；捕获快照在用户 `<commonDir>` 中产生 0 个新对象、pack 或引用，且在 `Clear Cache` 后可透明重建影子索引。（verification: 断言 `<commonDir>` 不变性与 Clear Cache 恢复的 VCS 真实 Git 快照测试）
- AC7 — `turnSnapshots` 移除冗余的 `detectRepository()` 远端枚举，对干净工作区直接短路取 `HEAD^{tree}`，在工作区指纹（含文件模式位与捕获上限）或 `worktreeGen` 未变时复用上一轮 `afterTreeOid`，跳过超字节上限的未跟踪文件并向快照元数据透传排除信息（`skippedOversizedPaths` / 非完整标记），同时增量更新持久化影子索引，将稳态单轮快照 CLI 进程数从 19+ 降至 0–4（接入工作树脏信号时为 0–3），并对全部完整捕获的输入产出一致的轮次差异。（verification: VCS 插件 `turnSnapshots` 测试与前后延迟及子进程数基准）
- AC8 — `ShadowCheckpointStore` 支持在影子裸仓内创建、恢复与垃圾回收带引用锚定的 Turn Git Checkpoint（`commit-tree` + 私有 `refs/cherry/checkpoints/...`），恢复前安全快照对忽略/超限碰撞路径执行无上限备份或安全拒绝恢复，GC 时保护仍在保留中的按轮快照树对象，不修改用户分支引用或 reflog，并在同一存储内自动修复 `alternates` 或在基础对象不可达时快速安全报错。（verification: VCS 插件真实 Git Checkpoint 创建、恢复、GC、碰撞保护与 `alternates` 修复测试）
- AC9 — `CheckoutTracker` 在单层 `.git` 元数据变更与失效信号到来时推进 `dirtyGeneration`，按所属仓库精准失效缓存（绝不波及无关仓库）并随引擎生命周期释放 watcher；当 `.git` 元数据监听与工作树脏信号均就绪时，无变更的 `changes.overview` 与 `scopes` 读取以 0 次 `git` 子进程完成；在未接入工作树脏信号的默认环境下保留实时工作树复核，同时及时响应外部提交、切分支与写操作，并在插件禁用或释放时干净中止队列并关闭全部 watcher 与定时器。（verification: VCS 插件 watcher、多仓隔离、引擎淘汰与生命周期回收测试）
- AC10 — 托管 worktree 创建流程在 Git 支持时写入 worktree 局部 `core.untrackedCache=true` 与 `index.version=4`，不开启 `core.fsmonitor` 守护进程且不改动无关检出目录；禁用、Clear Cache、Clear Data 或卸载 `cherry.git` 均保持所有用户仓库与 worktree 完好无损。（verification: VCS worktree 供给器测试与官方插件打包试跑）

## 风险

- **`git status --porcelain=v2` 边缘场景差异。** 从 `porcelain=v1` + `symbolic-ref` + `rev-list` 切换后，可能在未出生分支、分离头指针、分支/标签重名、子模块或重命名转义等场景引入细微差异；通过完整保留既有 `vcsProvider.test.ts` 用例并补充针对性 porcelain-v2 回归夹具加以兜底。
- **跨平台 `objects/info/alternates` 兼容性。** Windows 盘符、长路径、非 ASCII 路径或符号链接在不同版本的 Git for Windows 上可能存在差异；通过规范真实路径标准化、Windows CI 上的真实 `ShadowCheckpointStore` 夹具测试以及恢复前的失败封闭校验加以缓解。
- **影子裸仓库磁盘增长。** 长期高频运行数千轮的项目可能在 `ctx.paths.data/checkpoints/` 下累积体积；通过未跟踪单文件体积上限（默认 5 MiB）、按数量与 TTL 淘汰以及仅作用于影子裸仓的周期性 `repack` + `prune` 控制空间占用。
- **外部编辑漏通知导致的缓存误命中。** 用 `dirtyGeneration` 替换 `staleTime: 0` 后，若 watcher 漏事件或因 `EMFILE` 无法挂载可能短暂显示过期差异；通过在每次读取时低成本核对 `.git/HEAD` 与 `.git/index` 的 mtime、保留手动刷新与聚焦复核，并在 watcher 降级时自动切回短 TTL 来兜底。
