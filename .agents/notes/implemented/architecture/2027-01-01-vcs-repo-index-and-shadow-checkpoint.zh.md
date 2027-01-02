# Agent Note: VCS 仓库索引、CLI 命令合并与隔离式 Shadow Checkpoint 存储

Status: implemented

[English](2027-01-01-vcs-repo-index-and-shadow-checkpoint.md) | 中文

## 问题

在同一项目的多个 linked Git worktree 中并发运行多个智能体会话时，Cherry Studio 官方 Git 插件（`plugins/vcs`）曾暴露出三处相互叠加的基础设施瓶颈：

1. **多 worktree CLI 风暴打满磁盘 I/O。** 一次普通的智能体轮次加上 Changes 面板刷新，会在 `readRepo`、`getStatus`、`changesReader`、`diffScopes`、`readDiffSummary`、`agentContext` 与 `turnSnapshots` 之间派生约 45–65 个 `git` 子进程。多条热路径在单次刷新中重复扫描未跟踪文件三次、将 `staleTime` 设为 `0`，且对共享同一个 `commonDir` 的兄弟 worktree 没有任何仓库级并发限制。
2. **退化的 Git 对象库拖慢所有操作，迫使智能体介入维护。** 高频 worktree 操作与拉取会不断累积大量无索引 packfile（生产实测中达到 16,542 个 `.pack` 文件且缺少 `multi-pack-index`），使每次 Git 对象查找退化为对大量 `.idx` 文件的扫描。由于缺乏仓库级索引健康管理，智能体不得不自行排查磁盘 I/O 拥塞，甚至在兄弟 worktree 活跃时冒险对共享 `commonDir` 执行不安全的维护命令（如 `git gc --prune=now`）。
3. **按轮快照每次冷扫工作树并直接污染用户的 `.git/objects`。** 每个轮次边界都会新建一个一次性空 `GIT_INDEX_FILE`，执行 `read-tree HEAD` + `add -A` + `write-tree`（即便工作树完全干净也照跑不误），并将悬空的松散 blob 与 tree 对象直接写进 `<commonDir>/objects`。若在此基础上引入可回滚、需持久保留的 **Turn Git Checkpoint**，将成倍放大对象库膨胀、与用户 GC 冲突，并进一步恶化磁盘延迟。

仓库健康度、索引加速、CLI 并发调度与 Checkpoint 对象存储属于 `plugins/vcs` 按 `commonDir` 统一托管的基础设施职责，绝不应交由编码智能体维护。

## 当前行为与证据

在四阶段叠栈落地前，基于基线 `origin/main`（`08d69bf46d5`）对 `plugins/vcs/src/server/` 进行实测与落地后对比：

| 热路径 | 基线 CLI 进程数 | 落地后稳态进程数 |
| --- | --- | --- |
| `readRepo`（[repo.ts](../../../../plugins/vcs/src/server/repo.ts)） | 3 | 0（纯 Node `.git` 向上遍历 + `git rev-parse` 回退） |
| `getStatus`（[vcsProvider.ts](../../../../plugins/vcs/src/server/vcsProvider.ts)） | 11–18 | 1（`status --porcelain=v2 --branch --ahead-behind -z` + 纳秒级 mtime `config --list --show-scope -z` 缓存） |
| `changes.overview` + `diffScopes.scopes`（[changesReader.ts](../../../../plugins/vcs/src/server/changesReader.ts)、[diffScopes.ts](../../../../plugins/vcs/src/server/diffScopes.ts)、[diff.ts](../../../../plugins/vcs/src/server/diff.ts)） | 22–32 | 启用 `CheckoutTracker` 且无变更时 0，脏刷新 ≤ 3（0 次 `ls-files --others`；`mergeBase === headOid` 时 `target` 复用 `working`） |
| `turnSnapshots`（`before` + `after`）（[turnSnapshots.ts](../../../../plugins/vcs/src/server/turnSnapshots.ts)、[shadowCheckpointStore.ts](../../../../plugins/vcs/src/server/shadowCheckpointStore.ts)） | 19+ | 默认生产模式下 0–4 次捕获调用（接入工作树脏信号时为 0–3；干净工作区 `before` ≤ 2；向用户 `<commonDir>/objects` 写入 0 个对象） |
| `listCheckoutRefs`（[refs.ts](../../../../plugins/vcs/src/server/refs.ts)） | 8 | 1（带 `%(HEAD)`、`%(worktreepath)`、`%(symref)` 的单条 `for-each-ref` + 缓存的 fetch refspecs） |
| `agentContextProvider`（[agentContext.ts](../../../../plugins/vcs/src/server/agentContext.ts)） | 4–5 | 0（纯 Node `resolveRepoFast` + `readHeadFast`） |
| 对象库健康巡检（[repoMaintenance.ts](../../../../plugins/vcs/src/server/repoMaintenance.ts)） | 无 | 健康仓库 0（纯 Node `fs` 探测 + 空闲无损派生索引维护） |

