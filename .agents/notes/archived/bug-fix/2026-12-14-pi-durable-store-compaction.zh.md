# Agent Note: 编辑后压缩 Pi Durable 存储

Status: implemented

[English](2026-12-14-pi-durable-store-compaction.md) | 中文

## 问题

每次编辑丢弃的工具结果都可能长期留在共享 SQLite 文件中。只要还有引用，整文件回收就会保留该文件。派发时还可能跳过待处理助手消息预留的上下文，恢复已丢弃的分支。

## 决策

Pi Durable 使用编辑时预留的上下文。发布后或扫描孤立资源时，如果有记录可省略，驱动会重建已关闭且没有待处理工作的版本 2 存储。只有同一会话的编辑分支继承自某个活跃根上下文、检查点有效、保留的输入均可解析，且没有可选分支头或回收站中的会话需要该根上下文时，驱动才会限制其保留范围。分叉边界和子会话归属关系可能扩大保留范围。

版本 2 存储的保留分析和重建 SQL 位于 Cherry 本地 `@earendil-works/pi-durable` patch 的 `storage/sqlite/node` 接口后面，并由预期的表和列指纹校验保护；Cherry 只负责映射产品声明并处理文件发布和清理。驱动验证并 fsync 新文件，复查压缩条件和产品数据快照，再以原子方式仅更新文件名。文件名切换会先 checkpoint，再删除源文件。发布失败时保留原文件；崩溃或删除受阻留下的未引用 durable 文件和 sidecar 由周期扫描在 freshness gate 后回收。回滚后已准备的分叉保持非活动状态，直到可以安全重建。

## 考虑过的替代方案

原地截断可能破坏共享历史。把截断位置设为零会丢失没有检查点的输入。关闭共享存储的其他会话会打断无关工作。现有扫描会重试推迟的工作，无需新增定时器。

## 后果

重建需要临时磁盘空间。保留的文档会保留修订历史。pi-durable schema 变化时，压缩会推迟到 patch 重新适配后；未来应以上游 prune API 替换该 patch。进程崩溃或删除受阻留下的未引用 durable 文件由周期 orphan-file sweep 回收；重复扫描在 store 文件未变化时跳过。最后一个引用消失后，仍由整文件回收处理。

## 验证

- Regression — `PiDurableRuntimeConnection.native.test.ts`：检查多次编辑后文件实际缩小、按预留上下文派发、共享会话恢复和最终清理。
- Regression — `compactDurableStore.test.ts`：检查继承的截断位置和证据不足时的保守保留策略。
- Regression — `PiDurableRuntimeDriver.test.ts`：检查快照过期、复制失败、checkpoint 失败保留旧文件、orphan-file sweep 重试和未变化 store 跳过。
