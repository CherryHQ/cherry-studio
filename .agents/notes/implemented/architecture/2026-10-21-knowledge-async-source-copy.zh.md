# Agent Note: 在库级写锁之外复制知识库来源文件

Status: implemented

[English](2026-10-21-knowledge-async-source-copy.md) | 中文

## 问题

[知识库 README](../../../../src/main/features/knowledge/README.md) 要求处理器只在写操作片段内持有按库划分的写锁（`KeyedMutex.runExclusive`），绝不跨越慢速 I/O。有三条路径在持锁期间复制用户文件：

- `KnowledgeIngestionService.addItems` 在锁内把选中的每个文件复制进 `raw/`，直到最后一个字节落盘才返回。
- `knowledge.prepare-root` 在同一段锁内扫描目录并复制整棵目录树（`scanRootItem`）。
- `knowledge.reindex-subtree` 在它唯一的重置锁段内，从原文件重新复制每个选中的文件根条目；给只用 BM25 的库首次启用嵌入模型时，库里所有根条目都会进入同一个这样的任务。

这把锁没有超时，几乎守着该库上的所有写操作：再次添加、删除条目和删除知识库、`knowledge.index-documents` 最后写入向量并翻转状态的一步、URL 和笔记的快照写入、文件处理完成后交给索引的一步、`knowledge.delete-subtree`，以及重建索引的重置。一次慢速复制会让它们全部停下，停顿时长随总字节数增长，而不是随文件个数增长。#22089 去掉 20 个来源的上限之后，一次选中几百个大文件就可能让这把锁持续好几分钟。等锁的时间也计入任务超时（`knowledge.check-file-processing-result` 为 2 分钟，`knowledge.index-documents` 为 30 分钟）；超时的任务在最终拿到锁之后会怎样，尚未核实。

用户也直接承受这份代价。直接选取文件时，所有复制结束之前界面上什么都不显示。解决同名冲突之后，冲突弹窗在复制结束之前无法关闭。只要有一个文件读不了，这次添加就会失败，并回滚整批选择。

重建索引中 URL 和笔记的重新获取已经在锁外抓取（`reacquire.ts`），只有它们体积很小的快照写入在锁内执行。文件工具也提供了对应的复制原语：`prepareAtomicCopy` 以流的方式写入目标旁的临时文件，它的 `commit()` 只是一次重命名。

## 决策

把所有复制都移到锁外，让锁只覆盖名称预留、状态与行写入、最终提交以及索引写入。

- **文件添加。** `addItems` 在锁内照常解析冲突（包括 `replace` 的清除）、预留 `raw/` 名称、以 `processing` 状态建行，但不再复制任何字节。释放锁之后，它为每个文件条目在本库队列上排入一个复制任务，然后返回。名称预留本来就由条目行推导，所以字节到达之前，预留的名称就一直被占住。每一处 `raw/` 选名（添加、目录前缀、URL 或笔记快照、处理产物）都把正在删除的行计入预留，因为它们的清理稍后会删除这些名称对应的文件：这段时间里出现的同名条目会得到 `_N` 名称；处理产物的名称是固定的，则直接失败，而不是写入一个会被清理删掉的文件。
- **复制任务。** 新增一个知识库任务，在锁外把条目的来源复制到其预留路径旁的临时文件。随后在锁内确认条目仍然有效，提交重命名，并调度条目的下一阶段（文件处理或索引）。该任务登记在 `KNOWLEDGE_JOB_TYPES` 中并携带 `itemId`，因此删除子树和删除知识库会像取消其他知识库任务一样取消它。它声明 `recovery: 'abandon'`，并复用共享的 `onSettled` 失败处理：复制失败只把它自己的条目标为失败并附上原因；被中断的复制变为 `indexing_interrupted`，可以从原始来源重建索引。
- **目录导入。** `knowledge.prepare-root` 仍在锁内固定容器的 `raw/` 前缀，在锁外扫描和复制，然后在锁内再次确认容器仍然有效并创建子条目行。目录的复制进度保持现有显示方式。
- **重建索引。** `reindexItems` 为每个选中的根条目各入队一个 `knowledge.reindex-subtree` 任务。删除或 `replace` 会取消所有根条目涉及其子树的任务，所以如果多个根条目共用一个任务（首次启用嵌入模型时就是整个库），删掉其中任何一个都会让它们全部中断。每个任务把唯一的锁段拆成两段。第一段激活该根条目（`processing` / `preparing`）；随后在锁外写入重新获取的字节；第二段再次检查是否已被删除，然后删除旧向量和展开出的子条目，再进行调度。每次删除检查只看选中的根条目本身，而不是它的整棵子树：删除容器的某个子条目，不应让已经激活的容器卡住，反正容器的重置也会移除这个子条目。处于激活状态的根条目对搜索和读取不可见（`query/visibility.ts`），因此它的旧索引永远不会与新字节一起被提供，而每次写入仍是原子的「临时文件 + 重命名」。重新获取失败或被中断时，根条目保持激活状态，由 `onSettled` 和启动扫描标为失败，旧向量保持完好。
- **保持不变。** IPC 结构、条目状态和数据库 schema（不需要迁移）；同名冲突检测以及「重命名 / 替换」的结果；知识库恢复。恢复仍在调用内部复制，因为它的目标库是新建的（这把锁不会挡住其他操作），而且它依赖全有或全无的回滚。