- **与现有架构决策的对账关系：**
  - [Git 与 GitHub 插件](../feature/2026-12-03-git-github-plugins.md) — 部分替代：用按 `commonDir` 组织的 `RepoEngine`、合并后的 CLI 查询与隔离式 `ShadowCheckpointStore`，替代原先基于一次性临时索引并直接写入用户对象库的按轮快照实现以及无节流的按工作区轮询；同时保留 `VcsProvider` 契约、worktree 安全与清理规则、`ctx.cache` 可丢弃按轮摘要元数据语义以及零新增插件 SQLite 表。
  - [从官方目录安装 Git 插件](2026-12-28-git-official-package.md) — 持续有效：`cherry.git` 保持为位于 `plugins/vcs/` 下的纯服务端官方包，仅使用 `@cherrystudio/plugin-sdk/server` 原语（`ctx.paths`、`ctx.query`、`ctx.cache`、`ctx.storage`、`ctx.system`、`ctx.events`），不在宿主 `src/main/` 引入 VCS 领域服务。
  - [在插件 SDK 中分离共享查询与可丢弃键值缓存](2026-12-30-github-server-queries.md) — 持续有效：`ctx.query` 继续作为单次激活内的唯一共享查询所有者，`ctx.cache` 在 Clear Cache 时仍可丢弃；`RepoEngine` 位于 `ctx.query` 加载器下方，负责调度 CLI 访问、缓存基于文件指纹的 Git 元数据并隔离 Checkpoint 对象，不重复承担订阅或缓存代次所有权。
  - [差异审阅状态持久化、布局对齐、筛选、已阅追踪与性能优化](../../proposed/architecture/2026-12-27-diff-review-state-layout-and-performance.md) — 互补协同：该提案拥有渲染进程差异面板状态、布局、延迟加载历史范围及单文件 diff 快路径；本决策拥有主进程 `plugins/vcs` 仓库索引、CLI 命令合并、按 `commonDir` 的并发调度、对象库维护与 Shadow Checkpoint 存储。双方保持 `DiffFileSummary.contentDigest` 与 `agentDiffSourcePoint` 语义一致。

## 限界上下文与领域模型

本架构围绕五个显式概念组织 VCS 服务端状态，清晰绑定到两个物理身份：共享的 **仓库（`commonDir`）** 与各自的 **检出目录（`worktreeRoot`）**。

