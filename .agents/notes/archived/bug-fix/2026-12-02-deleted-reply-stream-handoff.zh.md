# Agent Note: 删除后清除实时回复残留

Status: implemented

[English](2026-12-02-deleted-reply-stream-handoff.md) | 中文

## Problem

流式回复结束后，如果读取历史暂时失败，消息列表仍可使用最后一份实时快照。随后执行删除时，已保存的消息会从分支中移除。如果更早的分页还未加载，列表无法确定缺失的回复是否已删除，可能再次追加旧快照。

## Decision

回复交接通过现有消息详情端点，按已保存的消息 ID 确认是否删除。详情明确返回 `Message` 不存在时，清除对应执行尝试的快照。即使页面数据相同，成员变更通知也能触发重新确认，例如整组删除先移除缓存行、随后才提交删除。正常交接暂停期间，仍可确认未定位的已保存回复是否已删除。

## Alternatives considered

- 将所有分页缺失视为删除。分页加载不完整或数据暂时不可读取时，对应回复仍可能有效。
- 等待新页面触发再次读取。删除提交后，先前已更新的页面内容可能相同，分页刷新也可能独立于详情读取失败。

## Consequences

未定位的已保存回复可能在分支刷新之外额外读取一次详情。暂时性错误仍保留实时内容兜底。没有已保存 ID 的活跃回复和正在等待工具审批的回复继续使用原有交接行为。

## Verification

- Regression — `pnpm test:renderer src/renderer/hooks/__tests__/historyRowProjection.test.ts`：覆盖部分历史、整组删除时分页刷新失败，以及另一模型等待审批时的删除。
- Regression — `MP-28`：Windows Electron 消息操作用例确认，删除重新生成的回复后，回复会从可见会话和已保存分支中消失。
