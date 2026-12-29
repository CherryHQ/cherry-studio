# Agent Note: 按会话工作区解析 ACP 宿主文件路径

Status: implemented

[English](2026-12-04-acp-relative-fs-paths.md) | 中文

## 问题

`AcpConnection` 处理 ACP `fs/write_text_file` 请求时，精确授权匹配和工作区检查都按会话 `cwd` 解析 `params.path`，实际写入却使用原始 `params.path`。Node 会按 Electron 主进程的工作目录解析相对路径，因此在 `acceptEdits` 模式下或会话已授予写权限后，`.bashrc` 这类相对路径会在不弹出审批的情况下通过工作区检查，并被写到工作区之外。审批弹窗和工具结果显示的也是原始路径。有人值守时的 `fs/read_text_file` 同样读取原始路径，读到的是错误的文件。

## 决策

每个处理器只按会话 `cwd` 解析一次 `params.path`。授权写入匹配、`evaluateAcpClientWrite`、审批输入、文件操作和工具结果都使用这个解析后的路径。读取在有人值守和 headless 模式下按同样方式解析，只有 headless 读取保留工作区检查。

## 考虑过的方案

- 因 ACP schema 将 `path` 定义为绝对路径而拒绝非绝对路径。宿主在 `requestPermission` 的 diff 路径和 headless 读取中已经接受并解析相对路径，拒绝它们会破坏宽松实现的 agent，也不能让检查更可靠。
- 只在权限判断内部解析，写入仍用原始路径。这样检查和写入的目标仍然不同，问题本身没有消除。

## 影响

绝对路径的行为不变。相对路径现在在会话工作区内读写；审批弹窗和 `ACP: Write` 工具部分携带绝对路径，渲染进程中的使用方仍按原方式显示或打开该路径。

## 验证

- Regression — `pnpm test:main src/main/ai/runtime/__tests__/connections.test.ts`：在 `acceptEdits` 模式下，相对路径写入不弹出审批、落在会话 `cwd` 而不是 `process.cwd()`，相对路径读取返回工作区内的文件；该测试在修改前的版本上失败。
