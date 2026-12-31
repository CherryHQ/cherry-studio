# Agent Notes

[English](README.md) | 中文

Agent Note 记录维护者可能合理重新讨论的决策：问题、选定行为、落选方案、接受的代价，以及证明结果完整的证据。它是仓库中的决策理由，不凌驾于当前代码。

## 布局与分类

Note 位于 `{lifecycle}/{class}/yyyy-mm-dd-topic.md`。

生命周期：

- `proposed/` — 实现或验证尚未完成的 Spec。
- `implemented/` — 已发布事实，并持续保持事实准确。
- `rejected/` — 被明确否决的提案；只有理由仍能防止可信的重复错误时才保留。

类别：

| Class | Use |
|---|---|
| `feature` | 用户或模型可见能力。 |
| `bug-fix` | 值得长期保留的根因与修复决策。 |
| `simplification` | 删除或合并已有行为与结构。 |
| `architecture` | 已发布源码的所有权与依赖决策。 |
| `process` | 仓库工具、政策与工作流。 |
| `testing` | 测试基础设施与策略。 |

不存在 `refactor` 类别。包含持久删除决策的 refactor 属于 simplification；机械 refactor 不需要 note。

### 初始生命周期选择

Class 描述决策的主题；它不要求每条 note 都从 proposed 开始。根据是否需要 Spec 以及交付状态选择初始结果：

| 变更形态 | 初始结果 |
|---|---|
| 恢复已有契约的局部或机械修改 | 不写 note；在 PR 中声明 `N/A — <reason>`。 |
| 在同一 PR 中交付并验证的持久 bugfix | 直接创建 implemented `bug-fix` note。 |
| 未达到 Spec-first 门槛的小型已完成 testing 或其他持久决策 | 直接在归属 class 中创建 implemented note。 |
| 重大 feature、architecture、process 或 simplification | 实现前创建 proposed Spec。 |
| 任何目标行为、ownership、AC、替代方案或风险需要评审的决策 | 无论 class 为何，都创建 proposed Spec。 |

`N/A` 是 PR 分类，不是 note 生命周期。`rejected` 绝不是初始状态；它记录人类对已有 proposal 的明确裁决。

### 状态转换

```mermaid
stateDiagram-v2
    [*] --> Classify
    Classify --> NoNote: mechanical or existing contract
    Classify --> Proposed: Spec required before implementation
    Classify --> Implemented: durable decision already delivered

    NoNote --> [*]: PR records N/A reason
    Proposed --> Proposed: material edit updates stack and verification
    Proposed --> Implemented: final layer covers every AC
    Proposed --> Rejected: explicit human rejection
    Proposed --> [*]: unmerged exploration has no durable value

    Implemented --> Implemented: keep shipped facts current
    Implemented --> Successor: decision is reversed or fully superseded
    Rejected --> Successor: new evidence reopens the question
    Successor --> Proposed: successor requires a Spec
    Successor --> Implemented: successor is already delivered

    Implemented --> Archived: future only; no longer an active owner
    Rejected --> Archived: future only; rationale absorbed by successor
    Archived --> [*]: historical search only
```

图中的 `Successor` 表示创建一条新的、双向链接的 note；旧的 implemented 或 rejected 记录不会退回 proposed 或 implemented。

## 何时需要 note

每个人工创建的 PR 都在模板中声明 Agent Note 或明确的 `N/A` 原因。自动化创建的 PR（仓库 workflow 与 Dependabot）免除此元数据要求，但不免除常规验证。架构选择、跨模块契约、磁盘/配置/wire format、流程政策、重大 feature 和可能被再次讨论的替代方案都必须写 note。

简单 bugfix 在恢复已有文档契约、且没有引入失败语义、所有权、兼容策略或持久取舍时使用 `N/A`。当修复需要在可信方案间选择、改变持久契约、保护安全/并发/原子性/生命周期，或未来维护者缺少根因时可能合理改回去，就直接写 implemented `bug-fix` note。

优先更新当前归属决策的 note。不要为每个 commit 新建 note，也不要重复 PR 叙述。

## Spec-first stack

重大 feature、architecture、process 和 simplification 按以下顺序进行：

1. 创建底层 Spec PR，只包含 proposed 双语 Agent Note。
2. 为每个验收标准分配稳定的 `AC1`、`AC2` 等标识，并写明验证所有者。
3. Spec PR 创建后即可开始实现；无需等待人类明确 Approval 或先合并 Spec。
4. 使用 `gh-stack` 在该 branch 上堆叠 implementation PR；每层链接 Spec 并列出覆盖的 AC。
5. 行为、所有权、AC、替代方案或风险发生实质变化时，在 Spec branch 修改、重排 stack 并重新运行受影响的检查，无需等待再次 Approval。
6. 中间层保持 note 为 proposed。
7. 满足全部 AC 的最终层把 note 移动并重写为 implemented。

