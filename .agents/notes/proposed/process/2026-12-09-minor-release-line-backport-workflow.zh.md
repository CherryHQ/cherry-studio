# Agent Note: 单活跃 minor 发布线、Milestone 回移与 Commitlint 工作流

Status: proposed

[English](2026-12-09-minor-release-line-backport-workflow.md) | 中文

## 问题

当前发布流程每次都从 `main` 最新提交切出 `release/v<major>.<minor>.<patch>` 分支，且仅在 Draft 窗口期内自动回移 `hotfix:` PR（见[活跃发布线回移说明](../../implemented/process/2026-11-09-active-release-backport.md)与[发布操作手册](../../../../docs/dev/contrib/release-workflow.md)）。由于每个 patch 版本都重新从 `main` 切出，想发一个纯净的修复版本就必须冻结 `main`，否则会把尚未稳定的新特性、重构和数据库迁移一并带入正式版。

随着 Cherry Studio 演进为沙盒化插件宿主平台（[沙盒插件宿主基础](../../implemented/architecture/2026-12-02-sandbox-plugin-host-foundation.md)与[插件模块边界](../architecture/2026-12-02-plugin-module-boundaries.md)），patch 版本必须保持宿主运行时以及 `@cherrystudio/plugin-sdk` / `@cherrystudio/protocol` 契约冻结，避免把 `main` 上尚未定稿的 API 提前泄漏到线上。

降低普通 bugfix 回移的流程摩擦后，会引入两类新风险：语义超范围改动（diff 超出 PR 描述声称的修复边界，或手解冲突时夹带无关代码）以及提交标题不规范。仓库目前缺少自动化 Conventional Commits 与 PR 标题校验，难以在 squash merge 合入 `main` 前强制执行 [AGENTS.md](../../../../AGENTS.md) 中的约定。

本规范落地后，将取代[活跃发布线回移说明](../../implemented/process/2026-11-09-active-release-backport.md)中基于三段版本号（`release/v<major>.<minor>.<patch>`）的目标分支选择规则，同时保留其单活跃发布线不变量、`release-state` 并发锁与写入前复检机制。

## 提案

### 1. 单活跃 `release/v<major>.<minor>` 分支模型

- `main` 继续作为唯一默认开发主干与 Nightly 构建源。所有功能、修复、热修、重构、插件与文档 PR 一律只提向 `main`。
- 活跃发布线采用两段命名 `release/v<major>.<minor>`（匹配 `^release/v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`，例如 `release/v2.3`），与历史三段命名 `release/v<x>.<y>.<z>` 自然隔离。
- 任意时刻仅维护语义 `(major, minor)` 最高的那一条活跃发布分支。从 `main` 切出 `release/v2.4` 后，`release/v2.3` 自动退休，不并行维护多条 minor LTS 分支。
- 代码严格单向流动：`PR -> main -> backport PR -> release/v<X>.<Y>`。工作流与维护者绝不将 `main` 合入发布分支，也绝不将发布分支整分支合回 `main`。

### 2. 发布线双态状态机（`Accumulating` 与 `Releasing`）

活跃发布线无需额外状态文件或仓库变量，仅通过将 `release/v<X>.<Y>` 上 `package.json` 的 `version` 与已发布的 GitHub Release 对比，即可确定性地识别当前所处状态：

| 状态 | 判定条件 | 回移行为 | Push CI 后动作 |
|---|---|---|---|
| `Accumulating` | `v<package.json.version>` 已存在对应的已发布非草稿 GitHub Release | 常规回移仅包含代码改动（绝不触碰 4 个发版元数据文件）；每个源 PR 生成独立的 `backport/v<X>.<Y>/pr-<N>` PR | Push CI 保持分支常绿；[Auto Release Build](../../../../.github/workflows/auto-release-build.yml) 跳过构建派发 |
| `Releasing` | `v<package.json.version>` 尚未有已发布 GitHub Release（由 [Pre Release](../../../../.github/workflows/prepare-release.yml) 提交 `chore(release): prepare v<X>.<Y>.<Z>` 进入） | 阻塞发布的紧急修复聚合到同一主题分支并更新草稿发布说明 | 精确提交的 Push CI 触发 [Auto Release Build](../../../../.github/workflows/auto-release-build.yml) 与 [Release](../../../../.github/workflows/release.yml)；发布完成后自动回落为 `Accumulating` |