| 概念 | 身份与生命周期 | 职责 |
| --- | --- | --- |
| `RepoEngine` | `<commonDir>` 的规范真实路径（`repoKey = sha256(normalizedCommonDir).slice(0, 16)`），归属单次插件激活并在空闲 10 分钟后自动回收 | 同一 Git 仓库下主检出目录与所有 linked worktree 共用的单一协调器，持有 `RepoScheduler`、`RepoMetaIndex` 与按检出目录维护的 `CheckoutTracker`。 |
| `RepoScheduler` | 每个 `RepoEngine` 的独立队列 + 插件全局 I/O 信号量 | 强制执行重 I/O 读并发上限（单仓 ≤ 2、全局 ≤ 4）、按 `commonDir` 严格串行化写操作、同键 in-flight 去重、活跃轮次计数以及四级优先级调度（`P0`–`P3`）。 |
| `RepoMetaIndex` | 按 `RepoEngine` 与检出目录维护的纳秒级 `(ino, size, mtimeNs, ctimeNs)` 文件指纹索引 | 通过纯 Node 解析 `.git` 拓扑（`resolveRepoFast`），缓存 `git config --list --show-scope -z`（无 `config.worktree` 时跨 worktree 共享）以及引用/merge-base/目标分支投影。 |
| `CheckoutTracker` 与 `CheckoutMetadataWatcher` | 规范 `<worktreeRoot>` + 单层 `.git` 目录 `fs.watch` | 维护 `dirtyGeneration`（`worktreeGen`、`gitMetaGen`），持有最新 `CheckoutStatusSnapshot`（含共享 `untrackedPaths`），让非活跃后台 worktree 保持静默，抑制自身写操作回声，并将外部 `.git` 变更桥接到 `ctx.query` 失效通知。 |
| `ShadowCheckpointStore` | 由 `<ctx.paths.data>/checkpoints/<repoKey>.git` 与 `<ctx.paths.cache>/vcs/shadow-indexes/<repoKey>/<worktreeHash>.index` 支撑的 `(repoKey, worktreeHash)` 存储 | 将所有按轮快照及带引用锚定的 Turn Git Checkpoint 隔离在插件私有裸仓库中，通过 `objects/info/alternates` 借用 `<commonDir>/objects`，并为每个 worktree 维护一份热持久化影子索引。 |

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
| `plugins/vcs`（[repoEngine.ts](../../../../plugins/vcs/src/server/repoEngine.ts)） | 内存队列、信号量、元数据缓存与取消作用域 | `plugins/vcs` 全部服务端模块 | 严格位于 `plugins/vcs/src/server/` 内；不在宿主 `src/main/` 引入 VCS 服务或新 IPC 通道。 |
| `plugins/vcs`（[checkoutWatcher.ts](../../../../plugins/vcs/src/server/checkoutWatcher.ts)、[changesReader.ts](../../../../plugins/vcs/src/server/changesReader.ts)） | 单层 `.git` `fs.watch` 句柄、防抖定时器、写操作回声抑制与 `dirtyGeneration` 状态 | `vcsProvider`、`changesReader`、`diffScopes`、`gitRefReader`、`agentContext`、`turnSnapshots` | 支撑现有 `ctx.query` 加载器，且仅移除 `idle` 查询以避免打断在途请求。 |
| `plugins/vcs`（[repoMaintenance.ts](../../../../plugins/vcs/src/server/repoMaintenance.ts)、[worktreeProvisioner.ts](../../../../plugins/vcs/src/server/worktreeProvisioner.ts)） | `<commonDir>/objects` 内的派生索引文件（`multi-pack-index`、`commit-graph`）、策略门控的 `incremental-repack` / `pack-refs` 以及托管 worktree 索引标志 | 同一仓库所有 worktree 上的 Git CLI 操作 | 绝不对用户仓库执行 `git gc --prune=now`；绝不修改 `~/.gitconfig`；绝不开启 `core.fsmonitor` 守护进程。 |
| `plugins/vcs`（[shadowCheckpointStore.ts](../../../../plugins/vcs/src/server/shadowCheckpointStore.ts)、[turnSnapshots.ts](../../../../plugins/vcs/src/server/turnSnapshots.ts)） | `ctx.paths.data/checkpoints/<repoKey>.git` 私有裸仓与 `ctx.paths.cache/vcs/shadow-indexes/` 热影子索引 | `turnSnapshots`、Turn Git Checkpoint 原语、`diff.ts`（`turn` 范围） | 绝不向用户 `<commonDir>/objects` 或 `<commonDir>/refs` 写入 blob、tree、commit 或 ref；清理缓存或数据时绝不触碰 `ctx.paths.userAssets` 下的 worktree。 |
| 宿主（`@cherrystudio/plugin-sdk/server`、[DirectoryTreeManager.ts](../../../../src/main/services/file/tree/DirectoryTreeManager.ts)） | 插件激活生命周期、`ctx.paths.{cache,data,userAssets}`、`ctx.query`、`ctx.cache` | `plugins/vcs` 服务端激活实例 | 宿主保持领域无关；`plugins/vcs` 在既有 `SDK ^1.1.0` 兼容性下限（`hostAccess: model.generate`）内平稳发布。 |
| 编码智能体（Pi、Claude Code、Codex、ACP） | 代码修改与用户显式意图的 Git 操作 | 用户 worktree | 绝不承担仓库 packfile 清理、`multi-pack-index`、`commit-graph` 或影子 Checkpoint 存储职责。 |

## 不变量

