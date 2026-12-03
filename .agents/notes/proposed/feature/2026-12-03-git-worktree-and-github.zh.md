# Agent Note: Agent Git 独立副本、本地变更与 GitHub PR 工作流

Status: proposed

[English](2026-12-03-git-worktree-and-github.md) | 中文

## Problem

当前在 Git 仓库中运行编程 Agent 任务时，所有会话必须共享磁盘上的同一个工作目录，应用内也缺少面向日常用户的变更审阅、撤销、提交与推送流程，GitHub PR 检查与 Review 评论也和对话割裂：

- 同一仓库下并发或探索性的 Agent 会话会互相覆盖文件，在主目录留下混杂的未提交修改。
- Cherry Studio 缺乏轻量、小白友好的界面来查看单文件 Diff、安全撤销本地修改、编写提交说明并推送分支，用户不得不频繁切回外部 Git 客户端或终端。
- 查看 GitHub PR 状态、失败的 CI 日志和未解决的 Review 评论需要来回切换页面并手动复制粘贴到 Agent 输入框。

## Proposal

为 Agent 会话引入一套分三条 Stack 推进、面向日常用户精简的 Git Worktree 独立副本、本地变更审阅与基于本机 `gh` CLI 的 GitHub PR 联动工作流，同时保持非 Git 工作区完全零打扰。

### 原则与范围边界

- **非单目录 Git 工作区零打扰**：普通对话、非 Git 文件夹与多目录工作区完全隐藏所有 Git、独立副本与 PR 入口；仓库检测只走文件系统，不启动 `git` 进程，也不触发系统命令行工具安装弹窗。
- **弱化术语，渐进引导**：隐藏 Stage/Unstage 与 Worktree 舰队管理等复杂概念，通过「独立副本」开关、默认全选复选框以及单主线渐进按钮（`提交并推送`，推送后自动切换为 `创建 PR`）引导用户完成流程。
- **与现有终端及工作区 PR 栈解耦**：Worktree 目录绝不放入 `feature.agents.system_workspaces`，也不修改 `AgentWorkspaceStorageService`（`#24971`）；右侧 `Git` 面板作为独立 `RightPanelCapability` 薄挂载在 `AgentRightPane.tsx`，不修改 `ArtifactPane` 与 `#24972` 的 `AgentResourceTabs`；一期仅对单目录 Git 工作区开放独立副本（兼容 `#21520` 多目录工作区）；并与 `#21519`（CoW 工作区副本）对齐产品边界，对外可保持统一的「独立副本」开关而在 Git 仓库自动走 Worktree。

### Worktree 存储与数据模型（Stack 1）

