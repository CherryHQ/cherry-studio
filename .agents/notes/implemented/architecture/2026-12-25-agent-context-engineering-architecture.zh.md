# Agent Note: 编译期校验的文档治理、知识生命周期与智能体上下文工程架构

Status: implemented

[English](2026-12-25-agent-context-engineering-architecture.md) | 中文

## 问题

Cherry Studio 当前的文档与 Agent Note 基础设施无法在结构层面阻止代码、不变量与文档 prose 之间的漂移，也无法在修改代码前向人类开发者和任意 Coding Agent 提供有界、高信噪比的上下文。

随着仓库规模持续扩大，四个相互耦合的结构性缺陷日益突出：

1. **正则与路径存在性检查无法捕获语义漂移。** 现有文档门禁仅检查相对 Markdown 链接与 frontmatter `sources` 目录在磁盘上是否存在。导出符号改名、类型签名变化、失效的反例、重复声明的领域不变量以及过时的代码示例都会静默通过 CI。
2. **生命周期互不兼容的知识混在同一个扁平空间里。** 上游 Electron/Chromium/OS/SDK/提供商怪癖滞留在脱离源码的独立 `implemented/bug-fix/` note 中；域 `README.md` 将架构不变量与冗长实现叙述混写；活跃 Agent Notes 持续堆积被取代的历史记录却没有封存归档层。
3. **改前上下文收集依赖手工且无预算边界。** 无论是人类贡献者还是 Coding Agent，都没有确定性的命令把目标源码文件或领域映射到对应的不变量、墓碑提示和就近怪癖，并控制在可预测的 token 预算之内。
4. **先写方案的 Spec 模板与脆弱的 Git 门禁拖慢并行研发。** 在完成边界建模、不变量和可证伪假设之前就以 `## Proposal` 开篇的 Spec 容易过早锁死方案；而 `verify-agent-note-transitions.ts` 的全局重名异常会让主干既有脏状态阻塞无关 PR。

## 现状与证据

基于 `main@8e6af015cce3` 对 `.agents/notes/`、`docs/dev/` 与 `scripts/docsGovernance/` 的实测基线：

| 维度 | 实测基线 | 观察到的失效模式 |
| --- | --- | --- |
| 活跃 Agent Notes 语料 | 546 篇英文 note（`418 implemented`、`128 proposed`、`0 rejected`） | 仅 `implemented/bug-fix/` 就占 286 篇（占全量 52.4%、占 `implemented/` 68.4%），严重污染对活跃架构与功能主责文档的检索。 |
| 提案积压 | 128 篇（`43 architecture`、`69 feature`、`5 process`、`4 simplification`、`4 testing`、`3 bug-fix`） | 过期提案与活跃规范混在默认 `rg` 和智能体检索结果中。 |
| 转换检查器脆弱性 | `feature/2026-12-22-cloud-default-model-on-sign-in.md` 同时存在于 `proposed/` 与 `implemented/` | [verify-agent-note-transitions.ts](../../../../scripts/docsGovernance/verify-agent-note-transitions.ts) 中的 `noteMap()` 遇到任何全树重名即直接抛错，阻塞无关 PR（[2026-12-05-acp-v1-completeness.md](../../implemented/architecture/2026-12-05-acp-v1-completeness.md) 已记录同类阻塞）。 |
| 域 README 膨胀 | 25 个域合计 35,503 词；9 个域 README 超过 1,500 词 | `api-gateway/README.md`（7,496 词）、`binary-manager/README.md`（4,100）、`logging/README.md`（3,343）、`chat/README.md`（2,526）、`window-manager/README.md`（1,956）、`utility-process/README.md`（1,890）、`i18n/README.md`（1,840）、`ai/README.md`（1,833）与 `data/README.md`（1,810）将不变量与冗长实现叙述混在一起。 |
| 指令漂移 | `.agents/notes/proposed/AGENTS.md` 与 [Agent Notes 规范](../../README.md) 冲突 | `proposed/AGENTS.md` 仍要求必须先获得人类显式 `APPROVED` 评审才能开始实现，而 `README.md` 已允许 Spec PR 创建后即开始堆叠实现。 |
| 已安装的编译器能力 | `@typescript/native` `7.1.2` 已通过 [typescript-native.mjs](../../../../scripts/typescript-native.mjs) 接入 | 原生 `contentMappers`、`--runExternalCode`、`SpanMapSegment`、`TransformResult.supplemental`、`DiagnosticDirectives` 与 `@typescript/native/sync` 均已安装，但文档治理尚未利用。 |

[2026-08-18-docs-governance-and-spec-workflow.md](../../implemented/process/2026-08-18-docs-governance-and-spec-workflow.md) 此前有意将 `archived/` 层与字数预算延后至规模可测量地证明其必要性。如今活跃 note 已达 546 篇（其中 286 篇 `bug-fix`），且 9 个域 README 超出预算，[Agent Notes 规范](../../README.md) 中定义的全部触发条件均已越线。

## 限界上下文与领域模型

目标架构将文档治理与上下文工程划分为四个显式限界上下文，每类关注点只保留唯一权威归属：

```mermaid
flowchart LR
  subgraph C1["1. Compiler-Verified Docs Kernel"]
    TSD["tsconfig.docs.json"]
    MAP["packages/docs-content-mapper"]
    BUD["docs/dev/doc-budgets.json"]
    TSD --> MAP
    BUD --> MAP
  end

  subgraph C2["2. Knowledge Lifecycle Taxonomy"]
    GL["docs/dev/glossary.md & guidelines/"]
    REF["docs/dev/references/<domain>/README.md"]
    QRK["Source /** @quirk ... */ + tests"]
    ARC[".agents/notes/{proposed,implemented,rejected,archived}/"]
  end

  subgraph C3["3. Pre-Edit Agent Context Engine"]
    CTX["pnpm context"]
    IDX["docs/dev/sources-index.json"]
    SYNC["@typescript/native/sync 1-hop graph"]
    CTX --> IDX
    CTX --> SYNC
  end

  subgraph C4["4. Thin Git-Boundary Governance"]
    PAIR["verify-translation-pairing.ts"]
    FMT["verify-agent-note-format.ts"]
    TRN["verify-agent-note-transitions.ts"]
    SEAL["verify-archived-agent-notes.ts"]
  end

  C1 -->|"type-checks refs, INV-*, type-equiv, ts bad, budgets"| C2
  C3 -->|"reads INV-*, tombstones, @quirk, glossary"| C2
  C4 -->|"enforces Git history, pairing, schema, SHA-256 seal"| C2
```

### 核心领域实体