不在本次范围内：为文件条目提供明确的「获取中」状态（作为下一项改动，并与本改动一起发布：让文件条目使用 `preparing`，这需要一次重建表的迁移）；UI 上按文件的复制进度和整体导入进度；重试和嵌入回填是否真的需要从原文件重新获取（#22092）；把 `replace` 的清除挪到新文件复制成功之后（本改动之后，复制失败会留下一个可见、可重建索引的条目，而不是报错且什么都没添加）；以及文件处理 30 分钟时限把排队时间也计算在内的问题。

## 考虑过的替代方案

- 继续在 `addItems` 里复制，由渲染进程分批提交：各批之间会释放锁，但每批复制期间仍然持锁，静默等待依旧存在；而且由于某批没有冲突时 `detect` 会立即写入，还需要新增一个冲突预检接口。
- 在锁外复制，但仍在 `addItems` 内完成：锁被释放了，但调用方仍要等每一个字节，一个失败仍会让整次添加失败。
- 以 `idle` 状态建行，并给复制任务声明 `recovery: 'retry'`：复制不花钱，崩溃后自动续做很有吸引力。暂不采用，因为启动扫描、重建索引准入和渲染进程都不会推动 `idle` 条目往前走，复制任务一旦因任何原因丢失，对应的行就会卡住；`abandon` 与其他所有索引任务的恢复方式保持一致。
- 以更高的队列优先级排入复制任务，让它们插到待处理的索引任务之前：`EnqueueOptions.priority` 已经存在，可以把等待时间压到最多等一个正在运行的任务。暂缓，因为同一个库上复制与索引之间该如何分配并发还没有定论。
- 每次重建索引请求仍只用一个任务，在任务内逐个处理根条目，每个根条目在自己的锁段里暂存并提交：任何根条目都不会在没有后续任务的情况下处于激活状态，但任何一次删除或 `replace` 仍会取消整个任务，还没轮到的根条目会悄悄保留旧索引（嵌入回填时则完全没有向量）。
- 重建索引时，在进锁之前把每个文件都复制到临时文件，锁内只做重命名：能保留单一锁段，但会同时持有所有选中文件的临时副本（启用嵌入模型时就是整个库）。先激活，就能让每次写入直接落盘，一次只处理一个文件。
- 在本次改动中就让复制中的文件行使用 `preparing`：让「字节尚未落盘」有一个明确的状态，启动恢复、重建索引准入和轮询都已能正确处理它。推迟到单独的改动，因为 `knowledge_item_type_status_check` 约束和实体 schema 都规定 `preparing` 只能用于目录，需要一次重建表的迁移。

## 验证