- **独立于 `userData` 的受控根目录**：在 `src/main/core/paths/pathRegistry.ts` 注册 `feature.agents.worktrees` 并挂在 `CHERRY_HOME` 下（`~/.cherrystudio/worktrees/<repoName>-<hash8>/<branchSlug>-<shortId>`），避开 macOS `Application Support` 路径空格、Windows 260 字符路径限制以及 `userData` 安全守卫与备份范围。末尾 `<shortId>` 用于避免清理旧副本并保留 workspace 行后，重建同名分支时撞上 `agent_workspace_path_unique_idx` 唯一索引。Windows 下 Git 调用统一携带 `-c core.longpaths=true`。
- **工作区类型与元数据表**：在 `AGENT_WORKSPACE_TYPES` 与 `agent_workspace` 检查约束中增加 `'worktree'`，同步更新 `AgentWorkspaceService` 的查询过滤（`list()` 与选择器仍只返回 `'user'` 类型，Channel 与定时任务禁止选择 `'worktree'`），并在 `prepareAgentSessionWorkspaceDirectory` 中处理 `'worktree'`（行为同 `'user'`，不自动建目录）。新增 `agent_workspace_worktree` 表（`workspaceId` 主键外键 cascade、`parentWorkspaceId` 外键 set null、`repoCommonDir`、`branch`、`baseRef`、`branchCreatedByCherry`、`removedAt`）。
- **级联删除保护**：`agent_session.workspaceId` 配置为 `onDelete: 'cascade'`。清理副本仅删除磁盘目录（及可选分支）并写入 `removedAt`，在仍有会话引用时绝不删除 `agent_workspace` 行；目录已清理或丢失的会话在侧栏标记为「副本不可用」。
- **会话创建与失败回滚**：通过独立 IpcApi 路由（`git.worktree.create_session`）而非 `POST /agent-sessions` 暴露创建，避免 Git 与文件系统副作用走 DataApi 路径；普通会话创建仍走 DataApi 并拒绝 `'worktree'` 来源。`AgentSessionWorkspaceSourceSchema` 增加 `{ type: 'worktree', parentWorkspaceId, branch, baseRef, operationId }`，按 `operationId` 去重重试。先在 SQLite 写事务外异步执行 `git worktree add`，再在 `withWriteTx` 中原子写入 workspace、worktree 元数据与 session；若事务失败则执行 `git worktree remove` 并删除新建分支以完成回滚。
- **创建体验、`.worktreeinclude` 与运行时上下文**：默认生成 `cherry/<slug>` 分支名（支持手改、`git check-ref-format --branch` 校验及重名自动加后缀），默认基于源仓库本地 `HEAD` 或用户所选分支创建（不隐式 `git fetch`）；后台创建展示进度并支持取消，未就绪前可先输入问题、就绪后再发送。通过流式 `git ls-files --others --ignored --exclude-from=.worktreeinclude -z` 并经 `git check-ignore` 二次确认后拷贝 `.worktreeinclude` 匹配的本地忽略文件，跳过指向仓库外的符号链接，并设置文件数、超时与 200 MB 上限。向 Agent 运行时注入上下文提示当前处于独立副本（附基准分支、依赖可能未安装及 `.gitmodules` 子模块提示），禁止修改源仓库目录。
- **安全清理与启动核对**：清理前校验目标路径 `realpath` 严格位于 `feature.agents.worktrees` 下且已登记在 `agent_workspace_worktree`；使用 `git -c core.quotePath=false -c status.showUntrackedFiles=all status --porcelain=v2 --branch -z --ignore-submodules=none` 检查脏文件，并对 Git 忽略的 `.worktreeinclude` 副本做内容比对，结合 `@{u}..HEAD` 或 `<baseRef>..HEAD` 检查未推送提交，并通过 `AgentLifecycleService` 拒绝清理仍有活跃 turn 的副本。存在风险时用白话列出具体条目并要求勾选确认后才加 `--force`；使用 `git worktree remove` 与 `git worktree prune` 清理（仅当分支已推送或已合并时默认勾选「同时删除分支」）。会话移入回收站时保留副本；永久删除时弹窗询问（仅在干净且已推送时默认勾选清理；批量清空回收站只自动清理干净且已推送的副本）。`GitWorktreeService` 作为生命周期服务在启动后延迟核对缺失目录并执行 `git worktree prune`。

### 本地变更、Diff、撤销与提交推送（Stack 2）