- **受控文档（Governed Document）**：被 `tsconfig.docs.json` 纳入范围的 Markdown 文件（`docs/dev/references/**/*.md`、`docs/dev/guidelines/**/*.md`、`docs/dev/glossary.md`、`.agents/notes/implemented/**/*.md`、`.agents/notes/rejected/**/*.md`）。每个文档投影为一个主虚拟 TypeScript 模块以及零个或多个独立的 `supplemental` 模块。
- **符号绑定（`@ref`）**：内联代码引用，将文档 prose 绑定到 `src/` 或 `packages/` 中的导出 TypeScript 符号或成员，并通过源码映射段支撑诊断定位与 IDE 导航。
- **领域不变量（`INV-<DOMAIN>-NN`）**：声明在域 `README.md` 中的全局唯一契约，注册到合成全局接口 `CherryInvariantRegistry`，并通过 `Enforced by:` 关联到一个或多个执行测试或 lint 文件。
- **类型等价断言（`ts type-equiv`）**：带有 `from="<path>#<Symbol>"` 的 TypeScript 代码块，在独立的 `TransformResult.supplemental` 编译单元中对实时代码库执行双向类型等价断言。
- **反例指南块（`ts bad`）**：位于 `docs/dev/guidelines/` 下的反模式代码块，携带协议原生 `DiagnosticDirectives` 期望规则（`policy: 1`），持续验证该反模式仍能触发类型检查报错。
- **源码怪癖注解（`@quirk`）**：就近写在防御性分支或绕过逻辑上方的有界（≤ 6 行）结构化 JSDoc 块，包含 `@quirk`、`@why` 与 `@revisit`，并配套回归测试。
- **封存归档记录（Sealed Archive Record）**：位于 `.agents/notes/archived/` 下的冻结历史 note，在 `.agents/notes/archived/manifest.json` 中记录其 SHA-256 摘要、分流处置（`B1`–`B4` 或 `superseded`）以及活跃后继指针。
- **上下文包（Context Pack）**：由 `pnpm context` 为目标文件路径或领域输出的确定性 ≤ 1,500 token 压缩摘要，聚合领域不变量、废弃墓碑、目标与 1-hop `@quirk` 注解以及相关词汇表/指南指针。

## 所有权与边界

| 产物或关注点 | 权威归属 | 强制执行方式 | 明确的非归属方 |
| --- | --- | --- | --- |
| 代码 ↔ 文档符号/路径完整性、`INV-*` 全局唯一性、`ts type-equiv`、`ts check`、`ts bad`、域 README 字数预算 | `packages/docs-content-mapper` + `tsconfig.docs.json` | `pnpm docs:check-types`（`@typescript/native` 7.1.2） | `tsconfig.node.json`、`tsconfig.web.json`、`tsconfig.e2e.json`、正则链接脚本 |
| 通用语言与跨模块防御性模式 | `docs/dev/glossary.md`、`docs/dev/guidelines/` | `pnpm docs:check-types`（`ts bad`）、`verify-translation-pairing.ts` | 可由 `scripts/lint/` 机械表达的规则（G.3：必须进 Oxlint，绝不留作纯文档） |
| 现行领域契约（`Ownership & ACL`、`Domain Model`、`INV-*`、1–3 行 `Deprecated & Anti-patterns` 墓碑） | `docs/dev/references/<domain>/README.md` | `docs-content-mapper`（1,500 词上限 + `doc-budgets.json` 棘轮） | 详细线协议、分步内部实现与历史 PR 叙述（归属同级子文档或 Agent Notes） |
| 单点上游怪癖（Electron/Chromium/OS/SDK/提供商） | 源码 `/** @quirk ... */` + 同位置回归测试 | AST `@quirk` lint/格式检查 + 单元/集成测试套件 | 独立的 `.agents/notes/implemented/bug-fix/` note |
| 活跃决策理由（Spec、已交付决策、否决方案） | `.agents/notes/{proposed,implemented,rejected}/`（双语 EN + ZH + `.i18n.yaml`） | `verify-agent-note-format.ts`、`verify-agent-note-transitions.ts`、`verify-translation-pairing.ts` | `tsconfig.docs.json` 不编译 `proposed/`（提案描述尚未落地的代码） |
| 冻结历史理由 | `.agents/notes/archived/` + `archived/manifest.json` + 根目录 `.rgignore` | `verify-archived-agent-notes.ts`（SHA-256 封存校验） | 豁免翻译配对、格式、链接与 `tsconfig.docs.json` 检查 |
| 改前智能体上下文组装 | `pnpm context` CLI | 单元测试 + token 预算契约测试 | 在 `AGENTS.md` 中手工维护的重复摘要 |
| 活跃文档双语配对 | `scripts/docsGovernance/verify-translation-pairing.ts` + `translation-pairing.manifest.json` | `pnpm docs:check-pairing`（暂存区 `--cached` + 工作区） | `.agents/notes/archived/**` 与仅英文的 `AGENTS.md` 指令文件 |

### 显式流程边界

- **编译器隔离**：`tsconfig.docs.json` 是独立工程，绝不加入根目录 `tsconfig.json` 的 `references`，也绝不并入 `tsconfig.node.json` / `tsconfig.web.json`，确保日常应用类型检查（`tsrs`）零 content-mapper 开销。
- **双语配对范围**：所有活跃文档（`proposed/`、`implemented/`、`rejected/` 以及包含 `glossary.md` 和 `guidelines/` 在内的活跃 `docs/dev/` 根目录）全程保持双语（`EN + ZH + .i18n.yaml`），让海内外开发者和 Coding Agent 都能以任一语言学习和使用该体系。只有封存后的 `.agents/notes/archived/` 退出后续翻译维护。
- **G.3 优先入 Lint 原则**：向 `docs/dev/guidelines/` 新增条目前，必须先判断 Oxlint（`scripts/lint/`）能否机械拦截该模式；若能，则实现 lint 规则；`docs/dev/guidelines/` 仅保留依赖类型系统或架构上下文判断且配有 `ts bad` 反例的模式。

## 不变量

