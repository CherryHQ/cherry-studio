# Agent Note: 让综合回答以带来源档案的页面回流知识库

Status: implemented

[English](2026-12-31-knowledge-synthesis-file-back.md) | 中文

## Problem

知识库目前只有检索：一次综合了多篇文档的回答，每次提问都从原始分块现场拼装、用完即弃，跨文档的理解从不沉淀，也没有任何地方记录这篇分析依据了哪些材料。Issue #31382 要求综合层的第一切片：一条经用户批准的回灌路径，把分析存成一个可辨识、携带 OKF 来源档案的页面。

## Current behavior and evidence

- `kb_manage`（action `add`、type `note`）已能在用户审批闸门后把 note 写进知识库，但落盘的快照只带四个平铺 OKF 键（`okfFrontmatter.ts` 的 `type`、`title`、`resource`、`timestamp`）——没有来源，没有信任记录。
- `buildNoteSnapshotFile` 写死 `type: 'Note'`；同一个构建器被首次索引（`indexDocumentsJobHandler.ts`）与刷新（`reacquire.ts`）共用，且模块自述 `serialize`/`strip` 必须严格互逆——任何漂移都会让每个快照被哈希判成"已修改"。
- 渲染层按 `KB_SEARCH_NO_MATCHES_PREFIX` 前缀匹配识别 kb_search 无结果态；agent 提示词的引用节（`citationInstructions.ts`，于 `builtinAgentPlugins.ts` 装配）完全没有"把分析存回去"的内容。
- OKF v0.2 已定义所需字段：§5.1 `sources`（条目内 `resource` 为 REQUIRED）、§5.2 `generated`/`verified`、§4.1/§11 生产者加键而消费者不得拒绝。

## Bounded context and domain model

- **综合页（Synthesis note）**——agent 在综合了 2 篇以上知识库结果后、经用户当轮批准写入的 note。它仍是普通知识条目，区别只体现在快照 frontmatter 里。
- **概念引用（Concept reference）**——模型在 `kb_manage add` 里传的输入形状：`{conceptId, baseId?, title?}`，id 逐字取自 kb_search 命中。它是输入形状，不是存储形状。
- **已解析来源（`resource` 字符串）**——批准时刻定稿并持久化的最终引用：同库材料为 `/材料路径`，跨库为 `kb://<baseId>/材料路径`，逐字携带 kb_search 命中上报的路径。`kb://` 是 Cherry 自有 scheme，只有 Cherry 消费端解析它。
- **信任记录**——`generated`（什么产出、何时）与 `verified`（谁确认、何时）。`generated` 总在批准时刻盖章；`verified`（`human:owner`）必须有审批证据——审批层证明确实消费了本调用的用户批准——因为 `kb_manage` 可被配置为自动执行，自动执行没有人工审阅可记录。
- **快照写入器**——`buildNoteSnapshotFile` + `serializeOkfFrontmatter`，frontmatter 字节的唯一产地。

## Ownership and boundaries

| 关注点 | 归属 | 边界 |
| --- | --- | --- |
| 来源引用校验与 `resource` 解析 | `knowledgeLookup.ts`（kb_manage 核心） | 在用户批准之后运行；不抛异常，坏输入返回引导文本 |
| 持久化的综合元数据形状 | `@shared/data/types/knowledge` 的 `KnowledgeSynthesisMetaSchema` | add 面写入、写入器读取；之后不再变更 |
| frontmatter 字节（键序、单行编码） | `okfFrontmatter.ts` | serialize/strip 保持严格互逆；strip 逻辑零改动 |
| 首次索引与刷新时的落盘 | `indexDocumentsJobHandler.ts`、`reacquire.ts` | 透传已存元数据，不做二次解析 |
| 回灌提议与标注纪律 | agent 提示词（引用指导节） | 纯文本；实际写入仍走现有审批闸门；保存提议按会话可调用工具解析 |
| 恢复/复制时的保留 | `KnowledgeBaseAdminService.ts`（`toRestoreRuntimeInput`） | 把已持久化的 `synthesis` 随 add 面带入恢复条目，而不是降级成普通 note |

## Invariants