同 minor 下的预发布与转正流程（`v2.3.0-rc.1 -> v2.3.0-rc.2 -> v2.3.0 -> v2.3.1`）全程复用同一条 `release/v2.3` 分支。

### 3. `Pre Release` 双路径路由与结构化 `Post Release` 同步

[Pre Release](../../../../.github/workflows/prepare-release.yml) 与 [prepare-release 技能](../../../../.agents/skills/prepare-release/SKILL.md) 根据目标版本 `(major, minor)` 与当前活跃发布分支的关系选择执行路径：

- **切新 Minor 或 Major**（`(target.major, target.minor) > active`）：在冻结的 `main` SHA 上执行并创建 `release/v<X>.<Y>`。提交收集起点 `COLLECTION_BASE` 取 `git merge-base main <上一条发布线的最新已发布tag>`，而不使用后来的 `main` 元数据同步边界（避免漏掉合在旧线 patch 元数据回写之前的 `main` 新提交），排除已带 `backported/v<prev-major>.<prev-minor>` 标签的 PR，并通过两端 diff `git diff --name-status <latest-published-tag> <main-head>` 核对用户可见净变更。
- **同 Minor 推进 Patch 或 RC 转正**（`(target.major, target.minor) == active`）：在冻结的 `release/v<X>.<Y>` HEAD 上直接执行，要求处于 `Accumulating` 状态且相对上次发布 tag 至少有 1 个非元数据提交；patch 直接收集 `release/v<X>.<Y>` 上的 `v<prev-tag>..HEAD`（RC 转正式版时则以上一个已发布稳定版 tag 作为基线），通过 GitHub API 创建经过签名与 DCO 签署的 `chore(release): prepare v<X>.<Y>.<Z>` 提交，仅修改 `package.json`、`electron-builder.yml`、`resources/cherry-studio/release-history.json` 与 `resources/builtin-agents/cherry-assistant/product-manifest.json`。
- **结构化 `Post Release` 同步**：[Post Release](../../../../.github/workflows/post-release.yml) 放弃基于 `merge-base` 的三路补丁（连续发 `v2.3.0 -> v2.3.1 -> v2.3.2` 时必然冲突），改为对 `main` 执行确定性的结构化元数据更新：仅当 `semver.gt(published, main)` 时更新 `package.json` 的 `version`；仅当该版本为最新已发布版本时更新 `electron-builder.yml` 的发布说明；按 semver 降序向 `resources/cherry-studio/release-history.json` 插入或更新稳定版条目；并通过 `pnpm build:builtin-knowledge` 重新生成 `resources/builtin-agents/cherry-assistant/product-manifest.json`。发布完成后同步关闭对应的 GitHub Milestone。

### 4. Milestone 驱动回移与低摩擦修复流程

- 维护者或分流协作者可为任何提向 `main` 的合格 bugfix PR 挂上属于当前活跃 minor 线的 GitHub Milestone（例如 `release/v2.3` 对应 `v2.3.1`），支持合入前设置（`pull_request_target` `closed` 且 `merged == true`）及合入后补设（对已合入 PR 触发 `pull_request_target` `milestoned`）。
- 在 `Accumulating` 状态下，普通 bugfix 保留常规 PR 标题即可，无需手写双语 `release-note` 代码块。
- `hotfix:` 与 `hotfix(<kebab-case-scope>):` 标题继续保留为加急通道，即使未手动挂 Milestone 也会在合入后自动回移，并受发布前门禁强制校验。
- [Backport Release Hotfixes](../../../../.github/workflows/backport-release-fixes.yml) 中的追踪标签统一收敛为发布线维度：`backport/v<X>.<Y>`、`backported/v<X>.<Y>` 与 `backport-failed/v<X>.<Y>`。
- 进入 `Releasing` 状态（Draft 冻结验收期）后，仅阻塞发布的紧急修复应保留当前 patch Milestone；其余非阻塞修复统一顺延至下一个 patch Milestone（如 `v2.3.2`）。
- [Release](../../../../.github/workflows/release.yml) 的发布前门禁会阻止存在未关闭 `release/v<X>.<Y>` PR，或 `main` 上已合入带目标 Milestone / `hotfix` 但缺少 `backported/v<X>.<Y>` 的 PR 时完成发布。

