# Agent Note: 检查 ACP 移动操作的两端并按会话工作区解析终端 cwd

Status: implemented

[English](2026-12-14-acp-move-paths-terminal-cwd.md) | 中文

## 问题

在 `acceptEdits` 模式下或会话已授予写权限后，ACP 权限策略会在提取到的所有路径都位于工作区内时自动批准修改操作。原始输入的路径提取只读取 `path`、`file_path` 及其变体写法，因此当移动操作的 `rawInput` 用 `old_path` 和 `new_path` 表示两端时，最多只能提取到其中一个。源路径在工作区内、目标路径在工作区外的移动操作会在不弹出审批的情况下被批准。目前没有已知的预置 agent 发送这些键；此修改在出现这样的 agent 之前补上缺口。

`terminal/create` 直接使用未解析的 `params.cwd`，这与 [ACP 相对文件路径](2026-12-04-acp-relative-fs-paths.md) 为文件回调修复的问题相同。相对的 `cwd` 会按 Electron 主进程的工作目录启动进程，审批弹窗显示的也是原始的相对值。

## 决策

路径提取在原有键之外读取 `old_path`、`oldPath`、`new_path` 和 `newPath`，因此移动操作的两端都必须位于工作区内。`terminal/create` 只按会话 `cwd` 解析一次 `params.cwd`；审批输入、规范化的 shell 调用、可执行文件查找和进程启动都使用解析后的路径。`cwd` 为空或缺失时回退到会话 `cwd`。

## 考虑过的方案

- 只添加 `new_path`。以 `{ old_path: 外部, new_path: 内部 }` 发送的移动操作目前提取不到任何路径，会弹出审批；只加 `new_path` 后会提取到一个工作区内路径并被批准，从而移走工作区外的文件。
- 同时添加 `source` 和 `destination`。没有已知的 agent 发送这两个键，而且 `source` 作为键名过于宽泛，不宜当作路径处理。
- 因 ACP schema 将终端 `cwd` 定义为绝对路径而拒绝相对值。宿主已经会解析相对文件路径，拒绝会破坏宽松实现的 agent，也不能让任何检查更可靠。

## 影响

原始输入中以这些键携带工作区外端点的移动操作现在会弹出审批。绝对路径的终端 `cwd` 行为不变；相对路径在会话工作区内运行，审批弹窗显示绝对目录。执行权限不按路径限定范围，因此终端部分修复的是行为和审批显示，而不是权限绕过。

## 验证

- Regression — `pnpm test:main src/main/ai/runtime/acp/__tests__/acpPermissionPolicy.test.ts`：在 `acceptEdits` 模式下，`new_path`、`newPath`、`old_path` 或 `oldPath` 指向工作区外的移动操作会弹出审批，两端都在工作区内的移动操作会被允许；该测试在修改前的版本上失败，只添加 `new_path` 系列键时同样失败。
- Regression — `pnpm test:main src/main/ai/runtime/__tests__/connections.test.ts`：`cwd: 'sub'` 的 `terminal/create` 在审批中显示 `<会话 cwd>/sub`，并以该目录作为工作目录输出；该测试在修改前的版本上失败。