- **`gitCli` 封装与 macOS 防弹窗检查**：实现无状态 `gitCli` 单例，通过 `commandResolver` 定位 `git` 并在 Windows 下回退到 `bundledGit`，固定注入 `GIT_TERMINAL_PROMPT=0`、`GIT_OPTIONAL_LOCKS=0` 与 `LC_ALL=C`。在 macOS 若解析为 `/usr/bin/git`，先检查 `xcode-select -p`，失败则判定不可用而不实际调用 `/usr/bin/git`，避免触发系统开发工具安装弹窗。仓库探测仅使用文件系统向上查找 `.git`。
- **右侧薄挂载 `Git` 面板**：在 `AgentRightPane.tsx` 注册独立 `Git` `RightPanelCapability`（带顶栏改动数角标），内设 `变更` 与 `PR` 两个 Tab。通过 `git -c core.quotePath=false status --porcelain=v2 --branch -z --untracked-files=all` 获取变更列表，渲染单栏 Unified Diff（`git diff HEAD -- <literal path>`，兼容无提交空仓库与未跟踪文件全量新增，二进制或超过 1 MB / 5000 行的文件仅显示摘要）。
- **勾选提交、三态撤销与推送**：对勾选文件执行 `git add -A -- <literal paths>`（仅累加工作区有改动的条目，已暂存重命名的 `oldPath` 不再重复 add）与 `git commit -F <msgfile> -- <literal paths>`（重命名文件成对传入 `oldPath` 与 `newPath`）；diff、暂存、提交与撤销一律使用字面量 pathspec（`:(literal)` 或等价写法），避免 `*` 等通配符误伤未勾选文件。「当前目录」模式下若文件同时存在已暂存与未暂存改动则先提示；处于 `MERGE_HEAD` 合并中间态时禁止部分路径提交。单文件撤销需二次确认并分三类处理：HEAD 中存在的文件走 `git restore --source=HEAD --staged --worktree -- ':(literal)<path>'`，仅存在于 index 的新增文件（`A`）或空仓库走 `git rm --cached -- ':(literal)<path>'` 加 `shell.trashItem`，纯未跟踪文件直接走 `shell.trashItem` 进废纸篓。AI 生成提交信息使用当前会话模型一次性生成（不写入历史，Diff 截断上限 20k 字符）。`git push -u <remote> HEAD` 失败时按认证、403 Fork 权限、非快进三类给出白话引导。
- **事件驱动刷新**：不新增 `chokidar` 监听；仅在切换会话、窗口聚焦、Agent 一轮结束、Git 写操作后刷新，并在 Git 面板打开期间订阅现有 `DirectoryTreeManager` 变更事件（500 ms 防抖）；一期不做后台自动 `git fetch`。

### 基于 `gh` CLI 的 GitHub PR 联动（Stack 3）

- **直接复用 `gh` CLI**：`GitHubService` 作为直接导出单例调用 `gh` 子进程（不在主进程读取或缓存 token，一期不预置多余 Provider 抽象）。同时从系统 `PATH` 与 `BinaryManager`（复用 `src/shared/data/presets/binaryTools.ts` 现有 `gh` 预设）查找 `gh`，根据仓库 remote 自动设置 `GH_HOST`，固定注入 `GH_PROMPT_DISABLED=1`、`NO_COLOR=1` 与 `GH_NO_UPDATE_NOTIFIER=1`。
- **三态清晰引导**：区分 `未安装 gh`（调用 `BinaryManager` 一键安装）、`未登录 gh`（提供复制登录命令与「重新检测」；当 `gh` 来自 `BinaryManager` 时复制命令自动带完整可执行路径）与 `已就绪`。前两种状态完全不阻塞本地 Git 与 Worktree。
- **PR 创建、Checks 与 Review 联动**：一次 `gh pr view --json` 拉全 PR 状态，一次 `gh api graphql` 查询未解决的 `reviewThreads`，仅在用户点击「让 Agent 修复」时按需执行 `gh run view <runId> --log-failed`（截取尾部 200 行 / 20 KB），并发控制为单工作区单飞去重加全局上限 4。非交互 `gh pr create` 支持 Draft PR、AI 总结会话与 Diff（不写入历史）以及回退到仓库默认分支（`gh repo view --json defaultBranchRef`）。仅在 `PR` Tab 打开或有运行中 Check 时按 20–30 秒低频轮询。
- **不可信外部内容隔离**：第三方 Review 评论与 CI 日志仅在用户明确点击后填入输入框，必须使用引用块包裹并标注来源（作者、Check 名称、文件与行号），绝不自动发送。

### 分阶段交付：3 条 Stack（共 11 个 PR）

