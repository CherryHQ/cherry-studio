# Agent Note: 按 Preview 构建的基础版本检查官方插件兼容性

Status: implemented

[English](2026-12-30-official-plugin-preview-version.md) | 中文

## 问题

[Preview 工作流](../../../../.github/workflows/preview-release.yml)在桌面端版本号后附加提交 ID。由于 `>=2.2.12 <3` 这个范围排除了预发布版本，声明该范围的签名插件在 `2.2.12-preview-72357f3` 的「发现」中消失了。同一项检查也阻止了下载。

## 决策

[官方插件宿主](../../../../src/main/features/plugins/package/official/runtime.ts)确定兼容性检查所用的版本时，仅对符合 `X.Y.Z-preview-<sha>` 格式且提交 ID 恰好为七位小写十六进制数的版本取基础版本号。其他地方仍使用完整应用版本号。SDK 版本范围和插件发布渠道保持不变。

## 考虑过的替代方案

允许所有预发布版本会同时放行无关的测试版，且最低稳定版本对应的 Preview 仍低于下限。只修改「发现」的筛选条件会导致列表与归档校验结果不一致。

## 后果

Preview 构建可以使用与基础版本相同的签名插件版本。如果工作流更改版本号格式，需同步更新宿主和测试。

## 验证

- 回归验证 — [官方下载测试](../../../../src/main/features/plugins/__tests__/officialDownload.test.ts)确认达到最低版本及高于下限的兼容版本可以列出并验证签名包，同时拒绝超出范围的 Preview 构建、Beta 版和无法识别的版本后缀。
