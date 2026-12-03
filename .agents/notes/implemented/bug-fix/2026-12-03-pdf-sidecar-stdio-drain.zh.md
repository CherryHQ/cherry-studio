# Agent Note: 限制 PDF 翻译进程退出后的输出等待

Status: implemented

[English](2026-12-03-pdf-sidecar-stdio-drain.md) | 中文

## 问题

PDF 翻译原本等待 BabelDOC 子进程的 `close` 事件结算。后代进程如果继承了输出管道，可以在直接子进程退出后继续持有管道，导致任务仍显示进行中，临时文件和网关凭据也无法及时释放。用本地 Node 子进程复现了继承管道导致的 `exit` 与 `close` 时间差。原 Windows 报告未提供直接子进程 PID 或事件顺序。[Issue #22936](https://github.com/CherryHQ/cherry-studio/issues/22936) · [Node 子进程事件](https://nodejs.org/api/child_process.html#event-close)

## 决策

收到 `exit` 后最多等待一秒收取剩余输出。如果先收到 `close`，立即用已收集的终止事件和标准错误结算。超时时根据已记录的退出状态和已收到的输出结算，并释放本地 stdout 和 stderr 句柄。取消、进程错误和成功状态沿用现有判定规则。

## 考虑过的替代方案

- 收到 `exit` 就立即结算。已写入的输出可能仍在缓冲区，包括终止 JSON 事件和有用的标准错误。
- 限制整个翻译任务的时长。这会影响其他阶段，也可能提前停止正常的长文档翻译。

## 后果

等待上限从直接子进程退出开始计算。超时后到达的输出可能不会出现在诊断中。常规清理会撤销临时网关凭据并删除临时输出。释放本地管道无法保证所有后代进程均已停止。

## 验证

- Regression — `vitest run --project main src/main/services/__tests__/PdfTranslationService.test.ts src/main/ipc/handlers/__tests__/translate.test.ts`：服务夹具发出 `exit` 并延迟 `close`，确认在迟到的 `close` 之前报告失败并完成清理。既有测试覆盖正常成功、失败与取消。原 Windows 环境尚未复测。
