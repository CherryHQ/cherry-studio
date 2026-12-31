# Agent Note: 确定性知识库健康报告与"只报新增"降噪

Status: proposed

[English](2026-12-31-kb-health-report.md) | 中文

## Problem

批量导入后知识库积累隐性欠账——失败条目、从未索引的条目、完全重复的文档、过期的 URL 快照、空文件夹。条目状态是单文档粒度，没有库级视图，而且状态本身会骗人（#23272：文件夹卡在 error、子项全绿）。用户只有在检索行为异常时才察觉到问题。Issue #31384 要求步骤 1-2：每库确定性健康报告 + 只呈现新增发现的 diff。有界整理批次（步骤 3，写路径）刻意留作 follow-up。

## Current behavior and evidence

- 条目生命周期状态已存在（`@shared/data/types/knowledge` 的 `KnowledgeItemStatusSchema`），UI 也在轮询（`useKnowledgeItems`），但没有任何东西按库聚合。
- 查重不需要新计算：每篇材料的 `content_hash`（索引文本的 sha256）已持久化并建索引（`material.current_content_hash` + `material_content_idx`，`pipeline/vectorstore/indexStore/schema.ts`），且每库独立 index DB（`meta.base_id`）——查重就是一条 SELECT，天然库内作用域。
- URL 快照的捕获时刻记在 OKF frontmatter `timestamp`（`serializeOkfFrontmatter` 写、`urlSnapshot.ts` 调用）；除索引剥离外没有任何读取方。
- 值得报告的原料都已在 `KnowledgeService`（`KnowledgeQueryService`/`KnowledgeItemService` 门面）之后；renderer 触达运行时操作的既定方式是 IpcApi（`src/shared/ipc/schemas/knowledge.ts` + `src/main/ipc/handlers/knowledge.ts`）。

## Bounded context and domain model

- **健康扫描**——对既有数据行、索引文件、快照文件头的一次纯读：同样输入必得同样发现，无 LLM、无网络、无重新哈希。
- **发现（Finding）**——一个可定位问题：`kind`（failed / unindexed / duplicate_content / stale_snapshot / empty_folder）、主体 id 集、人可读 label、可选 `ageDays`、稳定 `fingerprint`（`kind:排序后主体ids`）。
- **报告（Report）**——库的最近一次扫描结果（`baseId`、`scannedAt`、`staleDays`、findings），存进该库 `.cherry/` 控制目录（`index.sqlite` 所在目录；material 路径被 schema CHECK 挡在门外）。
- **基线 diff**——fingerprint 不在上一次已存报告里的发现，即界面标"新增"的那批。已存报告本身就是基线：v1 不建历史表。
- **快照老化**——读 URL 快照 frontmatter 的 `timestamp` 与扫描时钟比较；读不懂的快照永不报过期（没有证据不等于发现了过期）。

## Ownership and boundaries

| 关注点 | 归属 | 边界 |
| --- | --- | --- |
| 纯扫描与 diff 逻辑 | `health/healthScan.ts`（main） | 对已收集输入的函数；零 I/O，可全量单测 |
| 快照 timestamp 解析 | `health/snapshotAging.ts` | 宽容读取写入器的格式；不触碰互逆保证 |
| 重复内容查询 | `KnowledgeIndexStore.listDuplicateContentGroups()` | 走既有 `material_content_idx` 的 SELECT；读取方法挂在既有归属上 |
| 数据收集与报告存储 | `KnowledgeHealthService` | 只读知识域；报告写入是控制目录产物，不是知识内容 |
| 跨进程契约 | IpcApi 的 `knowledge.get_health_report` / `knowledge.scan_health` | renderer 不直接碰文件系统或 sqlite |
| 健康视图 | `panels/health/KnowledgeHealthPanel`，详情页头部抽屉 | 打开读已存报告，按需触发扫描 |

## Invariants

- 扫描不改动知识域任何东西：条目行、index DB、快照文件、材料文件前后一致（唯一写入是报告产物本身）。
- 对未变化的库重复扫描，新增发现列表为空。
- 空库或从未索引的库扫描结果为零发现，不报错。
- 每库唯一存储产物是 `.cherry/health.json`；读取时按 schema 校验，畸形报告读作"没有基线"，不崩溃。
- 过期阈值只有一个默认值（`KNOWLEDGE_HEALTH_DEFAULT_STALE_DAYS = 90`）；调用方可按次覆盖，但别处不得重定义。
- 运行中条目（processing/reading/embedding）不上报：没有 job-manager 状态时扫描分不清"正在跑"和"卡死了"，误报会毁掉面板公信力。

## Lifecycle, failure, and recovery