Spec 和实现可以通过 stack 一起评审。现有 PR 评审和合并要求仍然适用。沉默、`CHANGES_REQUESTED` 和讨论都不表示 rejection。

Agent 根据整个 stack 而不是单个 PR 判断生命周期。运行 `gh stack view --json`；退出码 2 只表示当前 checkout 缺少本地 stack 元数据，并不能证明已有 PR 在 GitHub 上是 standalone。按照 `gh-stack` skill 发现并初始化远端拓扑，然后重新运行 view，再对 PR 作出分类。对于 stack，检查当前层及每个 downstack implementation PR，只汇总有实际 verification 支撑的 AC；只有最终层的累计证据覆盖当前 Spec 的全部 AC 时，才转换 note。Stack 同步不代表完成验证：`gh stack sync` 后，对每个存活层重新运行 change scope 和被改写范围影响的检查。

## 文件格式

每条 note 以以下精确 header block 开头，随后是语言切换器：

```markdown
# Agent Note: <title>

Status: <lifecycle>

English | Chinese counterpart: yyyy-mm-dd-topic.zh.md
```

Proposed note 包含：

```markdown
## Problem
## Proposal
## Alternatives considered
## Acceptance criteria
## Risks
```

Acceptance criteria 描述可观察结果，而不是实现任务：

```markdown
- AC1 — <observable result> (verification: unit | renderer | Electron | packaged artifact | docs gate)
```

验收标准条目是机器可读的单行顶层列表项。必须使用上面的精确 `-` 形式；使用其他列表标记、缩进、引用块或跨行内容的条目都会被拒绝。代码块和原始 HTML 不会被视为条目。补充上下文可以写在段落中，或写在不引入其他 AC ID 的列表项中。

Implemented note 包含：

```markdown
## Problem
## Decision
## Alternatives considered
## Consequences
## Verification
```

由 Spec 转换的 note 把每个 AC 映射到实际证据。直接创建的 bug-fix note 可以使用 `Regression`：

```markdown
- AC1 — `<command or test>`: <what regression it catches>
- Regression — `<command or test>`: <what regression it catches>
```

Verification 条目遵循相同的单行顶层列表规则。

Rejected note 保留 `Problem`、`Proposal` 和 `Alternatives considered`，增加 `Rejection rationale`，并使用：

```markdown
Status: rejected — <one-line decisive reason>
```

### Architecture Spec 格式

自 `2026-12-26` 起新建的 `proposed/architecture/` Spec，以及自 `2026-12-29` 起跨 `proposed/`、`implemented/`、`rejected/` 全部生命周期的 `architecture` 与 `feature` 类 note，都必须使用领域优先（Domain-First / DDD）的 Architecture Spec 章节顺序。`bug-fix`、`simplification`、`process`、`testing` 类 note 默认沿用上方 5 节精简模板，且只要包含任一 Architecture Spec 专属章节即自动按此规范校验（涉及跨限界上下文归属、线协议或状态机恢复不变量时建议启用）。领域建模、所有权、不变量、故障恢复与可证伪假设必须位于 `## Alternatives considered` 与 `## Proposal` / `## Decision` 之前：

```markdown
## Problem
## Current behavior and evidence
## Bounded context and domain model
## Ownership and boundaries
## Invariants
## Lifecycle, failure, and recovery
## Falsifiable assumptions and revisit conditions
## Alternatives considered
## Proposal
## Compatibility and migration
## Acceptance criteria
## Risks
```

- 将 Architecture Spec 转为 `implemented` 时，将 `## Proposal` 改写为 `## Decision`，用 `## Consequences` 和 `## Verification` 替换 `## Acceptance criteria` 与 `## Risks`；`## Current behavior and evidence` 与 `## Compatibility and migration` 可省略，或保留在各自的规范位置。
- 将 Architecture Spec 转为 `rejected` 时，保留领域章节、`## Alternatives considered` 与 `## Proposal`，并用 `## Rejection rationale` 替换 `## Acceptance criteria` 与 `## Risks`。
- `verify-agent-note-format.ts` 会拒绝缺失必填章节、空章节、重复标题以及任何违背规范顺序的章节排列。

## 否决与删除

只有明确的人类决策能把 `proposed` 移到 `rejected`。部分否决修改 proposed note 并更新受影响的实现层；讨论中的落选方案留在 `Alternatives considered`。

如果 rejection 理由可以防止可信的重复错误，应在关闭 Spec PR 前转换并合并 rejected note。如果探索没有持久价值，直接关闭未合并 PR，不向仓库增加噪音。Implemented decision 永远不会改标 rejected；应由新 note 取代它。