| Stack | 范围 | PR 序列 |
|---|---|---|
| **Stack 1**（`git-worktree`） | Spec 与独立副本会话 | `PR 1.1` Proposed Spec → `PR 1.2` `pathRegistry`、`gitCli`、仓库探测 → `PR 1.3` 数据库 schema 与 migration → `PR 1.4` `GitWorktreeService`、会话创建与清理 IPC → `PR 1.5` 独立副本开关、侧栏归组、顶栏胶囊与清理 UI |
| **Stack 2**（`git-changes`） | 本地变更、Diff、撤销与提交推送 | `PR 2.1` status/diff/undo/commit/push IPC → `PR 2.2` 右侧 `Git` 面板、文件列表、Unified Diff 与撤销 UI → `PR 2.3` 提交、AI 写说明与推送 UI |
| **Stack 3**（`github-pr`） | `gh` PR 联动与 Agent 修复 | `PR 3.1` `GitHubService` 与 `github.*` IPC → `PR 3.2` `PR` Tab 三态引导与创建 PR → `PR 3.3` PR Checks、未解决 Review、注入 Agent 闭环，并将本 Spec 转为 `implemented/` |

## Alternatives considered

- **将 Worktree 放在 `userData` 或 `feature.agents.system_workspaces` 下**：已否决。macOS 下 `userData` 含空格、Windows 易超 260 字符限制，而 `system_workspaces` 会与 `AgentWorkspaceStorageService` 的 `.tar.gz` 归档、孤儿清扫及 `#24971` 直接冲突。
- **一期同时暴露 Stage/Unstage 分区与独立的 Worktrees 管理大页**：已否决。会给普通 Cherry Studio 用户引入过多的 Git 术语和界面复杂度。
- **一期在内存缓存 `gh auth token` 并自建 GitHub HTTP 客户端**：已否决。凭据留在 `gh` 内部更安全，配合单飞去重与并发上限 4，20–30 秒按需轮询的子进程开销可忽略。
- **一期自建 GitHub OAuth 登录流程**：已否决。复用本机 `gh` 即可覆盖现有开发者环境及企业 GitHub，无需维护 OAuth App。
- **为 Git 状态单独挂接新的 `chokidar` 监听**：已否决。仓库已有 `chokidar.close` 阻塞主进程隐患，采用事件驱动加复用 `DirectoryTreeManager` 可避免重复监听。
- **自动把 CI 失败日志或 Review 评论直接发给 Agent 执行**：已否决。公开仓库的评论与日志属于不可信外部输入，必须由用户在输入框确认后再发送。

## Acceptance criteria