- 不带 `sources` 的 note 写入产出的快照字节与本改动前逐字节一致；URL 捕获完全不受扰动。
- 每个持久化的 `sources` 条目都带 `resource`；同库为 bundle 相对路径、跨库为 `kb://` URI，都按检索上报的材料路径原样拼写——不补任何后缀，`report.txt` 与 `report.txt.md` 保持不同身份。
- 持久化的 `conceptId` 是规范化的库相对 POSIX 路径：通过 `KnowledgeRelativePathSchema`、等于自身解析段拼写（无 `a/../b`、`./a`、空段、不以 `/` 开头）——一条引用既逃不出声称的库，也不能别名为另一份文档。其余一律逐字保留：不补任何后缀，首尾空格不裁剪（` report.pdf` 是独立文档），段内 `\` 是普通 POSIX 文件名字符（`a\b.txt` 可往返）。
- `verified` 只在运行时消费了本调用的人工审批时写入；自动执行只持久化 `generated`。
- Strip(序列化 + 正文) 逐字节还原正文，无论新字段值里含什么引号、换行或 `---`。
- 综合页提示词段只在本会话 kb_search 可引用时出现，纯 web 检索会话永不出现；点名写工具的保存提议只在 `kb_manage` 可调用时出现——原生聊天按最终工具集合判定（与 gen-ui 同源），agent 运行时按实时可用性解析——并按运行时的调用形式拼写。

## Lifecycle, failure, and recovery

| 事件 | 结果 | 恢复 |
| --- | --- | --- |
| 用户拒绝回灌提议 | 什么都不写 | 之后的回答可以再问 |
| `sources` 为空 / 条目缺 `conceptId` 或仅空白 / `conceptId` 不安全（越界、非规范、绝对路径） | 该次 add 被引导文本挡下，零写入 | 照 kb_search 输出的 id 改对再试 |
| 综合写入被自动执行（`kb_manage` 设为自动批准） | 写入带 `generated` 但无 `verified` 记录 | 改回提示审批才能获得人工记录 |
| 条目已存、索引随后失败 | 走标准条目生命周期（`failed`、可重试）——行里已带定稿元数据 | 重建索引；捕获复用已存元数据 |
| 刷新（`reacquire`）综合条目 | 快照以同一 `sources`/`generated`/`verified` 重写，仅捕获 `timestamp` 更新 | 无需处理 |
| 恢复或复制知识库 | `toRestoreRuntimeInput` 的 note 分支携带 `synthesis` 进入恢复条目，重建索引后仍是 Synthesis 页 | 无需处理 |
| 旧版本读到 Synthesis 快照 | 未知键与新 type 取值按 OKF §11 被容忍；正文照常剥出 | 无需处理 |

## Falsifiable assumptions and revisit conditions

- **来源档案放进 note 条目数据而不是侧表。** 若综合元数据膨胀到不该嵌进快照的程度（例如逐句脚注），重新考虑。
- **固定核验者标识（`human:owner`）在有真实批准时够用。** 桌面应用没有账号体系，审批闸门才是实际授权——但该记录只在审批层证明消费了用户批准响应（chatGate）时写入，自动批准的执行省略它；出现多用户同步、或证据通道扩到其他运行时时重新考虑。
- **`kb://` 可以进 v1。** 票内已声明为 Cherry 自有；维护者若反对，删掉工具核心一个分支即退化为仅同库。
- **提示词层是 v1 回灌提议的正确载体。** 不做新工具、不加 UI；来源列表页的标注作为 follow-up。

## Alternatives considered

- **独立的 synthesis 写入模块。** 否决：两个写入器要各自维持 serialize/strip 互逆保证——模块文档明令禁止这种分裂。
- **存概念引用对（`{baseId, conceptId}`）而非已解析 resource。** 否决：违反 OKF §5.1 条目形状（`resource` REQUIRED），且把解析负担推给每个读取端。
- **kb_manage 新增第四种 add 源类型 `synthesis`。** 否决：元数据存在与否已足够区分；新类型会波及 UI、冲突键与 add 面全链，却不增加表达力。
- **在快照捕获时刻盖 `verified.at`。** 否决：捕获跑在异步索引 job 里，可能滞后批准数分钟；批准时刻才是语义正确的章。
- **后台自动综合。** 刻意排除（issue 范围守卫）：每次写入保持用户批准。

## Decision