1. **Checkpoint 零污染用户 Git 仓库。** 按轮快照与 Turn Git Checkpoint 仅将 blob、tree、commit 与 ref 写入 `<ctx.paths.data>/checkpoints/<repoKey>.git`。快照或 Checkpoint 捕获过程对用户的 `<commonDir>/objects`、`<commonDir>/refs`、用户索引或 reflog 不产生任何字节变更。
2. **仅对用户仓库执行无损维护。** `RepoHealthAndMaintenance` 绝不向用户仓库执行清理对象的命令（`git gc --prune=now` 或 `git prune`），绝不修改全局 `~/.gitconfig`，且仅在 `RepoScheduler` 确认该 `commonDir` 无活跃写操作及运行中轮次时执行维护任务。
3. **按 `commonDir` 与全局严格限制 I/O 并发。** 任何 UI 刷新风暴、焦点切换或并行 worktree 轮次都不突破重 I/O 并发上限（默认单仓 ≤ 2、全局 ≤ 4）；非活跃后台 worktree 不执行推测性后台扫盘。
4. **单检出代次内保持单一事实源。** 在同一份 `CheckoutStatusSnapshot` 内，`getStatus`、`diffScopes.scopes` 与 `readDiffSummary` 复用同一份已解析状态与 `untrackedPaths` 列表，不重复执行 `git status` 或 `git ls-files --others`；且当 `mergeBase === headOid` 时，`target` 差异直接复用 `working` 差异结果。
5. **纯 Node 元数据读取的安全回退。** `resolveRepoFast` 与 `readHeadFast` 严格校验文件系统结构，遇到非标准布局（裸仓、符号链接 `.git`、损坏的 `gitdir:` 指针、reftable 后端或虚拟/mock 路径）时自动回退到 `git rev-parse` / `git symbolic-ref`。
6. **缓存层与持久存储严格分离。** 持久化影子索引存放于 `ctx.paths.cache`（当测试夹具省略 `ctx.paths.cache` 时安全回退至 `ctx.paths.data/cache`），在 `Clear Cache` 后透明重建；影子裸仓库存放于 `ctx.paths.data`，跨 `Clear Cache` 保留，在 `Clear Data` / `Uninstall` 时清除，且绝不删除或修改 `ctx.paths.userAssets` 下的用户 worktree。
7. **停用时的确定性资源回收。** 禁用、重载或卸载 `cherry.git` 时，中止所有排队中的 `RepoScheduler` 任务、关闭所有 `.git` `fs.watch` 句柄、清除维护与防抖定时器并释放 `RepoEngineRegistry` 条目，不泄漏文件描述符或在释放后触发失效回调。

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

- **影子索引损坏或被 `Clear Cache` 清除：** 若 `<ctx.paths.cache>/vcs/shadow-indexes/...` 缺失或被 Git 拒绝，`ShadowCheckpointStore` 删除损坏的索引文件、从 `HEAD`（或未出生分支上与仓库对象格式对应的空树）重新初始化一次并完成快照，不中断智能体轮次。
- **路径绑定影子身份、`alternates` 修复与外部 GC 对象丢失：** 由于 `repoKey` 由规范 `commonDir` 路径派生，影子存储按路径绑定；移动仓库目录会打开新的影子存储而非跨路径重映射 Checkpoint。在同一存储内，`ensureShadowRepo` 自动修复缺失或陈旧的 `<shadowRepo>/objects/info/alternates` 条目。若用户自行执行的 `git gc` 回收了经 `alternates` 引用的对象，`restoreCheckpoint` 在改动工作树前校验对象可达性并以 `NOT_FOUND` 快速安全报错。
- **安全 Checkpoint 回滚：** `restoreCheckpoint` 先检查无未解决合并冲突（除非传入 `allowOverwriteConflicts`），检测目标树中与磁盘文件（含 `.gitignore` 忽略文件与超限文件）碰撞的路径，通过 `forceIncludePaths` 拍一张无上限恢复前安全快照以确保每个碰撞文件均可恢复，随后在一次性恢复索引上执行 `git --git-dir=<shadowRepo> --work-tree=<worktreeRoot> read-tree --reset -u <targetTree>`，同时保持非碰撞 `.gitignore` 文件、用户 `HEAD`、分支引用、用户 `.git/index` 与 reflog 完好无损。
- **维护锁冲突或旧版 Git 不支持：** `RepoHealthAndMaintenance` 在健康仓库上直接返回 `healthy` 而不调用能力探测（冷启动健康仓库 0 次 `git --version`），将 `multi-pack-index` 门控在 Git ≥ 2.20、`--task=incremental-repack` 门控在 Git ≥ 2.30、`--task=pack-refs` 门控在 Git ≥ 2.31（2.30 上回退 `pack-refs --all`）、`repack --geometric --write-midx` 门控在 Git ≥ 2.34，对不支持的二级 repack 显式报告能力跳过并保留一级派生索引维护；探测遇忙时保留待执行报告并在下一次空闲窗口立即重试而不浪费 1 小时探针配额；锁冲突进入 30 分钟按仓库退避冷却期。
- **`fs.watch` 不可用或触发 `EMFILE`：** `CheckoutMetadataWatcher` 标记自身降级、关闭失败句柄、施加有界重试退避（默认 30 秒）以避免反复重试风暴，并回退至读取时的 `HEAD`/`index` mtime 核验，不导致激活崩溃。

