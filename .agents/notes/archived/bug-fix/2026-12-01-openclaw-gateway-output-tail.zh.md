# Agent Note: 限制 OpenClaw 网关输出并记录启动后的崩溃

Status: implemented

[English](2026-12-01-openclaw-gateway-output-tail.md) | 中文

## 问题

网关的 stdout 和 stderr 监听器在进程整个生命周期内都把每个数据块追加到两个字符串中，但只有启动诊断会读取它们。长时间运行的网关会让主进程内存无限增长。网关在变为健康后崩溃时，日志中没有任何原因：定期健康探测只会把它标记为已停止。网关错过启动期限后，启动已被报告为失败，进程却仍在运行。

## 决策

用 `createOutputTail` 在进程整个生命周期内保留每个流的最后 4 KiB。启动失败时仍报告所保留输出的前五行。网关变为健康后，若出现非 Cherry 发起的退出，会记录一条警告，包含退出码、信号和脱敏后的尾部输出。警告在 `close` 时发出，确保 stderr 的最后几行已经到达。停止和服务关闭会在终止进程前把它标记为正在停止。启动超时会先终止进程树，再报告超时；终止失败只记录日志，仍保留超时错误。

## 考虑过的替代方案

- 只在启动期间采集、之后解除监听并持续排空管道，可以限制内存，但之后的崩溃仍没有原因。
- 保留输出开头适合启动失败，但会丢掉解释后续崩溃的那些行。Puppeteer 和 Playwright 在浏览器进程的整个生命周期内保留一段有界的最近输出。
- 用退出码区分主动停止和崩溃在 Windows 上不可行，因为 `taskkill /F` 同样以退出码 1 结束。

## 影响

每个网关最多保留约 8 KiB 输出。超过 4 KiB 的启动输出会丢失开头，因此启动诊断从保留的尾部开始。如果某个子孙进程一直占用管道，崩溃警告会等到它退出后才出现。

## 验证

- Regression — `pnpm exec vitest run --project main src/main/services/__tests__/OpenClawService.test.ts -t "exits on its own"`：健康网关崩溃时会记录最后一行 stderr，且在 1.6 MB 输出后保留的 stdout 少于 16 KiB。
- Regression — `pnpm exec vitest run --project main src/main/services/__tests__/OpenClawService.test.ts -t "Cherry stopped"`：停止网关不会记录为意外退出。
- Regression — `pnpm exec vitest run --project main src/main/services/__tests__/OpenClawService.test.ts -t "never became healthy"`：启动超时会终止进程树，终止失败时仍保留超时错误。
- Regression — `pnpm exec vitest run --project main src/main/services/__tests__/OpenClawService.test.ts -t "crashes before becoming healthy"`：启动期崩溃仍会报告其 stderr 行。