- `INV-CTX-01` — `tsconfig.docs.json` 与 `tsconfig.node.json`、`tsconfig.web.json` 及 `tsconfig.e2e.json` 严格解耦，日常应用编译绝不执行外部 content mapper。（执行保障：`tsconfig.docs.json` 与 `scripts/validation/plan.mjs` 测试）
- `INV-CTX-02` — `packages/docs-content-mapper` 绝不通过 `TransformResult.diagnostics` 报告跨文件或语义校验；所有跨文件路径、符号、`INV-*` 与类型检查均投影为虚拟 TypeScript 语法，避免 TS 7.1.2 在 `TransformResult.diagnostics` 非空时像语法错误一样短路语义检查。（执行保障：`packages/docs-content-mapper` 协议单元测试）
- `INV-CTX-03` — 每个声明在域 `README.md` 中的 `INV-<DOMAIN>-NN` 通过 `CherryInvariantRegistry`（使用 `SpanMapKind.Atom` 覆盖含引号属性名）在全仓保持全局唯一，且每条 `Enforced by:` 路径均在编译期可解析。（执行保障：`packages/docs-content-mapper` + `pnpm docs:check-types`）
- `INV-CTX-04` — `ts type-equiv` 与 `ts check` 代码块仅通过按文件隔离的 `TransformResult.supplemental` 输出编译，不引入任何中心生成 manifest 文件，从结构上消除并行 PR 合并冲突。（执行保障：`packages/docs-content-mapper` 单元测试）
- `INV-CTX-05` — `docs/dev/guidelines/` 下的每个 `ts bad` 代码块都附带 `policy: 1`（期望诊断）的 `DiagnosticDirectives` 条目，一旦反模式不再触发类型检查错误即刻在 CI 失败。（执行保障：`packages/docs-content-mapper` + `pnpm docs:check-types`）
- `INV-CTX-06` — `docs/dev/references/<domain>/` 下的每个域 `README.md` 字数必须 ≤ 1,500 词（不含 YAML frontmatter 与代码围栏），或严格不超过 `docs/dev/doc-budgets.json` 中只减不增的基线棘轮。（执行保障：`packages/docs-content-mapper` + `doc-budgets.json` 测试）
- `INV-CTX-07` — `.agents/notes/archived/` 下的每个文件均由 `.agents/notes/archived/manifest.json` 中的 SHA-256 摘要封存，由根目录 `.rgignore` 排除出默认检索，并从活跃配对、格式、链接与文档编译器门禁中排除。（执行保障：`verify-archived-agent-notes.ts` + `verify-translation-pairing.ts` 测试）
- `INV-CTX-08` — 活跃 Agent Notes（`proposed/`、`implemented/`、`rejected/`）与范围内的 `docs/dev/` 文档保持完整 `EN + ZH + .i18n.yaml` 三元组；`archived/` 是唯一豁免配对的生命周期。（执行保障：`verify-translation-pairing.ts`）
- `INV-CTX-09` — `verify-agent-note-transitions.ts` 绝不因 `mergeBaseSha` 中未被改动的历史重名条目而中止，同时始终拦截任何在 `headSha` 中引入新跨生命周期重名条目的 PR。（执行保障：`verify-agent-note-transitions.test.ts`）
- `INV-CTX-10` — `pnpm context` 输出上限为 1,500 token（或显式 `--max-tokens`）的确定性上下文包，按固定优先级裁剪：归属域 `INV-*` 与墓碑、目标文件 `@quirk` 块、1-hop 导入 `@quirk` 块、词汇表/指南引用。（执行保障：`pnpm context` 单元测试）

## 生命周期、故障与恢复

### Content Mapper 生命周期与错误处理

1. **启动（`initialize` / `openProject`）**：当以 `--runExternalCode -p tsconfig.docs.json` 调用时，TS 7.1.2 拉起 `packages/docs-content-mapper`。`initialize` 协商 `positionEncoding: "utf-16"` 与 `diagnosticSource: "cherry-docs"`。`openProject` 校验 `options`（含 `budgetsPath`），将 `docs/dev/doc-budgets.json` 哈希为 `configIdentity`，并在 `watchedFiles` 中返回 `[budgetsPath]`。非法选项通过结构化 `optionDiagnostics` 报告，而不抛出未捕获异常。
2. **单文件转换（`transform`）**：
   - **frontmatter 格式错误或 `@ref` / `INV-*` / `ts type-equiv` 头部语法错误**：在 Markdown 源码的精确 UTF-16 偏移处发出 mapper `Diagnostic`（`cherry-docs(9002..9004)`）。由于 TS 7.1.2 将 mapper 诊断视同语法错误并短路该文件的语义检查，mapper 仍返回语法合法的空文本 `text: "export {}\n"`，并将 mapper 诊断严格限定在单文件语法/预算违规上。
   - **不可解析的 `sources:` 路径、缺失的 `@ref` 符号、断链相对链接或断链 `Enforced by:` 路径**：全部投影为虚拟 `import type` 语句（绝不发 mapper `Diagnostic`），使 TS 7.1.2 在单轮编译中求值全部绑定并在同一轮报告全部错误（`TS2307`、`TS2305`、`TS2717`）。
   - **字数预算超标**：仅在无语法错误时于超标域 `README.md` 第 1 行报告 `cherry-docs(9005)`，或在存在语义检查时通过不短路主模块的独立预算通道报告（参见「可证伪假设与重审条件」与「提案」§1.5：预算错误通过独立的轻量 `supplemental` 单元或同配置校验输出，保证字数超标永远不会掩盖同文件中的断链 `@ref`）。
   - **Mapper 崩溃或漏传 `--runExternalCode`**：`pnpm docs:check-types` 以非零退出码终止并明确提示入口包装脚本（`scripts/docsGovernance/check-docs-types.mjs`），绝不静默跳过编译。

### 归档封存与恢复

- **封存（`implemented|rejected → archived`）**：经人工审批的归档批次将文件移入 `.agents/notes/archived/<class>/`，在 `archived/manifest.json` 中记录每个文件的 SHA-256、分流类型（`B1`–`B4` / `superseded`）与活跃后继，并移除 `implemented/` 或 `rejected/` 中的源三元组。
- **篡改检测**：未经更新 manifest 而修改已封存文件会直接触发 `verify-archived-agent-notes.ts` 失败。若需重新讨论已定型决策，应创建新的活跃 note 并链接归档记录，而非解冻旧文件。
- **审查后删除（B4 清理）**：清理低价值 UI 或机械归档 note 时，在人工评审的 PR 中原子删除归档文件及其对应的 `manifest.json` 条目；`verify-archived-agent-notes.ts` 拒绝孤立 manifest 行或未入清单的文件。

### `pnpm context` 降级与恢复

- **工作区中存在无法完整解析的 TypeScript 文件**：`@typescript/native/sync` 仍可从不完整 AST 中提取有效导入声明；若目标文件完全无法解析，`pnpm context` 自动降级为 `docs/dev/sources-index.json` 路径前缀匹配加上 `@quirk` 注释正则扫描，并输出 `warnings` 横幅提示导入图已降级，绝不静默失败。
- **领域过大或扇出过多**：当收集到的块超出 1,500 token 预算时，`pnpm context` 严格按最低优先级向上裁剪（指南 → 词汇表 → 1-hop `@quirk` → 目标 `@quirk`），并在末尾附加紧凑的 `Omitted (budget exceeded)` 路径列表，供智能体按需拉取。

## 可证伪假设与重审条件