## 可证伪假设与重审条件

- **合并 Git CLI 调用并引入 `RepoEngine` 后，暂无需引入原生 `libgit2` / `gitoxide` 扩展。** 若在 10 万+ 跟踪文件仓库上稳态 `getStatus` 或热索引 `write-tree` p95 仍超过 150 ms（例如 Windows 进程启动开销），则在 `RepoMetaIndex` 后评估可选 N-API 后端。
- **单层 `.git` 元数据监听加显式工作区脏信号避免了第二套递归工作树 watcher。** 后续宿主若从 [DirectoryTreeManager.ts](../../../../src/main/services/file/tree/DirectoryTreeManager.ts) 暴露只读工作区文件变更订阅，只需调用 `tracker.setWatchingWorktree(true)` + `tracker.bumpWorktree()` 即可自动激活零进程稳态缓存，无需改动 VCS 架构。
- **`objects/info/alternates` 在 Windows、macOS 与 Linux 上均可安全共享对象。** 若 Windows 长路径、UNC 共享或非 ASCII 路径导致 Git 拒绝 `alternates` 条目，则采用规范转义/相对路径格式，或对受影响仓库退化为独立自包含影子对象库。
- **Reftable 仓库（Git 2.45+ 实验性 `extensions.refStorage=reftable`）通过 `reftable/` 目录探测识别**，并自动回退至 CLI `symbolic-ref` / `for-each-ref`。

## 备选方案

1. **让编码智能体在命令变慢时自行检测并执行 `git gc` / `git repack`。** 否决：浪费模型上下文与响应时间，破坏职责边界，且存在误删并行 worktree 或活跃轮次所需松散对象的严重风险。
2. **为所有 worktree 自动开启 `core.fsmonitor=true`。** 否决作为默认方案：Git 内置的 `fsmonitor--daemon` 会为每个 worktree 常驻一个守护进程，10–20 个并行 worktree 会成倍放大内存与 FD 占用；优先使用 worktree 局部 `index.version=4` + `untrackedCache` 配合单层元数据监听。
3. **将 Turn Git Checkpoint 以引用（`refs/cherry/checkpoints/*`）形式直接存入用户的 `.git` 目录。** 否决：把临时 AI 回滚历史混入用户仓库存储，阻止正常 `git gc` 回收 Checkpoint 对象，向普通 `git for-each-ref` 与外部 IDE 泄漏内部引用，并持续撑大用户 `.git/objects/pack`。
4. **立即内嵌原生 Git 库（`nodegit` / `libgit2` / Rust N-API）。** 否决：会给纯服务端官方插件包（见[官方 Git 插件包](2026-12-28-git-official-package.md)）引入跨平台原生二进制分发复杂度；合并冗余 CLI 调用配合热影子索引与 MIDX 维护仅用纯 TypeScript 即消除了约 90% 的进程派生开销。
5. **在托管 worktree 创建时强行向 `<commonDir>/config` 写入 `extensions.worktreeConfig=true`。** 否决：会将 `core.repositoryformatversion` 从 `0` 升至 `1`，可能破坏旧版第三方 Git 工具；直接执行 `git update-index --index-version 4 --untracked-cache` 仅作用于托管 worktree 私有索引，仅在仓库已启用 `extensions.worktreeConfig` 时才追加 `--worktree` 配置。

## 决策

全部实现分四个叠栈 PR 落地在 `plugins/vcs/src/server/` 内，零宿主 `src/main/` VCS 服务、零 SDK 破坏性变更：