## 取代关系

新增 note 前，按领域术语、机制名、路径和 rejected alternative 搜索 active note。

- 新决策：创建 note。
- 同一决策：更新当前 owner。
- 部分取代：保持两条 note 当前有效，并双向链接。
- 完全取代：把每个独有理由、替代方案、后果和验证事实移入新 owner。删除旧 note 需要明确人类批准。

不要把 note 改写成不同决策，也不要让 Git history 成为唯一残留理由。

## Archived note

Cherry Studio 在 `.agents/notes/archived/<class>/` 下维护只读封存的 `archived/` 生命周期，由 `.agents/notes/archived/manifest.json` 记录每个归档文件的 SHA-256、`archivedAt`、`disposition` 与 `successor`，并通过根目录 `.rgignore` 从默认代码检索中屏蔽。

只有 `implemented` 或 `rejected` note 有资格归档，且必须满足：

- 已被完全取代，或单点怪癖已下沉为源码 `/** @quirk ... */` 与回归测试（`B1`），或领域不变量已升格为 `docs/dev/references/<domain>/README.md` 中的 `INV-<DOMAIN>-NN`（`B2`），或事故已升格至 `docs/dev/postmortem/`（`B3`），或属于无持久架构权衡的机械/UI 修补（`B4`）；
- 所有独有理由、替代方案、后果与验证事实均已由活跃 successor 吸收；
- 活跃文档中的入链链接已更新为活跃 owner 或归档路径；并且
- 人类已确认归档处置。

`proposed` note 永远不能直接进入 `archived/`。归档已沉淀的 note 时运行：

```bash
pnpm agent-notes:archive --note <implemented|rejected path> --disposition <B1|B2|B3|B4|superseded> --successor "<active doc / INV-* / @quirk / test>"
```

该 CLI 会将英文 note 及已有 `.zh.md` 译文一并移入 `.agents/notes/archived/<class>/`，删除活跃的 `.i18n.yaml` 配对 sidecar，并在 `.agents/notes/archived/manifest.json` 中为所有归档文件写入 SHA-256 封存记录。归档文件保持只读并豁免后续翻译/格式/链接维护；`pnpm docs:check-archived` 负责校验每个封存哈希与磁盘一致。

## 生命周期转换

`proposed → implemented` 会重写为已发布的现在时事实：`Proposal` 变为 `Decision`；计划与 checklist 变为实际 `Consequences` 和 `Verification`。英文、中文和 sidecar 一起移动。

`proposed → rejected` 保留被考虑的内容，增加明确 verdict 与证据，并停止所有 implementation layer。未来带新证据的 proposal 应链接 rejected 记录，而不是擦除它。

`implemented|rejected → archived` 通过 `pnpm agent-notes:archive` 封存已沉淀或已取代的 note，保留所有已有 `.zh.md` 译文，并在 `.agents/notes/archived/manifest.json` 中写入匹配的 SHA-256 记录。

Implemented note 持续同步路径、名称、默认值、所有权、失败和验证。实现与 note 不一致时，应判断代码错误还是事实实现发生变化；不要为了满足过时 prose 而保留更差的实现。

发布生命周期移动前，运行 `pnpm agent-notes:check-transition --base <verified-spec-ref> [--head <ref>]`。检查器允许 `proposed → implemented|rejected`（要求英文、中文和 sidecar 完整移动、implemented 转换逐一映射 Spec 中的全部 AC、rejected 转换提供明确否决理由）以及 `implemented|rejected → archived`（要求保留移动前存在的所有语言文件并在 `archived/manifest.json` 中记录匹配的 SHA-256）。它只校验声明的转换；绝不自行决定 proposal 已被拒绝或 stack 已完成。

## Pairing 与门禁

每条活跃 note（`proposed/`、`implemented/`、`rejected/`）和本 README 都遵循[双语 pairing 契约](../../docs/dev/i18n/README.md)。`.agents/notes/archived/` 下的封存文件豁免后续配对更新。Agent instruction 文件保持仅英文。

运行：

- `pnpm docs:check-notes` 检查格式与生命周期结构。
- `pnpm docs:check-archived` 检查归档 manifest 的 SHA-256 封存完整性。
- 生命周期移动时运行 `pnpm agent-notes:check-transition --base <verified-spec-ref>`。
- 编辑 pair 时运行 `pnpm docs:check-pairing <pair>`。
- 发布文档变更前运行 `pnpm docs:check`。

[已实现的文档治理决策](implemented/process/2026-08-18-docs-governance-and-spec-workflow.md)与[Agent 上下文工程架构决策](implemented/architecture/2026-12-25-agent-context-engineering-architecture.md)共同归属此工作流。