- AC1 — `KnowledgeIngestionService.addItems`（`src/main/features/knowledge/ingestion/KnowledgeIngestionService.ts`）在锁内预留 `raw/` 路径并建行后立即入队 `knowledge.copy-sources` 并返回，字节复制在锁外异步执行，由 `src/main/features/knowledge/__tests__/KnowledgeService.test.ts` 与 `src/main/features/knowledge/tasks/__tests__/copySourcesJobHandler.test.ts` 验证。
- AC2 — 文件与目录在锁外复制且不阻塞同库并发变更由 `src/main/features/knowledge/tasks/copySourcesJobHandler.ts` 实现，并由 `src/main/features/knowledge/tasks/__tests__/copySourcesJobHandler.integration.test.ts` 验证。
- AC3 — 单个源文件复制失败仅标记对应条目失败而不影响同批其余条目由 `src/main/features/knowledge/tasks/copySourcesJobHandler.ts` 实现，并由 `src/main/features/knowledge/tasks/__tests__/copySourcesJobHandler.test.ts` 与 `src/main/features/knowledge/tasks/__tests__/copySourcesJobHandler.integration.test.ts` 验证。
- AC4 — 删除复制中条目或知识库时取消 `knowledge.copy-sources` 任务且不遗留 `raw/` 文件由 `src/main/features/knowledge/types.ts`（`KNOWLEDGE_JOB_TYPES`）与 `src/main/features/knowledge/tasks/copySourcesJobHandler.ts` 实现，并由 `src/main/features/knowledge/tasks/utils/__tests__/cancel.test.ts` 与 `src/main/features/knowledge/tasks/__tests__/copySourcesJobHandler.integration.test.ts` 验证。
- AC5 — `recovery: 'abandon'` 与重启后标记 `indexing_interrupted` 及可重新索引由 `src/main/features/knowledge/tasks/__tests__/copySourcesJobHandler.test.ts` 与 `src/main/features/knowledge/__tests__/KnowledgeService.test.ts` 验证。
- AC6 — 同名冲突检测、重命名/替换语义及恢复的全有或全无行为保持不变，由 `src/main/features/knowledge/__tests__/KnowledgeService.test.ts` 与 `src/main/features/knowledge/__tests__/KnowledgeService.integration.test.ts` 验证。
- AC7 — 批量导入即时列出及复制期间并发删除不阻塞由 `src/main/features/knowledge/ingestion/KnowledgeIngestionService.ts` 与 `src/main/features/knowledge/tasks/copySourcesJobHandler.ts` 实现、在 `src/main/features/knowledge/README.md` 记录，并由 `src/main/features/knowledge/tasks/__tests__/copySourcesJobHandler.integration.test.ts` 覆盖。
- AC8 — 重建索引拆分为两段锁并在锁外重写字节、按所选根检查删除而不阻断容器重建由 `src/main/features/knowledge/tasks/reindexSubtreeJobHandler.ts` 实现，并由 `src/main/features/knowledge/tasks/__tests__/reindexSubtreeJobHandler.test.ts` 与 `src/main/features/knowledge/tasks/__tests__/reindexSubtreeJobHandler.integration.test.ts` 验证。
- AC9 — 每个根独立入队一个 `knowledge.reindex-subtree` 任务以隔离删除影响由 `src/main/features/knowledge/ingestion/KnowledgeIngestionService.ts` 实现，并由 `src/main/features/knowledge/tasks/__tests__/reindexSubtreeJobHandler.integration.test.ts` 验证（其中向量回填条款已由 `.agents/notes/implemented/architecture/2026-10-22-knowledge-backfill-from-in-base-copy.md` 取代）。

## 影响

- 已知限制：从添加到复制之间的时间窗口由零变为排队等待的时长。同一个库队列里的知识库任务按先进先出执行，所以如果库里还有更早排队的工作（例如上一次导入的索引），这次导入要等这批积压清完才开始复制，耗时可能远超复制本身。复制完成之前，条目仍然依赖原文件；此时移动或删除原文件，或者拔掉它所在的磁盘，都会让这个条目失败（而不是整次添加失败），而列表里这类条目和其他条目一样显示为 `processing`。
- 已知限制（在本 stack 发布前修复）：重建索引任务仍是 `recovery: 'abandon'`，所以退出应用时还没进入第一段锁的重建索引任务，会在下次启动时被取消，且不会改动它的根条目。它们的旧索引仍可搜索，这对刷新没有影响；但对嵌入回填来说，这些条目没有向量，却仍显示为 `completed`。`main` 在它唯一的重建索引任务进入锁段之前也有同样的缺口（#22365）；每个根条目一个任务，会把这个窗口扩大到回填任务仍在排队的整段时间。叠在 #22094 之上的后续 PR 会通过改造回填本身来修复它：开启模型时就把条目标为进行中，并从库内副本逐个索引叶子条目，因此本 stack 不会带着扩大后的窗口发布。该改动部分取代本笔记（AC9 中关于回填的部分以及这条限制），见[回填 Spec](2026-10-22-knowledge-backfill-from-in-base-copy.md)。
- 一次重建索引会为每个根条目在库队列里增加一条任务记录，所以大批量重建索引之后排入的工作（另一次导入的复制、删除的清理）要排在它后面，与上面的复制积压相同；删除本身仍会立即生效。
- 复制任务与索引共用本库队列的五个并发位，因此大批量导入会拖慢同一个库里其他条目的索引（影响的是吞吐，而不是峰值负载），并且每个文件会多出一条任务记录，直到 JobManager 的 GC 清理掉。
- `processing` 现在还涵盖「等待复制」和「复制中」；在进度相关的后续工作之前，UI 无法区分它们。
- 条目行存在不再意味着它的字节已在磁盘上。调度和文件处理的启动挪到复制任务的交接步骤之后；在明确的状态落地之前，有两个读取方仍存在这个缺口：预览一个正在复制的条目（`knowledge.get_file_path`）时找不到文件；在部分文件仍在复制时恢复知识库，这些条目会被当作来源缺失而跳过。
