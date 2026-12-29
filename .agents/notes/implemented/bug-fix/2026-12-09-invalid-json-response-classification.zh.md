# Agent Note：保留明确无效 JSON 响应的诊断

状态：已实施

[English](2026-12-09-invalid-json-response-classification.md) | 中文

## 问题

HTTP 400 分类器会将所有包含 `Invalid JSON payload received` 的消息排除在响应解析错误之外。提供商明确以 `Invalid JSON response` 标记响应错误时，也会因此隐藏响应诊断（[#26779](https://github.com/CherryHQ/cherry-studio/issues/26779)）。

## 决策

将明确包含 `Invalid JSON response` 的错误归为解析错误。保留对普通 `Invalid JSON payload received` 消息的现有排除规则，使提供商的字段校验拒绝仍归为请求错误。

## 考虑过的替代方案

- 移除 payload 排除规则会把 Google 字段校验拒绝误判为响应解析错误，并丢失有关请求设置的提示。
- 将所有 `Invalid JSON payload received` 消息都归为解析错误会产生相同的误判。

## 后果

提供商明确标记的无效上游响应会显示响应解析诊断。字段校验错误仍保留 HTTP 400 请求错误提示；其他错误文字仍按原规则分类。

## 验证

- 回归测试 — `src/shared/utils/__tests__/errorCategory.test.ts`：Issue 中的 HTTP 400 响应错误文字归为 `parse`，Google 字段校验案例仍归为 `bad_request`。
- 错误分类测试文件通过（289 项）；`pnpm build`、限定文件的 Oxlint 和 Oxfmt 检查通过。