- AC1 — 非 Git 文件夹与多目录工作区隐藏全部 Git、独立副本与 PR 入口，且仓库探测仅走文件系统检查，在 macOS `xcode-select -p` 失败时不调用 `/usr/bin/git` 也不触发系统弹窗 (verification: main unit tests; owner: git infrastructure owner)
- AC2 — 创建独立副本会话会在 `feature.agents.worktrees` 下生成带唯一后缀路径的隔离检出，按文件数、超时与 200 MB 上限拷贝 `.worktreeinclude` 匹配文件且不跟随越界符号链接，并在数据库事务失败时回滚目录与新建分支 (verification: main integration tests with real git fixtures; owner: worktree service owner)
- AC3 — 清理副本仅移除目录及可选分支并记录 `removedAt`，不删除 `agent_workspace` 行或级联误删会话；启动核对会将缺失目录标记为不可用并执行 `git worktree prune` (verification: main DB and worktree lifecycle tests; owner: worktree service owner)
- AC4 — 清理前校验 `realpath` 归属与数据库登记，存在未提交、未跟踪、未推送提交或活跃 turn 时拒绝移除直至显式勾选 `--force` 确认；移入回收站保留副本，批量清空回收站仅自动清理干净且已推送的副本 (verification: main unit and lifecycle tests; owner: worktree service owner)
- AC5 — 单目录 Git 新建会话提供「当前目录 / 独立副本」切换、基准与分支编辑及可取消的后台创建进度，侧栏将副本会话归组在源仓库下，并在侧栏与顶栏提供打开目录、清理与不可用状态展示 (verification: renderer component tests; owner: Agent UI owner)
- AC6 — `'worktree'` 类型工作区对用户工作区选择器、Channel 与定时任务保持不可见，同时 Agent 运行时 cwd、文件树与文件守卫指向副本目录并注入独立副本上下文提示 (verification: main data and runtime tests; owner: workspace data owner)
- AC7 — 独立 `Git` `RightPanelCapability` 薄挂载于 `AgentRightPane.tsx` 且不改动 `ArtifactPane`，展示变更文件列表与单栏 Unified Diff，并在二进制、超大文件及空仓库场景下安全降级 (verification: main and renderer tests; owner: git pane owner)
- AC8 — 勾选提交仅以字面量 pathspec 提交被勾选路径（含重命名成对路径，且不回加已暂存重命名的旧路径）并保留未勾选的已暂存改动，本地模式存在混合暂存时给出提示，处于 `MERGE_HEAD` 合并中间态时禁止部分路径提交 (verification: main git service tests covering a glob-character filename and a rename; owner: git infrastructure owner)
- AC9 — 单文件撤销需二次确认并按三类状态处理：HEAD 已跟踪文件走 `git restore` 且使用字面量 pathspec，仅存在于 index 的新增文件或空仓库先 `git rm --cached` 再进废纸篓，未跟踪文件直接通过 `shell.trashItem` 移入废纸篓，且不得影响仅通配匹配的同级文件 (verification: main and renderer tests; owner: git pane owner)
- AC10 — 一次性 AI 提交信息生成使用当前模型且不写入会话历史（Diff 上限 20k 字符），`git push` 按认证、403 Fork 权限与非快进三类给出白话修复引导 (verification: main and renderer tests; owner: git pane owner)
- AC11 — Git 状态在切换会话、窗口聚焦、Agent 一轮结束、Git 写操作后以及打开面板时订阅 `DirectoryTreeManager` 防抖事件刷新，不新增 `chokidar` 监听也不做后台 `git fetch` (verification: main and renderer tests; owner: git pane owner)
- AC12 — `GitHubService` 跨系统 `PATH` 与 `BinaryManager` 探测 `gh` 三态（缺失、未登录、就绪），`BinaryManager` 安装版在可复制登录命令中携带完整路径，依据仓库 remote 设置 `GH_HOST`，且不可用时不阻塞本地 Git (verification: main `execFile` mock tests; owner: GitHub service owner)
- AC13 — `gh` 就绪且本地有已推送提交但无 PR 时，主操作按钮切换为创建 PR，支持非交互创建 Draft PR、目标分支回退及不入历史的 AI 总结描述 (verification: main and renderer tests; owner: GitHub UI owner)
- AC14 — 已有 PR 时展示状态并折叠通过的 Checks、展开失败 Checks 与未解决 `reviewThreads`，仅按需拉取失败日志尾部（200 行 / 20 KB），具备单工作区单飞去重与全局并发上限 4，且仅在可见且有运行中任务时轮询 (verification: main and renderer tests; owner: GitHub service owner)
- AC15 — 点击「让 Agent 修复」或「让 Agent 修改」仅将带来源标注的引用块文本填入底部输入框，绝不自动发送 (verification: renderer component tests; owner: GitHub UI owner)

## Risks

- **Windows 长路径与文件锁**：Windows 下 `node_modules` 或已打开的编辑器/终端占用句柄可能导致 `git worktree remove` 失败；通过 `-c core.longpaths=true`、生命周期排空检查及保留可重试提示缓解，不做强行递归删除。
- **`.worktreeinclude` 宽规则遍历开销**：大仓库中的宽匹配规则可能触发深层未跟踪目录扫描；通过流式读取配合文件数、超时与 200 MB 上限及时中止扫描。
- **第三方内容 Prompt 注入风险**：公开仓库的 PR 评论与 CI 日志可能包含恶意指令；通过仅点击触发、引用块隔离标注来源、日志截断及禁止自动发送降低风险。
- **与 `#21519`（CoW 副本）产品重叠**：若未事先与 `#21519` 责任人对齐，可能出现双入口冲突；需在 `PR 1.5` 合入前完成边界确认。
- **`gh` CLI 版本与 GraphQL 字段差异**：旧版本 `gh` 可能缺少部分 JSON 或 GraphQL 字段；需固定测试过的参数并在字段缺失时降级为浏览器打开 PR 链接。