| 事件 | 结果 | 恢复 |
| --- | --- | --- |
| 库不存在 | 标准 DataApi not-found 错误 | 刷新库列表 |
| 库没有 index store（从未建向量） | 查重臂静默返回空，其余臂照常 | 进库设置启用嵌入 |
| 快照文件缺失/不可读 | 该条目不报过期（文件缺失已由条目状态可见） | 无需处理 |
| 报告文件不存在或畸形 | 面板显示"尚未扫描"；首次扫描即成为基线 | 重新扫描 |
| 扫描中途抛错（磁盘/锁） | IPC 调用失败返回；上一次已存报告原样保留 | 重扫 |
| 曾重复的文档被再次导入 | fingerprint 与旧发现相同 → 不标"新增"（本来就已知） | — |

## Falsifiable assumptions and revisit conditions

- **文件存报告优于 DB 表。** 报告是随库走的控制产物，不是供查询的业务数据；当步骤 3 需要跨库程序化查询时重议。
- **基线=仅最近一次报告，无历史、无手动归档。** 若"只报新增"被证明太粗、用户要求永久忽略某条发现，再重议。
- **idle 叶子条目是安全的"中断"信号。** 等出现可靠的活跃 job 信号后，改为联查 JobManager 队列状态。
- **剪藏 90 天是合理的过期窗口。** 拿使用数据回来重议；它本来就是单点可覆盖参数。

## Alternatives considered

- **LLM 按需"审阅全库"。** 否决（issue 内已论证）：不确定、烧 token、每次全重扫；确定性扫描近零成本给出同类发现。
- **靠单条目状态列表。** 否决：状态是文档粒度，欠账是库级属性，#23272 证明状态会骗人。
- **报告存新 DB 表。** v1 否决：为一个尚无其他代码查询的数据付 schema 迁移成本；控制目录文件随库目录一起备份/迁移/恢复。
- **独立 Health 路由/tab。** v1 否决：抽屉完全复刻既有"召回测试"交互，对导航状态影响最小；升级为 tab 属 UI follow-up。
- **同车带上自动修复（合并重复/刷新过期）。** 刻意排除：步骤 3 引入写路径，拆成后续项以保持本切片可评审性。

## Proposal

1. `src/main/features/knowledge/health/` 新增只读健康模块：纯扫描（`healthScan.ts`）、宽容快照老化读取（`snapshotAging.ts`）、schema 校验读的报告 IO（`healthReport.ts`）、编排服务 `KnowledgeHealthService`。
2. `KnowledgeIndexStore` 增加 `listDuplicateContentGroups()` 只读方法——对既有索引列的一条 SELECT。
3. 经两条 IpcApi 路由暴露契约：`knowledge.get_health_report`（读已存报告）与 `knowledge.scan_health`（扫描、落盘、返回 `{report, newFindings}`）。
4. 库详情页加 Health 抽屉（头部按钮，样式对齐召回测试）：打开显示已存报告，重扫后只给 fingerprint-新增 打标。
5. 过期阈值 90 天保持单点导出常量。

## Compatibility and migration

无 schema 迁移、无写路径变更：新 IpcApi 路由纯增量，报告文件住在库控制目录（既有 CHECK 使 material 读不到它），旧版本直接忽略该文件。条目状态只读不写。issue 的步骤 3（整理批次）可以原样叠在这个报告形状之上。

## Acceptance criteria

- AC1 — 含失败条目、两篇字节相同文档、超阈值 URL 快照、空分组的库产出四类各≥1 条发现，每条带主体 id 与人可读 label（verification: unit）
- AC2 — 空库或从未索引的库扫描返回零发现且不抛错（verification: unit）
- AC3 — 数据不变时重扫的新增列表为空；扫后新增一篇重复文档，则恰好该发现被标新增（verification: unit）
- AC4 — 报告经应用重启仍可读（存控制目录、读取即 schema 校验、畸形内容读作不存在）（verification: unit）
- AC5 — 扫描保持条目行、index DB 逻辑状态、快照文件不变（只读证明）（verification: unit）
- AC6 — 过期阈值默认值收敛于唯一导出常量 90，按次覆盖不重定义它（verification: unit | docs gate）
- AC7 — Health 抽屉打开即呈现已存报告，重扫后仅 fingerprint-新增被打标（verification: renderer）

## Risks

- "中断索引"以 idle 叶子近似，运行中 job 刻意静默——卡死的 processing 条目暂不能捕获，重议条件见上。
- 重复组以 material id 报告，用户认的是来源名——label 拼接快照路径，拼错会误导，由 AC1 钉住。
- 步骤 3 落地前面板只能逐条引导手动清理；没有有界整理批次，部分用户可能反复扫描而不行动。