| ID | 假设 | 证伪测试 / 度量指标 | 重审条件 |
| --- | --- | --- | --- |
| A1 | `pnpm docs:check-types` 在全量受控文档语料上热运行 ≤ 5 s、冷运行 ≤ 15 s，且不影响应用类型检查。 | 在 Layer 2 与 Layer 4 的 CI 和本地环境中实测 `pnpm docs:check-types` 耗时与内存。 | 若冷运行超过 15 s 或内存超过 2 GiB，则按域分片 `tsconfig.docs.json`，或通过声明边界切断对深层 `src/` 实现体的传递检查。 |
| A2 | `@typescript/native` 7.1.2 的 `contentMappers` JSON-RPC 协议（`initialize`、`openProject`、`transform`、`supplemental`、`diagnosticDirectives`、`SpanMapSegment`）在 TypeScript 7.1.x 补丁版本间保持稳定。 | 在 `packages/docs-content-mapper` 中针对 `node_modules/@typescript/native/schemas/contentmapper.schema.json` 建立协议一致性测试。 | 若上游 TS 7.x 版本破坏 content-mapper 协议，将协议适配隔离在 `packages/docs-content-mapper/src/protocol/` 中，并以 mapper 测试作为 TS 升级门禁。 |
| A3 | 保持 `proposed/` 双语（`EN + ZH + .i18n.yaml`）对海内外贡献者具有净收益，不会拖垮 Spec 迭代。 | 在 Layer 2–4 期间跟踪 `proposed/` PR 的配对改动成本与评审耗时。 | 仅在有可测量数据证明双语配对严重阻塞 Spec 迭代且获维护者共识时重审；未经后继 Spec 绝不静默取消配对。 |
| A4 | 源码就近的 `/** @quirk ... */` 块（≤ 6 行）比独立 `implemented/bug-fix/` note 更具可读性且更抗重构衰减。 | 在 Layer 3–4 抽检 20 条已迁移的 `bug-fix` 条目，统计重构留存率与 `pnpm context` 命中率。 | 若 `@quirk` 注释在热点函数中造成视觉噪音或单文件频繁超过 3 块，则引入同级 `<module>.quirks.ts` 或更严格的合并规则。 |
| A5 | 1,500 token 预算足以让 `pnpm context` 在 > 90% 的修改场景中无截断地交付全部 `INV-*`、墓碑和直接怪癖。 | 在 Layer 3 中对 `ai/`、`api-gateway/`、`data/`、`ipc/` 下 30 个代表性文件实测 `pnpm context`。 | 若 > 10% 的目标出现 `INV-*` 截断，则将默认预算提高到 2,000 token 或收紧不变量表述长度。 |

## 考虑过的替代方案

- **继续扩展正则/AST 脚本（`check-doc-links.ts`、`verify-doc-frontmatter.ts`、自定义符号 grep）。** 否决：正则与临时 AST 遍历无法解析 TypeScript 路径别名（`@shared/*`、`@renderer/*`）、重导出链、泛型类型等价性或 `ts bad` 反例断言，也无法在 `.md` 与 `.ts` 之间提供 IDE Go to Definition / Find All References / Rename。
- **把 `contentMappers` 直接合并进 `tsconfig.node.json` 和 `tsconfig.web.json`。** 否决：应用类型检查由 `tsrs` 执行（不运行 TS 7.1 外部 content mapper）且必须维持低延迟；隔离 `tsconfig.docs.json` 既不拖慢日常代码编译，又能为文档提供完整的 TS 7.1.2 校验。
- **生成中心清单文件（`docs-typecheck.gen.ts`）汇总全部代码块与不变量。** 否决：单一入库生成文件会在并行 PR 中制造持续的合并冲突。TS 7.1.2 的 `TransformResult.supplemental` 与全局接口声明合并（`CherryInvariantRegistry`）彻底消除了共享清单。
- **取消 `proposed/` 或活跃 `docs/dev/` 的中文配对。** 否决：Cherry Studio 的目标是打造面向海内外开发者与任意 Coding Agent 的标杆级双语软件工程体系。只有冻结后的 `.agents/notes/archived/` 退出双语维护。
- **直接批量删除全部 286 篇 `implemented/bug-fix/` note。** 否决：其中大量条目保存了来之不易的 Electron、Chromium、OS、SDK 与提供商绕过原因，直接删除会导致后续维护者或智能体在不知情下回退修复。B1–B4 分流将上游怪癖下沉到源码（`@quirk` + 回归测试），并将系统性规则升格为域 `INV-*` 不变量。
- **用 `TransformResult.diagnostics` 报告跨文件引用错误。** 否决：已在 `@typescript/native` 7.1.2 实测验证，非空 mapper `diagnostics` 会像语法错误一样短路同轮语义检查。跨文件校验必须投影为虚拟 TypeScript 代码。

## 决策

整套架构已在分支 `docs/agent-context-architecture-v2` 上按四个有序层次完整落地。

### 1. TS 7.1.2 编译期防漂移内核（`packages/docs-content-mapper` + `tsconfig.docs.json`）

#### 1.1 工作区包与 `tsconfig.docs.json` 配置

- 创建私有工作区包 `packages/docs-content-mapper`（`@cherrystudio/docs-content-mapper`，不对外发布），其 `package.json` 声明如下：

```json
{
  "name": "@cherrystudio/docs-content-mapper",
  "private": true,
  "type": "module",
  "typescript": {
    "contentMapper": {
      "exec": ["node", "./dist/cli.mjs"],
      "extensions": [".md"],
      "dynamicConfig": true
    }
  }
}
```

- 创建根目录 `tsconfig.docs.json`（严格排除在 `tsconfig.json` 的 `references` 之外），继承基础路径别名（`@renderer/*`、`@shared/*`、`@application`、`@logger`、`@cherrystudio/*`），启用 `noEmit: true`、`skipLibCheck: true`、`moduleResolution: "bundler"`，并配置：

```json
{
  "contentMappers": [
    {
      "package": "@cherrystudio/docs-content-mapper",
      "extensions": [".md"],
      "include": [
        "docs/dev/references/**/*.md",
        "docs/dev/guidelines/**/*.md",
        "docs/dev/glossary.md",
        "docs/dev/glossary.zh.md",
        ".agents/notes/implemented/**/*.md",
        ".agents/notes/rejected/**/*.md"
      ],
      "options": {
        "budgetsPath": "docs/dev/doc-budgets.json",
        "invariantRegistryInterface": "CherryInvariantRegistry"
      }
    }
  ],
  "include": [
    "docs/dev/references/**/*.md",
    "docs/dev/guidelines/**/*.md",
    "docs/dev/glossary.md",
    "docs/dev/glossary.zh.md",
    ".agents/notes/implemented/**/*.md",
    ".agents/notes/rejected/**/*.md"
  ],
  "exclude": [
    ".agents/notes/archived/**",
    ".agents/notes/proposed/**",
    "docs/website/**",
    "node_modules/**",
    "out/**",
    "dist/**"
  ]
}
```

- 提供 `pnpm docs:check-types`（`node scripts/docsGovernance/check-docs-types.mjs`），调用 [typescript-native.mjs](../../../../scripts/typescript-native.mjs) 导出的 `nativeTypeScriptCli`，执行 `--noEmit --runExternalCode -p tsconfig.docs.json`。

#### 1.2 JSON-RPC 生命周期与 Span 映射规则