1. **阶段 1（`RepoEngine`、`RepoScheduler`、`RepoMetaIndex` 与 CLI 合并 — PR #31568）：**
   - 新增 [repoEngine.ts](../../../../plugins/vcs/src/server/repoEngine.ts)（`GlobalReadSemaphore`、`RepoScheduler`、`RepoMetaIndex`、`CheckoutTracker`、`RepoEngine`、`RepoEngineRegistry`），在 [repo.ts](../../../../plugins/vcs/src/server/repo.ts) 实现纯 Node `resolveRepoFast` 与 `readHeadFast`，并在 [status.ts](../../../../plugins/vcs/src/server/status.ts) 实现 `parsePorcelainV2Status` / `readPorcelainV2Status`。
   - 将 `getStatus` 合并为 1 条 `porcelain=v2` + 纳秒级 mtime 缓存的 `git config --list --show-scope -z`（无 `config.worktree` 时跨 worktree 共享）；在 [vcsProvider.ts](../../../../plugins/vcs/src/server/vcsProvider.ts)、[changesReader.ts](../../../../plugins/vcs/src/server/changesReader.ts)、[diffScopes.ts](../../../../plugins/vcs/src/server/diffScopes.ts) 与 [diff.ts](../../../../plugins/vcs/src/server/diff.ts) 之间共享 `CheckoutStatusSnapshot`（消除重复 `ls-files --others`，`mergeBase === headOid` 时 `target` 复用 `working`）；在 [refs.ts](../../../../plugins/vcs/src/server/refs.ts) 将 `listCheckoutRefs` 合并为带 `%(worktreepath)` 的 1 条 `for-each-ref`（Git ≥ 2.23，exit-129 回退）；并让 [agentContext.ts](../../../../plugins/vcs/src/server/agentContext.ts) 在稳态下 0 进程返回。
2. **阶段 2（`RepoHealthAndMaintenance` 与托管 Worktree 索引优化 — PR #31572）：**
   - 新增 [repoMaintenance.ts](../../../../plugins/vcs/src/server/repoMaintenance.ts)（`probeRepoHealth`、`RepoHealthAndMaintenance`、`configureManagedWorktreeIndex`）及 [settings.ts](../../../../plugins/vcs/src/server/settings.ts) 中的 `git.autoIndexMaintenance`（默认 `'derived-indexes'`）。
   - 纯 Node 巡检健康仓库 0 进程；空闲劣化仓库默认仅运行无损 `commit-graph write --reachable --changed-paths` 与 `multi-pack-index write`；`incremental-repack` / `pack-refs` 受策略与活跃轮次门控；锁冲突退避 30 分钟；[worktreeProvisioner.ts](../../../../plugins/vcs/src/server/worktreeProvisioner.ts) 为新建托管 worktree 自动开启 `index.version=4` 与 `untrackedCache`。
3. **阶段 3（`ShadowCheckpointStore` 与高速增量按轮快照 — PR #31573）：**
   - 新增 [shadowCheckpointStore.ts](../../../../plugins/vcs/src/server/shadowCheckpointStore.ts)，将所有快照与 Checkpoint 对象存入 `<ctx.paths.data>/checkpoints/<repoKey>.git`（经由 `objects/info/alternates` 只读关联 `<commonDir>/objects`），在 `<ctx.paths.cache>/vcs/shadow-indexes/` 维护热影子索引，并提供 `createCheckpoint`、`listCheckpoints`、`restoreCheckpoint` 与 `pruneCheckpoints`。
   - 更新 [turnSnapshots.ts](../../../../plugins/vcs/src/server/turnSnapshots.ts)、[vcsProvider.ts](../../../../plugins/vcs/src/server/vcsProvider.ts)、[diff.ts](../../../../plugins/vcs/src/server/diff.ts)、[settings.ts](../../../../plugins/vcs/src/server/settings.ts) 与 [index.ts](../../../../plugins/vcs/src/server/index.ts)，移除 `detectRepository()` 远端枚举、干净工作区短路取 `HEAD^{tree}`、`worktreeGen` 未变时复用上一轮 `afterTreeOid`、跳过超过 `turnSnapshot.maxUntrackedFileBytes`（默认 5 MiB）的未跟踪文件，并让 `turn` 差异通过 `--git-dir=<shadowRepoDir>` 读取。
