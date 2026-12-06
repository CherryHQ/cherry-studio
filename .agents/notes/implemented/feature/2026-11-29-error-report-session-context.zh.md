# Agent Note：在消息错误报告中附带会话上下文

Status: implemented

[English](2026-11-29-error-report-session-context.md) | 中文

## 问题

错误报告可以附带出错会话最近 24 小时的记录，以及同一时间范围内的持久化 Trace。相关历史可能更早，关闭开发者模式时通常缺少失败的 HTTP 交互。

## 决策

沿用[现有主动勾选机制](../bug-fix/2026-11-20-problem-report-chat-consent.md)，附带截至所选错误消息的已保存分支，以及 Cherry 为这次执行采集到的提供商交互。主进程检查消息归属和错误状态。较早的历史在诊断包预算允许时也会附带，预算会为提供商交互和最近一条消息预留空间。

主进程默认采集常规 Trace span。开发者模式关闭时，落盘内容只包含执行元数据。开发者模式开启后，前端会展示 Trace 查看器。限量的请求和响应正文随 HTTP span 关联，仅保留在内存中。缓存会释放成功执行的数据，最多保留 16 次失败执行，每次最多 8 个 HTTP span，每段正文最多 64 KiB，24 小时后或应用重启时失效。内部网关按所属的智能体回复关联。

## 考虑过的其他方案

- 另建采集和保留流程，会重复 Trace 的传输采集和执行关联。
- 为所有用户启用第三方 SDK 的详细 Trace，会在报告采集边界之外保留提示词、工具内容和原始 HTTP 数据。
- 导出原生历史文件会依赖每种运行时的存储格式，也可能采集其他分支或本地工具数据。

## 影响

用户勾选后，报告通过 TraceStorageService 附带所选失败执行的 HTTP span 和已保存的会话分支。报告排除按时间范围导出的 Trace 归档及可能包含请求数据的详细级别日志。预填错误使用安全的提供商摘要。附件移除结构化 HTTP 凭据，并对持久化的错误文本脱敏。提示词和工具内容依然属于用户主动选择上传的数据。清单标记附件不可用的情况，每个交互标记正文不可用、不完整或截断的情况。绕过 Cherry 传输层的提供商调用无法提供采集到的 HTTP 正文。提交失败时保留归档，以便重试或保存到本地。

## 验证

- AC1 — `DiagnosticUploadPanel.test.tsx`、`ErrorDetailModal.test.tsx` 的报告交接测试，以及 Electron 未勾选时生成的 ZIP，验证了默认未勾选、错误消息关联，以及包中没有历史、正文附件和 Trace。
- AC2 — `DiagnosticBundleService.test.ts` 验证了两类会话的归档，包括较早的历史，并确认无关话题无法生成附件。Electron ZIP 包含所选的普通 Chat 会话和 Pi 智能体会话。
- AC3 — 关闭 Electron 开发者模式后，普通 Chat 和 Pi Durable 智能体均调用了返回 HTTP 400 的本地测试服务。各自的 ZIP 包含匹配的出站请求正文和脱敏响应。`customFetch.test.ts` 验证了并发执行，以及重试时仍能取得较早的失败记录。
- AC4 — `customFetch.test.ts` 验证了不完整与截断的正文。`DiagnosticBundleService.test.ts` 验证了上下文不可用、包的保留，以及重试时复用归档。
- AC5 — `customFetch.test.ts` 验证了字节上限、过期、凭据脱敏、交付给调用方的原始响应，以及取消传递到上游。Electron ZIP 检查验证了原生错误文本中的凭据已移除。
- AC6 — 关闭开发者模式后，本地 Electron HTTP 400 测试生成了仅含元数据的 JSONL Trace 文件。Chat 和 Pi Durable 勾选后的 ZIP 包包含对应 HTTP span、请求和脱敏响应。未勾选的 ZIP 包没有 Trace 附件。切换开发者模式后，前端展示查看器，并加载了已经采集的 HTTP span。`TraceStorageService.test.ts` 验证默认落盘时移除正文和事件载荷。