Mapper 实现 `node_modules/@typescript/native/schemas/contentmapper.schema.json` 定义的四个方法：

1. `initialize`：返回 `{ positionEncoding: "utf-16", diagnosticSource: "cherry-docs" }`。
2. `openProject`：相对 `path.dirname(configFileName)` 解析 `options.budgetsPath`，校验 JSON schema，配置非法时返回 `optionDiagnostics`（`code: 9006`），合法时返回 `{ configIdentity: sha256(budgetsContent), watchedFiles: [absBudgetsPath] }`。
3. `transform`：使用 `gray-matter` + `remark-parse` + `remark-gfm` 解析 Markdown，生成主 `MappedOutput`（`extension: ".ts"`）、独立 `supplemental: SupplementalOutput[]`，并仅在存在语法违规时返回结构化诊断。
4. `closeProject`：释放工程句柄状态并返回 `null`。

Span 映射保真度遵循 `SpanMapKind`：
- `0`（`Verbatim`）：精确 1:1 标识符或代码体投影（`@ref` 符号名、`ts type-equiv` / `ts check` / `ts bad` 代码体），使 Hover、Go to Definition、Find All References 与 Rename 在 `.md` 和 `.ts` 间双向贯通。
- `1`（`Atom`）：整体 token 投影（`sources:` 模块路径、相对链接目标、`CherryInvariantRegistry` 中含引号的 `'INV-...'` 属性名），使编译器诊断精准落位到 Markdown 原文 token。

#### 1.3 五条编译期绑定

1. **Frontmatter `sources:`、内联 `@ref` 与相对 Markdown 链接**：
   - **Frontmatter `sources:`**：每个文件路径条目编译为 `import type * as __src_N from '<relPath>'`（模块路径采用 `SpanMapKind.Atom`）。目录条目解析到目录哨兵或虚拟导入，删除已文档化目录或文件时即刻触发编译错误（`TS2307`）。
   - **内联 `@ref`**：行内代码中的规范语法为 `` `@ref <repo-relative-path>#<ExportedSymbol>` `` 或 `` `@ref <repo-relative-path>#<ExportedSymbol>.<member>` ``。投影结果：

```ts
import type { ExportedSymbol as __ref_0 } from '../../../src/path/to/file.ts'
type __ref_0_member = __ref_0['member']
```

   - 符号标识符段采用 `SpanMapKind.Verbatim`（0），路径段采用 `SpanMapKind.Atom`（1）。
   - **相对 Markdown 链接**：指向 `.md`、`.ts`、`.tsx`、`.mts`、`.cts`、`.js` 或 `.mjs` 的链接（排除 `http(s):`、`mailto:`、`#anchor` 与 `<placeholder>` 示例）投影为 `import type {} from '<target>'`（链接目标采用 `SpanMapKind.Atom`）。静态非模块资源（`.png`、`.svg`、`.json`、`.yaml`）通过文件系统存在性或 JSON 模块导入验证，避免对二进制资源误报 `TS2307`。
2. **领域不变量注册表（`INV-<DOMAIN>-NN`）**：
   - `docs/dev/references/<domain>/README.md` 的 `## Invariants` 章节采用如下规范语法：

```markdown
- `INV-AI-01` — Each topic owns at most one active root stream at a time. (Enforced by: `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`)
```

   - 语法规则：ID 匹配 `/^INV-[A-Z0-9]+(?:-[A-Z0-9]+)*-\d{2}$/`；`(Enforced by: ...)` 包含一个或多个逗号分隔的反引号仓库相对路径，可选附带 `#ExportedSymbol`。
   - 在主 `MappedOutput` 中的投影：

```ts
declare global {
  interface CherryInvariantRegistry {
    'INV-AI-01': 'docs/dev/references/ai/README.md'
  }
}
import type {} from '../../../src/main/ai/streamManager/__tests__/AiStreamManager.test.ts'
```

   - 使用 `SpanMapKind.Atom`（1）覆盖整个含引号属性名 `'INV-AI-01'` 并映射回 Markdown 中的 `INV-AI-01` 区间。由于任意两个域 README 声明相同 `INV-*` 键时会产出不同的字面量路径类型，TS 7.1.2 会原生在两处冲突的 Markdown 行上精准报出 `TS2717`。
3. **可执行类型等价断言（`ts type-equiv`）与编译校验代码块（`ts check`）**：
   - `ts type-equiv` 围栏头部语法：```` ```ts type-equiv from="<repo-relative-path>#<Symbol>" [as="<LocalTypeName>"] ````（省略 `as=` 时，mapper 自动选择块内唯一的顶层 `type` 或 `interface`；若为零个或存在歧义则报 `cherry-docs(9004)`）。
   - 投影到独立的 `TransformResult.supplemental` 模块（`extension: ".ts"`），代码体使用 `SpanMapKind.Verbatim`（0）：

```ts
import type { TargetSymbol as __Actual } from '../../../src/path/to/file.ts'
type __AssertExact<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : never
// <verbatim snippet body>
type __EquivCheck = [__AssertExact<LocalTypeName, __Actual>] extends [true] ? true : never
const __assertEquiv: __EquivCheck = true
void __assertEquiv
```

   - `ts check` 围栏头部语法：```` ```ts check ```` 将代码块原文编译在以 `export {}` 结尾的独立 `TransformResult.supplemental` 模块中。