4. **阶段 4（`CheckoutMetadataWatcher` 与 `dirtyGeneration` 新鲜度 — 最终叠栈 PR）：**
   - 新增 [checkoutWatcher.ts](../../../../plugins/vcs/src/server/checkoutWatcher.ts)，提供单层非递归 `.git` 元数据监听、防抖失效、活跃写操作回声抑制（`beginMutation`）、`EMFILE` 优雅降级与确定性释放。
   - 更新 [changesReader.ts](../../../../plugins/vcs/src/server/changesReader.ts)、[repoEngine.ts](../../../../plugins/vcs/src/server/repoEngine.ts) 与 [index.ts](../../../../plugins/vcs/src/server/index.ts)，在启用 `dirtyGeneration` 追踪时使无变更 `changes.overview` 与 `scopes` 读取以 0 进程完成，外部提交/切分支/写操作及时刷新且绝不打断在途查询。

## 兼容性与迁移

- **`VcsProvider`、`VersionControlContract` 与宿主 IPC 零破坏性变更：** 全部 4 个阶段均封装在 `plugins/vcs/src/server/` 内部，保持既有 `SDK ^1.1.0` 契约（`plugins/vcs/plugin.json`）。
- **迁移前 `TurnVcsSnapshot` 历史记录无缝兼容：** 既有持久化在 `ctx.cache`（`turn-snapshots:workspace.*`）中、指向用户 `<commonDir>/objects` 的旧树 OID 通过影子裸仓库的 `objects/info/alternates` 透明可读。
- **设置项默认值：** `git.autoIndexMaintenance`（`'derived-indexes'`，已在 [surfaces.ts](../../../../plugins/vcs/src/server/surfaces.ts) 与全部插件语言包中暴露）与 `turnSnapshot.maxUntrackedFileBytes`（`5 MiB`）沿用 [settings.ts](../../../../plugins/vcs/src/server/settings.ts) 的 `settings.<key>` KV 结构，零 SQLite 迁移。

## 后果

- 稳态 Git CLI 进程数整体下降约 90%：`getStatus`（11–18 → 1）、`changes.overview`（22–32 → 已监听且无变更 0 / 脏刷新 ≤ 3）、`listCheckoutRefs`（8 → 1）、`agentContextProvider`（4–5 → 0）、按轮快照捕获（19+ → 默认 0–4 / 接入工作树脏信号 0–3）。
- 按轮快照与未来 Turn Git Checkpoint 对用户仓库写入 0 个松散对象、pack 或引用；退化的多 packfile 仓库在空闲期自动获得无损 `multi-pack-index` 与 `commit-graph` 加速，彻底无需编码智能体介入。
- 影子裸仓库将快照与 Checkpoint 对象隔离于 `ctx.paths.data/checkpoints/`（配合 5 MiB 单文件上限、随 50 轮淘汰释放的 `refs/cherry/turns/*` GC 锚点、轮次淘汰触发的节流空闲 `gcShadowRepo` 及显式 `pruneCheckpoints` API）。
- 单层 `.git` 元数据监听保持极低 FD 占用，严格按 `commonDir` 隔离失效范围（绝不波及无关仓库）、在空闲引擎淘汰时释放句柄，并为主检出与 linked worktree 均发出原生变更事件；待后续宿主接入工作区文件变更信号并调用 `tracker.setWatchingWorktree(true)` + `tracker.bumpWorktree()` 时，即可自动激活 Cherry 外部文件编辑场景下的全零进程稳态缓存。

## 验证