### 5. PR Review 超范围审计、按需 Agent 冲突适配与确定性硬护栏

沿用 [Nightly CI Repair](../../../../.github/workflows/nightly-ci-repair.yml) 与 [Pre Release](../../../../.github/workflows/prepare-release.yml) 验证过的信任边界：只读 Agent 执行（`contents: read`、受限 `--max-turns` 与超时、`--json-schema` 结构化输出、无写权限 token）与受信任控制任务严格隔离，由控制任务负责校验硬护栏、创建签名与 DCO 提交以及打开或更新 PR 和标签：

- **PR Review 阶段语义 Out-of-Scope 审计**（位于 [gh-pr-review](../../../skills/gh-pr-review/references/pr-review.md)，配合 [PR template](../../../../.github/pull_request_template.md)，复用 Reviewer + 独立 Verifier 模式）：
  - 在 PR 审阅阶段执行，避免在干净 backport 时重复跑 LLM 审计：作者在 PR 模板中填写 `Out of scope:` 边界并勾选 `Scope:` 检查项，`/gh-pr-review`（`[B9]`）将 diff 中的每个逻辑代码块与 `PR_TITLE`、`PR_BODY` 及关联 Issue 对照（识别 `drive-by-refactor`、`undocumented-behavior-change`、`unrelated-fix`、`extra-feature`、`conflict-drift`），并由独立对抗 Verifier 检查调用方、类型与测试以消除误报。
  - 在 `main` PR 上：在合入前尽早发现超范围改动（局部顺手改动为 `Medium` 风险，未记录行为变更或高风险无关重构为 `High` 风险），引导作者拆分、回退或补充说明。
  - 在 `release/v*` PR 上（含自动回移、冲突适配及人工 PR）：同步核对所引用的源 PR（存在 `<!-- release-backport-source-pr: N -->` 时），将超出描述或源 PR 范围的 `conflict-drift` 与未说明改动标记为 **High-risk Blocker**。
- **干净补丁零 LLM 快速回移与按需 Agent 冲突适配**（位于 [Backport Release Hotfixes](../../../../.github/workflows/backport-release-fixes.yml)）：
  - 优先执行确定性 `scripts/release/backport-patch.js`（`git apply --3way`）：命中 `already-present` 时直接标记完成；若干净应用，则跳过 LLM 调用，确定性处理 `Releasing` 状态下已提供的双语发布说明并校验硬护栏，直接交由受信任控制任务打开待审 backport PR。
  - 仅当已审阅合入 `main` 的 PR 在 `git apply --3way` 阶段发生 `conflict` 时，`prepare-backport` 才拉起受限只读 Claude Agent 做最小语义冲突适配、运行定向验证（`vitest`、`oxlint`）、记录 `deviationsFromSource` 并上传已验证的 `.patch` 产物（`verified: true`），交由受信任控制任务打开 **Draft** backport PR；未验证通过或 API 故障时安全回退为 `backport-failed/v<X>.<Y>` 并附带诊断信息。
- **确定性硬护栏**（在 [CI](../../../../.github/workflows/ci.yml) 与回移脚本中默认失败关闭，Agent 无法绕过）：
  - 拒绝任何将 `main` 历史合入 `release/v<X>.<Y>` 的合并提交。
  - 对修改 `migrations/sqlite-drizzle/**` 或 `src/main/data/db/schemas/**` 的 `release/v*` PR 默认直接失败拦截，除非维护者施加 `backport-migration-override` 与审批。
  - 拒绝非发版 PR 修改 4 个发版元数据文件（`Releasing` 状态允许更新发布说明除外）、`.github/workflows/**`、`scripts/release/**`、`docs/**` 与 `.agents/**`，除非施加 `backport-override`。
  - 比对源 PR 与 backport PR 的文件差异，暴露人工或 Agent 解冲突时触及的额外文件。