4. **反模式反例（`docs/dev/guidelines/**/*.md` 中的 `ts bad`）**：
   - 围栏头部语法：```` ```ts bad ````（可选 `expect="TS<code>"`）。
   - 投影到独立的 `TransformResult.supplemental` 模块（`extension: ".ts"`），代码体使用 `SpanMapKind.Verbatim`（0）并附带 `diagnosticDirectives`：
     - `unusedExpectDirectiveDiagnostics`：`[{ code: 9001, messageText: "Negative example (`ts bad`) produced no TypeScript diagnostic." }]`
     - `directives`：`[[origBodyStart, origBodyLength, virtualBodyStart, virtualBodyEnd, 1, 0]]`（`policy: 1`）。
5. **结构与字数预算诊断**：
   - Mapper 诊断码（`diagnosticSource: "cherry-docs"`）：
     - `9001`：`ts bad` 代码块未产生任何 TypeScript 诊断（通过 `DiagnosticDirectives`）。
     - `9002`：`@ref` 引用语法非法。
     - `9003`：`INV-<DOMAIN>-NN` 条目格式非法或缺少 `Enforced by:`。
     - `9004`：`ts type-equiv` 围栏头部非法或局部目标类型有歧义。
     - `9005`：域 `README.md` 字数超出 1,500 词上限或超出 `docs/dev/doc-budgets.json` 棘轮基线。
     - `9006`：`docs/dev/doc-budgets.json` 或 mapper `options` 非法（`optionDiagnostics`）。
   - **规避 TS 7.1.2 诊断短路（`INV-CTX-02`）**：为避免字数超标（`9005`）掩盖同一文件中的 `@ref` 或 `INV-*` 断链错误，只要主模块存在语义绑定，字数预算诊断就通过独立的轻量 `TransformResult.supplemental` 单元（或 `check-docs-types.mjs` 复用的同源纯预算检查）上报，绝不混入主 `TransformResult.diagnostics`。

#### 1.4 字数预算机制（`docs/dev/doc-budgets.json`）

- 数据结构：

```json
{
  "version": 1,
  "defaults": {
    "domainReadmeMaxWords": 1500
  },
  "baselines": {
    "docs/dev/references/api-gateway/README.md": 7496,
    "docs/dev/references/binary-manager/README.md": 4100
  }
}
```

- 计数规则：作用于英文 `docs/dev/references/<domain>/README.md`（中文 `.zh.md` 的结构一致性由 `verify-translation-pairing.ts` 锁死）。剔除 YAML frontmatter、代码围栏与 HTML 注释后按 `/\S+/g` 计数。
- 棘轮规则：
  - 未入 `baselines` 的域 README 必须满足 `words <= 1500`。
  - 已入 `baselines` 的域 README 必须满足 `words <= baselines[path]`（单调不增）。一旦缩减至 `<= 1500`，必须移除其基线条目。
  - `pnpm docs:budgets --ratchet` 在重构域 README 后自动把过时基线下调至当前词数。

### 2. 知识按生命周期四分与 Bug-fix 分流处置

1. **通用语言与跨模块红线**：
   - `docs/dev/glossary.md`（双语三元组）：核心域一词一义词汇表，界定 Cherry Studio 关键概念（`Topic`、`Assistant`、`Agent`、`Harness Thread`、`Provider`、`Endpoint`、`Workspace`、`Capability` 等）。
   - `docs/dev/guidelines/<surface>.md`（双语三元组，例如 `sqlite-writes.md`、`ipc-and-data-api.md`、`lifecycle-and-paths.md`、`renderer-state.md`）：按修改面组织的防御性模式，严格遵守 G.3（可进 `scripts/lint/` 的规则绝不留文档；保留的指南模式配套 `ts bad` 反例）。
2. **现行领域契约（`docs/dev/references/<domain>/README.md`）**：
   - 硬上限 ≤ 1,500 词。仅承载四类契约内容：**Ownership & ACL**、**Domain Model**、**Invariants（`INV-<DOMAIN>-NN`）** 与 **Deprecated & Anti-patterns**（1–3 行墓碑，指明替代方案），以及指向子文档的精简导航表。协议细节与实现深入说明放同级子文件。
3. **源码就近单点怪癖（`@quirk`）**：
   - 在根目录 [AGENTS.md](../../../../AGENTS.md) 中明确作为 2 行行内注释上限的豁免项，含定界符严格限制在 **6 行以内**：

```ts
/**
 * @quirk electron-window-blur: focus bounce triggers double save on macOS
 * @why Chromium fires blur before sheet-modal focus transfer completes
 * @revisit Electron >= 47 fixes macOS sheet focus ordering
 */
```

   - 三个标签（`@quirk`、`@why`、`@revisit`）全部必填，且每个 `@quirk` 块必须配套回归测试。
   - Bug-fix 分流分类（`B1`–`B4`）：
     - `B1`（单点/上游 Electron、Chromium、OS、SDK、提供商怪癖）：下沉为源码 `@quirk` + 回归测试，随后封存或移除独立 note。
     - `B2`（领域级不变量：并发、原子性、安全、所有权）：升格为 `docs/dev/references/<domain>/README.md` 中的 `INV-<DOMAIN>-NN`，随后封存 note。
     - `B3`（跨系统逃逸事故）：升格为双语 `docs/dev/postmortem/yyyy-mm-dd-topic.md`。
     - `B4`（无持久架构取舍的局部 UI 或机械修补）：经人工评审后删除三元组，或封存入 `archived/` 供批次清理。
4. **Agent Notes 与封存归档**：
   - 活跃生命周期：`.agents/notes/{proposed,implemented,rejected}/`（全程保持 `EN + ZH + .i18n.yaml` 双语）。
   - 封存归档：`.agents/notes/archived/<class>/yyyy-mm-dd-topic.md` + `.agents/notes/archived/manifest.json`（含 SHA-256、`archivedAt`、`disposition` 与 `successor`），通过根目录 `.rgignore`（`/.agents/notes/archived/`）屏蔽出默认搜索，并由 `scripts/docsGovernance/verify-archived-agent-notes.ts` 校验。

### 3. 改前智能体上下文引擎（`pnpm context`）

- CLI 入口：`pnpm context <path...> | --domain <domain> [--max-tokens 1500] [--json]`，实现在 `scripts/docsGovernance/context-pack.ts`。
- 处理流水线：
  1. 使用 `@typescript/native/sync` 解析目标文件的 1-hop 静态导入图（遵循 `tsconfig.node.json` / `tsconfig.web.json` 路径别名）。
  2. 将目标文件及 1-hop 路径与 `docs/dev/sources-index.json` 关联，定位归属域与参考文档。
  3. 从每个归属域 `README.md` 提取 `Ownership & ACL`、`INV-*` 不变量与 `Deprecated & Anti-patterns` 墓碑。
  4. 通过 `@typescript/native` AST/词法注释扫描目标文件及 1-hop 导入文件中的 `/** @quirk ... */` 块。
  5. 匹配相关 `docs/dev/glossary.md` 术语与适用 `docs/dev/guidelines/` 指针。
  6. 按严格优先级输出上限 1,500 token（`ceil(asciiChars / 4) + cjkChars`）的确定性 Markdown（或 JSON）上下文包，并将超预算被裁剪的低优先级项列为路径清单。

### 4. 极薄 Git 边界校验与旧脚本退役

- **Layer 1（本 PR）升级**：
  - [verify-agent-note-format.ts](../../../../scripts/docsGovernance/verify-agent-note-format.ts) 为包含任一 Architecture Spec 特征章节的 note 校验 12 节领域优先结构（必填章节、非空、无重复、领域章节严格位于 `## Alternatives considered` 与 `## Proposal`/`## Decision` 之前），对 `>= 2026-12-26` 的 `proposed/architecture/` note 强制启用该规范，并自 `2026-12-29` 起扩展至 `proposed/`、`implemented/`、`rejected/` 全部生命周期下的 `architecture` 与 `feature` 类 note。
  - [Agent Notes 规范](../../README.md) 同步补充 Architecture Spec 格式说明。
- **Layer 2 新增与修复**：
  - `verify-archived-agent-notes.ts`：强制执行 SHA-256 封存完整性与 `manifest.json` 元数据校验。
  - `verify-translation-pairing.ts`：保持 `proposed/`、`implemented/`、`rejected/` 全程双语，并显式排除 `.agents/notes/archived/**`。
  - `verify-agent-note-transitions.ts`：用基于 diff 范围的重名检查取代致命的全树抛错（不因 `mergeBaseSha` 中既有的历史重名阻塞无关 PR，同时拦截新引入跨生命周期重名的 PR），并支持经 `archived/manifest.json` 背书的 `implemented|rejected → archived` 转换。