- AC1 — `plugins/vcs/src/server/__tests__/repoEngine.test.ts`：验证单 `commonDir` 读并发 ≤ 2、全局读并发 ≤ 4、`P0`–`P3` 优先级抢占、single-flight 去重与最后等待者取消、按仓库严格写串行（含 `branch.switch` 与 `worktreeProvisioner`）以及非活跃后台 worktree 保持静默。
- AC2 — `plugins/vcs/src/server/__tests__/repoEngine.test.ts` 与 `plugins/vcs/src/server/__tests__/refs.test.ts`：验证纯 Node `resolveRepoFast` 在标准仓库、linked worktree、嵌套新建子仓库重验及含空格/换行路径下以 0 次 Git 进程解析，符号链接 `.git` 回退至 CLI，以及 `agentContextProvider` 以 0 次进程读取分支/分离头上下文。
- AC3 — `plugins/vcs/src/server/__tests__/repoEngine.test.ts` 与 `plugins/vcs/src/server/__tests__/vcsProvider.test.ts`（54/54 通过）：验证稳态 `getStatus` 仅 1 次 `porcelain=v2 --untracked-files=all` 调用、纳秒级 mtime `git config --list --show-scope -z` 缓存与 `config.worktree` 隔离、多 URL 首选语义、删远端 ref 保留 Publish 动作，以及未出生分支、分离头指针、合并冲突、重命名、标签重名与 linked worktree 完整等价性。
- AC4 — `plugins/vcs/src/server/__tests__/repoEngine.test.ts`、`plugins/vcs/src/server/__tests__/refs.test.ts`（40/40 通过）与 `plugins/vcs/src/server/__tests__/gitRefReader.test.ts`（7/7 通过）：验证共享 `CheckoutStatusSnapshot` 下保留完整文件级未跟踪路径、0 次 `ls-files --others`、取消安全的 `merge-base` 缓存、`mergeBase === headOid` 时 `target` 复用 `working`、稳态 `changes.overview` ≤ 3 次调用，以及单条 `listCheckoutRefs` 与 exit-129 回退。
- AC5 — `plugins/vcs/src/server/__tests__/repoMaintenance.test.ts`（7/7 通过）：验证健康仓库 0 次进程纯 Node 探测、退化多 packfile 夹具无损生成 `multi-pack-index` 与 `commit-graph` 且保留悬空松散对象、活跃轮次让路并在 1 小时探针节流下于空闲时立即重试、30 分钟锁冲突退避、旧版 Git 能力门控、UI 设置表单注册以及零 `gc`/`prune`/`--global` 调用。
- AC6 — `plugins/vcs/src/server/__tests__/shadowCheckpointStore.test.ts`（4/4 通过）：验证 `checkpointsRoot` 影子裸仓（同时支持 SHA-1 与 SHA-256 仓库）与 `objects/info/alternates` → `<commonDir>/objects`、`shadowIndexRoot` 热影子索引、用户 `<commonDir>` 零新增对象/pack/引用，以及 `Clear Cache` 删除或索引损坏后的透明重建恢复。
- AC7 — `plugins/vcs/src/server/__tests__/shadowCheckpointStore.test.ts` 与 `plugins/vcs/src/server/__tests__/turnSnapshots.test.ts`（13/13 通过）：验证移除 `detectRepository()` 远端枚举、干净工作区 `HEAD^{tree}` 短路、包含权限位与上限的指纹复用、`skippedOversizedPaths` 透传（纯超限轮次标记为 `incomplete`）、已跟踪变更/重命名/`AD`/新忽略文件的热索引对账，以及默认 0–4（监听时 0–3）次捕获调用且完整捕获输入差异一致。
- AC8 — `plugins/vcs/src/server/__tests__/shadowCheckpointStore.test.ts`：验证带引用锚定的 `createCheckpoint`、对碰撞忽略/超限文件执行无上限备份且可完整回滚的 `restoreCheckpoint`、`pruneCheckpoints` 期间 `refs/cherry/turns/*` 保护、同存储 `alternates` 自动修复、缺失 Checkpoint 时 `NOT_FOUND` 快速安全报错以及仅作用于影子裸仓的 GC。
- AC9 — `plugins/vcs/src/server/__tests__/checkoutWatcher.test.ts`（3/3 通过）与 `plugins/vcs/src/server/__tests__/refs.test.ts`（40/40 通过）：验证同时具备元数据与工作树信号时无变更 `changes.overview` 与 `scopes` 0 次进程完成、多仓失效隔离、主检出与 linked worktree 原生变更事件、空闲引擎淘汰时释放 watcher、有界 `EMFILE` 退避恢复及 `dispose()` 时队列/watcher/定时器彻底回收。
- AC10 — `plugins/vcs/src/server/__tests__/repoMaintenance.test.ts`、`plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts` 与 `pnpm typecheck:node` / `pnpm --filter @cherrystudio/plugin-vcs run build`：验证托管 worktree 启用 `index.version=4` + `untrackedCache` 且不启用 `core.fsmonitor` 或改动主检出目录、仅在 `extensions.worktreeConfig=true` 时写 `--worktree` 配置、独立服务端包干净构建及无损停用回收。
