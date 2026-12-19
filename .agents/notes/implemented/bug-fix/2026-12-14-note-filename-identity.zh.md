# Agent Note: 笔记文件名判定

Status: implemented

[English](2026-12-14-note-filename-identity.md) | 中文

## 问题

[问题 #27271](https://github.com/CherryHQ/cherry-studio/issues/27271) 报告用户输入当前文件名时会收到重名提示。在区分大小写的卷上，统一拼回小写后缀会掩盖 `Existing.md` 与 `Existing.MD` 共存时的真实冲突。

## 决策

[NotesService](../../../../src/renderer/services/NotesService.ts) 在输入与当前显示标题或文件名完全一致时保留原文件。仅后缀大小写变化时，[文件处理器](../../../../src/main/ipc/handlers/file.ts) 在父目录中逐字匹配请求的文件名。独立目录项会阻止改名，读取失败则向调用方传递错误。

## 考虑过的替代方案

直接检查路径是否存在可能在不区分大小写的卷上匹配到源文件。文件搜索可能漏掉被忽略的文件和符号链接。解析链接可能混淆两个独立目录项。

## 后果

判断后缀别名需要读取一次目录，检查过程不会移动文件。其他改名操作沿用原有的文件名检查和变更流程。

## 验证

- Regression — [渲染进程测试](../../../../src/renderer/services/__tests__/NotesService.test.ts) 覆盖两个方向的重名冲突、单文件别名和读取失败。[处理器测试](../../../../src/main/ipc/handlers/__tests__/file.test.ts) 在真实临时目录中检查精确拼写、忽略规则和链接。