- **旧脚本退役表（仅在 Layer 4 完成负例对等性验证后执行）**：

| 旧脚本 | Layer 1–3 状态 | Layer 4 处置与退役条件 |
| --- | --- | --- |
| `scripts/docsGovernance/check-doc-links.ts` | 完整保留 | 待 `docs:check-types` 在受控文档范围的断链负例上验证 100% 对等后，收缩扫描范围至 `tsconfig.docs.json` 之外的 Markdown（`README.md`、`CONTRIBUTING.md`、`docs/dev/contrib/`、`.agents/skills/`、`src/**/README.md`、`packages/**/README.md`、`.agents/notes/proposed/`）。 |
| `scripts/docsGovernance/verify-doc-frontmatter.ts` | 完整保留 | 待 `docs:check-types` 在缺失/移动源码负例上验证 100% 对等后，移除对 `docs/dev/references/` 的 `sources` 存在性检查；保留 `description` 与 YAML 结构校验。 |
| `verify-doc-structure.ts`、`gen-doc-index.ts`、`gen-doc-terminology.ts` | 保留并扩展支持 `glossary.md`、`guidelines/`、`postmortem/` | 作为极薄索引与目录策略门禁长期保留。 |
| `verify-translation-pairing.ts`、`verify-agent-note-format.ts`、`verify-agent-note-transitions.ts`、`verify-archived-agent-notes.ts`、`change-scope.mjs`、`find-affected-docs.mjs` | 保留并升级 | 作为极薄 Git 边界层长期保留。 |

## 兼容性与迁移

迁移分四个可独立验证的层次推进，确保主干在每次提交后均保持全绿：

1. **Layer 1（本 Spec PR）**：落地本双语领域优先 Architecture Spec（`implemented/architecture/2026-12-25-agent-context-engineering-architecture.md`），升级 `verify-agent-note-format.ts` 及单元测试以支持新版 Architecture Spec，并在 [Agent Notes 规范](../../README.md) 中补充格式规则。对既有 546 篇 note 零破坏。
2. **Layer 2（基础设施底座）**：落地 `packages/docs-content-mapper`、`tsconfig.docs.json`、`docs/dev/doc-budgets.json`（以当前 9 个超标域 README 词数初始化基线）、`pnpm docs:check-types`、根目录 `.rgignore`、`verify-archived-agent-notes.ts`、`verify-translation-pairing.ts` 归档豁免、`verify-agent-note-transitions.ts` 重名隔离修复、`AGENTS.md` 中的 `@quirk` 注释规则豁免，以及 `pnpm context` 与配套单元测试和故障注入证据。
3. **Layer 3（核心域样板）**：编写 `docs/dev/glossary.md` 与首批 `docs/dev/guidelines/`（遵循 G.3 并含编译校验的 `ts bad` 反例），以 `ai`（涵盖 `agent-runtime` 与 `local-models`）和 `api-gateway` 为样板，将域 `README.md` 重构至 ≤ 1,500 词并落地 `INV-*` 绑定与 `@quirk` 下沉，实测 `pnpm context` token 预算。
4. **Layer 4（存量语料迁移与旧脚本退役）**：按可审计批次清理迁移存量活跃 note（`proposed/` 128 篇 → `implemented/bug-fix/` 286 篇按 B1–B4 分流 → 其余 `implemented/` 132 篇），清理历史重名条目 `feature/2026-12-22-cloud-default-model-on-sign-in.md`，将 `pnpm docs:check-types` 接入 `pnpm docs:check` 与 CI，完成对等性验证后退役被替代的旧检查，并将本 Spec 从 `proposed/` 转为 `implemented/`。

本 Spec 部分取代 [2026-08-18-docs-governance-and-spec-workflow.md](../../implemented/process/2026-08-18-docs-governance-and-spec-workflow.md)：正式启用其延后的 `archived/` 生命周期、引入域 README 字数预算、增加 TS 7.1.2 编译期校验并升级 Architecture Spec 结构，同时完整保留其双语三元组契约与 frontmatter `description`/`sources` 归属。

## 影响

- **全部 25 个域实现编译期防漂移**：全部 25 个 `docs/dev/references/<domain>/README.md` 契约均已双语化（`EN + ZH + .i18n.yaml`）、严格控制在 1,500 词以内（`docs/dev/doc-budgets.json` 超标基线从 9 清零至 `0`），并声明 118 条全局唯一 `INV-<DOMAIN>-NN` 不变量，在 `pnpm docs:check` 中由 `@typescript/native` 7.1.2 通过 `pnpm docs:check-types` 编译校验。
- **单点怪癖随代码同生共死**：63 条上游/OS/SDK/Electron/Chromium 怪癖已下沉为 ≤ 6 行结构化 `/** @quirk ... @why ... @revisit ... */` JSDoc 注释块，由 `pnpm context` 通过完整 TS 7.1 AST 解析自动提取，彻底消除独立 `bug-fix` 笔记漂移。
- **高信噪比活跃 Agent Notes 语料**：366 篇已沉淀或被取代的笔记（732 个文件）通过 SHA-256 封存入 `.agents/notes/archived/manifest.json` 并经根目录 `.rgignore` 屏蔽出默认搜索；4 篇已被取代的废弃提案附明确理由流转至 `rejected/`；存量 `proposed/` 提案保留在 `proposed/` 由对应领域 PR 实测全部 AC 后再行流转；既有跨目录重名 `feature/2026-12-22-cloud-default-model-on-sign-in.md` 已清理。
- **残留风险与运维边界**：上游 `@typescript/native` 7.1.x content-mapper 的 JSON-RPC 帧协议隔离在 `packages/docs-content-mapper/src/protocol/` 中以降低升级成本；`tsconfig.docs.json` 继续与 `tsconfig.json` / `tsconfig.node.json` / `tsconfig.web.json` 完全解耦；所有活跃文档（`proposed/`、`implemented/`、`rejected/`、`glossary.md`、`guidelines/` 及全部 25 个域 `README.md` 契约）持续按[双语配对契约](../../../../docs/dev/i18n/README.md)维护双语一致性。

## 验证