1. OKF frontmatter 增加可选 `sources` / `generated` / `verified` 键，一律单行 JSON（flow 风格）编码，使 `strip` 逻辑零改动、任意取值往返成立。
2. kb_manage add 面在批量条目与顶层单 note 两种形状上都接受可选 `sources` 概念引用（提示词教的正是单 note 形状；只在批量 schema 声明会在解析时被剥离）；工具核心按知识库路径规则校验后把每条解析成定稿 `resource`（同库 `/材料路径`、跨库 `kb://<baseId>/材料路径`，逐字保留），以批准时刻盖章 `generated`，仅在审批层证明人工批准被消费时追加 `verified`，随 note 条目持久化。
3. 元数据存在时，快照写入器输出 `type: "Synthesis"` 与来源键；普通 note 与 URL 捕获字节不变。刷新复用已存元数据。
4. 引用指导里加一段 Synthesis file-back：仅当 kb_search 可引用时出现——写工具的保存提议按会话可调用工具解析（原生聊天按最终工具集合，与 gen-ui 可用性同源；agent 运行时按实时可用性解析），只在 `kb_manage` 可调用时出现；写作纪律（综合 2+ 结果后提议存回、单源结论首引标低置信、来源冲突在合并点明写、跨源连接写成普通陈述句）对只读会话保留且不点名调不到的工具。本条接管并扩展[内置 agent 组件记录](../architecture/2026-12-18-builtin-agent-components.md)（AC16）拥有的引用节贡献；该记录其余内容仍然有效。

## Compatibility and migration

无 schema 迁移：`synthesis` 是既有 note 条目数据里的可选键，新 frontmatter 键遵循 OKF §4.1/§11（生产者可加、消费者不得拒）。既有快照与普通 note 写入逐字节不变；旧版本读 Synthesis 快照能正确剥离。

## Consequences

- 跨文档理解开始沉淀：批准的综合页像普通 note 一样被索引、可检索，并携带其依据的材料。
- 知识会话的引用节增加两段——刻意压短，控制 token 成本与指令漂移。
- 低质量分析可能污染检索（与任何用户手建 note 同级暴露）——由审批闸门兑底，`Synthesis` 类型也让后续加过滤成为可能。
- `kb://` scheme 与固定 `human:owner` 核验者标识都是工具核心内的单点决策，推翻任一都只需一处局部改动。
- 恢复/复制知识库会保留综合元数据，溯源可活过导出/恢复往返。

## Verification

- AC1 — `okfFrontmatter.test.ts` 往返用例让 `---`、引号、换行穿过 serialize/strip 后正文逐字节还原；平铺键输出另有钉死用例。
- AC2 — `okfFrontmatter.test.ts` 与 `noteSnapshot.test.ts` 钉住平铺键字节与无 `sources` 路径；URL 捕获未被写入器改动波及。
- AC3 — `knowledgeLookup.test.ts` 钉住逐字携带（`/report.txt` vs `/report.txt.md`、目录 id、跨库 `kb://`、前导空格 ` report.pdf`）；`noteSnapshot.test.ts` 钉住 `type: "Synthesis"` 与逐条 `resource` 落盘。
- AC4 — `knowledgeLookup.test.ts` 钉住批准时刻 `generated` 与主体；`chatGate.approvalEvidence.test.ts` 钉住只有被消费的审批路径产生证据（自动执行不产生）；`builtinTools.test.ts` 钉住顶层 `sources` 经 schema 逐字存活。
- AC5 — `knowledgeLookup.test.ts` 的 it.each 钉住空列表、缺/纯空白 `conceptId`、越界/绝对/非规范路径、`baseId` 含分隔符均返回引导文本且零写入；反斜杠 id 按 #31408 评审结论改为钉住合法逐字携带（POSIX 文件名）。
- AC6 — `citationInstructions.test.ts` 按生产形状钉住：提示词段仅在 kb_search 可引用时出现；保存提议仅在 `kb_manage` 进最终工具集合（原生）或被解析为可调用（agent 运行时）时出现；纯 web 会话不含。
- 运行时证据 — Electron 端到端回灌往返（建库、综合、批准、磁盘快照、重索引、检索命中）在开发期 head `423baed4` 实跑；`8e296f60` 的评审修复由以上单测证据覆盖。
- 快照/前缀身份系列评审修复（`09b0429c`、`7791c4fa`、`28083233`，以及解决评审 `pullrequestreview-6584854376` 的 f9 批：无钉名旧子目录行经重索引恢复祖先相对命名空间、POSIX 反斜杠折叠改为仅折叠宿主分隔符、shell 清理遇子树外存活行跳过）由目录身份测试集钉住：`directory.test.ts`、`prepareItem.test.ts`、`prepareRootJobHandler.test.ts`，以及 `reindexSubtreeJobHandler.integration.test.ts` 嵌套身份用例——旧行形状走真实综合审批与真实 `restoreBase`。