### 6. Commit 与 PR 标题规范检查（`@commitlint/cli`）

- 在 `devDependencies` 中引入 `@commitlint/cli` 与 `@commitlint/config-conventional`，使用统一配置文件 `commitlint.config.mjs`（不引入第三方 `prlint` Marketplace Action）。
- 规则与 [AGENTS.md](../../../../AGENTS.md) 保持一致：包含标准 Conventional Commits 类型及 `hotfix`，`scope-case` 强制为 `kebab-case`，并豁免 `Revert "..."`、`🤖 Daily Auto I18N`、合并提交与自动发版提交。
- 新增轻量级 `pull_request` 检查（监听 `opened`、`edited`、`reopened`、`synchronize`，`permissions: contents: read`，`fetch-depth: 1`），通过 `env:` 经标准输入校验标题（`printf '%s\n' "$PR_TITLE" | pnpm exec commitlint --verbose`），既兼容 fork PR 又防止标题命令注入，保证 squash merge 合入 `main` 的提交历史全部合规。
- 提供 `pnpm commit:lint` 供本地校验提交信息及可选的 PR 提交检查。

### 7. 与功能级 `Experimental / Beta` 及插件架构的边界

- 破坏性或横切面改动（数据库迁移、核心重构、尚未定稿的 `@cherrystudio/plugin-sdk` 或 `@cherrystudio/protocol` 契约）留在 `main`，等待下一次 minor 切线。
- 非破坏性且可干净隔离的新功能，可通过单独的轻量 `Experimental / Beta` 功能开关注册表（或后续 `plugins/*` 启停与成熟度元数据）控制曝光。该开关注册表的实现不在本流程规范范围内，后续按需单独立项说明。

### 8. 交付顺序

按四个堆叠层推进实施：（1）`@commitlint/cli` 配置与 PR 标题检查工作流；（2）发布、回移、护栏与结构化 post-release 脚本及单元测试；（3）GitHub Actions 工作流、`prepare-release` 技能与双语贡献文档更新；（4）只读 Agent Out-of-Scope 审计与冲突适配任务。

## 考虑过的替代方案

- **常驻 `dev` 分支配合 `main` 作为发布分支（GitFlow 变体）**：拒绝，迁移所有贡献者习惯、Nightly/CI 工作流与默认分支设置成本过高，且双向同步易产生分叉与无意义合并提交。
- **并行维护多条 minor LTS `release/v<X>.<Y>` 分支**：拒绝，cherry-pick 漂移、SQLite 迁移冲突与 GitHub 单 PR 单 Milestone 模型在多版本并行下难以扩展。
- **继续从 `main` 切三段命名 `release/v<X>.<Y>.<Z>` 分支**：拒绝，patch 版本无法隔离 `main` 上未稳定的新功能或尚未冻结的插件 SDK 变更。
- **使用第三方 `kevintyj/prlint` Marketplace Action**：拒绝，官方 `@commitlint/cli` 配合仓库自身 lockfile 与 `commitlint.config.mjs` 即可用一行命令通过标准输入校验 PR 标题。
- **仅靠静态路径规则而不引入 Agent 语义 Out-of-Scope 审计**：拒绝，路径规则无法识别普通源码目录内的顺手重构或未声明行为变更。
- **授予 Agent 直接推送分支或合并 PR 权限**：拒绝，必须保持只读 Agent 与受信任控制面之间的安全边界。

## 验收标准