- AC1 — `scripts/docsGovernance/verify-agent-note-format.ts` 与 `scripts/docsGovernance/__tests__/verify-agent-note-format.test.ts` 对显式采用、`>= 2026-12-26` 的 `proposed/architecture/` 笔记，以及 `>= 2026-12-29` 的 `proposed/`、`implemented/`、`rejected/` 下全部 `architecture`/`feature` 笔记强制执行 12 节领域优先 Architecture Spec 规范与顺序（兼容截断日期前的存量笔记），且 `pnpm docs:check-notes` 在全量活跃语料上通过。
- AC2 — `packages/docs-content-mapper/`（`src/transform.ts`、`src/protocol/rpcServer.ts`、`src/cli.ts`）、`tsconfig.docs.json` 与 `scripts/docsGovernance/check-docs-types.mjs` 通过 `pnpm test:docs-content-mapper`（`packages/docs-content-mapper/tests/transform.test.ts` 与 `packages/docs-content-mapper/tests/integration.test.ts` 共 19/19 单测与真实 TS 7.1.2 `--noEmit --runExternalCode` 集成测试），执行严格字面路径存在性检查（经 `cherry-docs9007` 拦截同词干错扩展名拼写）、编译嵌套可执行代码块，并保持 `tsconfig.docs.json` 不依赖 `packages/*/dist/` 且不被根 `tsconfig.json` `references` 引入。
- AC3 — `packages/docs-content-mapper/tests/integration.test.ts` 验证重复 `INV-*` ID 通过 `SpanMapKind.Atom` 将 `TS2717` 精准映射到冲突 Markdown 行，且缺失的 `Enforced by:` 路径经 `cherry-docs9007` 报编译错而不短路同文件语义检查；全部 25 个域共 118 条活跃 `INV-*` 声明均通过 `pnpm docs:check-types`。
- AC4 — `packages/docs-content-mapper/tests/integration.test.ts` 验证漂移的 `ts type-equiv` 块通过独立 `TransformResult.supplemental` 模块报 `TS2322`（无中心 manifest），失效的 `ts bad` 块通过 `DiagnosticDirectives`（`policy: 1`）报 `cherry-docs9001`，并覆盖引用块与缩进列表内的多行代码块；`docs/dev/guidelines/agent-thread-boundaries.md`、`docs/dev/guidelines/api-gateway-dialects.md`、`docs/dev/references/ai/README.md` 与 `docs/dev/references/api-gateway/README.md` 中的实战 `ts type-equiv`、`ts check`、`ts bad` 围栏全部通过 `pnpm docs:check-types`。
- AC5 — `scripts/docsGovernance/doc-budgets.ts`、`scripts/docsGovernance/__tests__/doc-budgets.test.ts`（4/4 单测验证 `--ratchet` 只降不升）、`docs/dev/doc-budgets.json`（`baselines: {}`，超标域 README 清零至 0）与 `packages/docs-content-mapper/src/budgets.ts` 通过 `pnpm docs:budgets` 与 `pnpm docs:check-types` 强制执行 1,500 词上限；`packages/docs-content-mapper/tests/integration.test.ts` 确认 `cherry-docs9005` 超预算诊断不会短路同文件 `TS2305` 语义报错，且 `openProject` 将 `doc-budgets.json` 哈希写入 `configIdentity` 与 `watchedFiles`。
- AC6 — `.rgignore`、`.agents/notes/archived/manifest.json`（覆盖 366 篇归档笔记共 732 个 SHA-256 封存文件）、`scripts/docsGovernance/verify-archived-agent-notes.ts`、`scripts/docsGovernance/archive-agent-note.ts` 以及单测 `scripts/docsGovernance/__tests__/verify-archived-agent-notes.test.ts`、`scripts/docsGovernance/__tests__/archive-agent-note.test.ts` 通过 `pnpm docs:check-archived` 与 `pnpm docs:check-pairing`，同时 `proposed/`、`implemented/`、`rejected/` 严格保持双语。
- AC7 — `scripts/docsGovernance/verify-agent-note-transitions.ts` 与 `scripts/docsGovernance/__tests__/verify-agent-note-transitions.test.ts`（20/20 单测通过）忽略 `mergeBaseSha` 中未改动的历史重名、拦截新引入的跨生命周期重名，并依据 `archived/manifest.json` 校验 `implemented|rejected → archived` 流转（要求保留移动前存在的所有语言文件及封存哈希）；`pnpm agent-notes:check-transition --base origin/main` 在全分支流转上通过。
- AC8 — `scripts/docsGovernance/context-pack.ts`、`scripts/docsGovernance/quirk-scanner.ts`、`scripts/docsGovernance/__tests__/context-pack.test.ts` 与 `scripts/docsGovernance/__tests__/quirk-scanner.test.ts` 通过 `pnpm test:scripts scripts/docsGovernance/__tests__/`（15 文件，103/103 单测），在 Markdown 与 `--json` 输出上均严格执行 `--max-tokens`、按归属项目（`tsconfig.node.json` vs `tsconfig.web.json`）解析别名，并在 `warnings` 与 `pnpm docs:check-quirks` 中暴露格式错误的 `@quirk` 注释；在 `src/main/features/apiGateway/ApiGatewayService.ts`、`src/main/ai/runtime/claudeCode/environment.ts`、`src/shared/utils/errorCategory.ts` 上实测 `pnpm context` 均在 1,500 token 内准确输出归属域 `INV-*` 与目标 `@quirk`。
- AC9 — 双语 `docs/dev/glossary.{md,zh.md,i18n.yaml}`（7 大分组共 47 术语）、`docs/dev/guidelines/agent-thread-boundaries.{md,zh.md,i18n.yaml}`、`docs/dev/guidelines/api-gateway-dialects.{md,zh.md,i18n.yaml}`、全部 25 个双语 `docs/dev/references/*/README.{md,zh.md,i18n.yaml}` 契约（均含 `Ownership & ACL` 与 `Invariants`，含 `ai` 与 `api-gateway` 样板域）及 63 条下沉源码 `@quirk` 均通过 `pnpm docs:check`（11/11 门禁）。
- AC10 — 存量 Agent Notes 完成治理且不做未经实测的追溯性 `implemented` 声明：366 篇已沉淀 `implemented/` 笔记带有效后继指针封存入 `.agents/notes/archived/` 并登记 `archived/manifest.json`，4 篇已取代废弃提案流转至 `rejected/`，历史 `proposed/` 提案如实保留在 `proposed/` 交由对应领域 PR 实测全部 AC 后关闭（仅本篇已全部实测的 Architecture Spec 由 `proposed/` 流转至 `implemented/`），既有 `implemented/feature/2026-12-22-cloud-default-model-on-sign-in.md` 重名已移除。
- AC11 — `packages/docs-content-mapper/tests/integration.test.ts` 完成断链、断图、同词干错扩展名与缺失 `sources:` 的负例对等性验证；`scripts/docsGovernance/check-doc-links.ts` 已收窄至 `tsconfig.docs.json` 之外的非受管 Markdown；`scripts/docsGovernance/verify-doc-frontmatter.ts` 将 `docs/dev/references/` 的 `sources` 存在性校验移交 `docs:check-types`；`package.json` 已将 `pnpm docs:budgets && pnpm docs:check-quirks && pnpm docs:check-types` 接入 `pnpm docs:check` 随 CI 执行。