- AC1 — `Pre Release` 针对 minor/major 目标从 `main` 切出两段命名 `release/v<X>.<Y>` 分支，使用基于 `merge-base` 的提交收集（含回移去重与两端 diff 核对）；针对同 minor 的 patch 或 RC 转正目标，在 `Accumulating` 状态下直接在活跃 `release/v<X>.<Y>` 分支准备，不引入后续 `main` 提交。 (verification: 单元测试与发布脚本 fixture；owner: 发布脚本)
- AC2 — `auto-release-build.yml` 与 `release.yml` 解耦分支名（`release/v<X>.<Y>`）与发布 tag（来自 `package.json` 的 `v<X>.<Y>.<Z>`），在 `Accumulating` 状态跳过构建，仅在 `Releasing` 状态派发精确提交构建。 (verification: 工作流契约测试与 `validate-release-state` 单元测试；owner: 发布工作流)
- AC3 — 为即将合入或已合入 `main` 的 PR 挂上活跃 minor 的 Milestone（或合入 `hotfix:` PR）时，复用 `backport-release-fixes.yml` 在 `Accumulating` 状态准备仅含代码的独立 backport PR，在 `Releasing` 状态聚合更新元数据，并通过 `backport/v<X>.<Y>`、`backported/v<X>.<Y>` 与 `backport-failed/v<X>.<Y>` 标签追踪状态。 (verification: 回移目标与补丁单元测试及工作流 fixture；owner: 回移自动化)
- AC4 — `Post Release` 通过结构化更新与重新生成的 `product-manifest.json`，在连续 patch 发布（`vX.Y.0 -> vX.Y.1 -> vX.Y.2`）后零三路合并冲突地将 4 个发布元数据文件同步回 `main`，并关闭已发布的 Milestone。 (verification: 多 patch 元数据同步单元测试；owner: 发布脚本)
- AC5 — 确定性护栏在 `release/v*` PR 上拦截合入 `main`、修改 `migrations/sqlite-drizzle/**` 或 `src/main/data/db/schemas/**` 以及未授权修改发版元数据或控制面文件，除非存在显式维护者豁免。 (verification: 护栏单元测试与 `release/v*` CI 检查；owner: 发布护栏)
- AC6 — `.github/pull_request_template.md`（`Out of scope:` 与 `Scope:` 检查项）与 `/gh-pr-review`（`pr-review.md`、`code-checklist.md`、`teams-review.md` 与 `judgment-matrix.md` 中的 `[B9]` 范围对齐检查）在 `main` PR 审阅时执行语义 Out-of-Scope 审计（在 `teams-review` 中配合独立 Verifier 将 diff 代码块与 PR 标题、正文及关联 Issue 对照），并在 `release/v*` backport PR 上核查相对源 PR 的 `conflict-drift` 或未说明改动，避免在干净回移阶段额外触发 LLM 审计。 (verification: 契约测试与 `/gh-pr-review` / `skills:check` 校验；owner: PR 审阅技能与 PR 模板)
- AC7 — 干净 `git apply --3way` 补丁跳过 LLM 调用并确定性地直接打开待审 backport PR；仅在冲突时拉起受限只读冲突适配 Agent 运行定向检查并上传已验证 `.patch` 产物与差异说明，由受信任任务打开 Draft backport PR，未验证通过或 API 失败时安全回退为 `backport-failed/v<X>.<Y>`。 (verification: 适配校验器 fixture、工作流契约测试与获准冲突运行；owner: 回移自动化)
- AC8 — `@commitlint/cli` 配合共享 `commitlint.config.mjs` 在 `pull_request` 上通过 `env:` 标准输入安全校验 PR 标题（覆盖 fork PR、`hotfix` 类型、`kebab-case` scope 及 bot/revert 豁免）并提供本地提交检查，同时 `branching-strategy.md`、`release-workflow.md` 与 `prepare-release` 技能与交付行为保持一致。 (verification: commitlint 单元测试、CI 工作流检查与文档门禁；owner: CI 与文档)

## 风险

若一条 minor 发布线存活过久，与 `main` 的漂移会推高回移冲突率；保持 2 至 4 周的常规 minor 发布节奏可控制漂移幅度。Agent 语义审阅与冲突适配可能出现误报或遭遇 API 中断；通过独立 Verifier 与 API 故障时安全回退人工回移，可在不阻塞发版的同时由确定性护栏守住硬不变量。仅对已审阅合入 `main` 的 PR 在无写权限 `contents: read` 任务中运行冲突适配 Agent，可限制提示词注入风险。过渡期内严格使用两段正则匹配可隔离历史三段命名 `release/v<X>.<Y>.<Z>` 分支。此外，若用户在 GitHub 界面手工改写 squash 提交标题可能绕过 PR 标题检查，需保持 GitHub 默认 squash 标题为 PR 标题并在合入前由审阅人核对。
