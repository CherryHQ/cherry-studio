# Agent Note: MCP JSON 与助手批量导出

Status: implemented

[English](2026-11-03-mcp-and-assistant-export.md) | 中文

## Problem

用户可以导入 MCP 配置和助手预设数组，却无法导出 MCP 配置或选择多个助手导出到同一个文件。以名称为键的 MCP 文件可能悄然丢失重复名称或不受支持的键。助手目录的第一页也不是完整的导出数据源。

## Decision

仅在渲染进程中添加导出操作，复用现有读取接口和原生文件保存能力。MCP 导出使用完整列表，排除内置和内存服务器，显式选取可导入的配置字段，保留凭据及本地包路径，补全缺失的传输类型，并验证结构和服务器数量。名称为 `__proto__` 时，在保存前拒绝整个导出。服务器名称只是显示标签，不是身份，因此同名的可导出服务器使用不同的键导出：第一个保留原名，之后每个取第一个既未被占用、也不是其他导出服务器名称的 `<name>-<n>` 键，且每个条目保留原始 `name` 字段，导入时会重建为显示名相同的独立服务器。

助手批量导出每次打开都重新分页读取，直到获得完整的未删除列表。对话框默认按 ID 全选，独立搜索保留隐藏项的选择，并支持对完整列表全选或取消全选。分组必须成功解析，仅为选中的助手读取有序提示词；任何分组无法解析或读取失败都禁止保存。按读取顺序将选中记录保存为一个旧版预设数组，UTF-8 大小上限为 5,242,880 字节。取消或失败保留选择；仅在返回保存路径后关闭对话框并提示成功。打开周期标记防止旧读取或保存结果影响后续打开的对话框。

本说明保持 `proposed`；本 PR 不声称已获得针对 Spec 当前提交的 Approval。

## Alternatives considered

- 名称重复时拒绝导出，会让允许重名之后的配置无法备份。只给文件键加后缀不会改变任何已存储的名称；把键当作名称读取的客户端会看到后缀。
- 只导出部分数据或改变导入语义会掩盖数据丢失。
- 脱敏凭据或打包本地文件会引入不同的传输契约。
- 复用目录页会遗漏第 500 个之后的助手，并继承无关筛选条件。
- 修改单个导出或导入会将兼容性工作扩展到这两个操作之外。

## Verification

- AC1 — `src/renderer/utils/mcpTransfer.ts` 通过现有导入结构校验导出混合传输类型的 MCP 配置并保留名称、URL 别名及本地包路径；由 `src/renderer/utils/__tests__/mcpTransfer.test.ts` 覆盖。
- AC2 — `src/renderer/utils/mcpTransfer.ts` 为同名服务器分配不冲突的 `<name>-<n>` 导出键、保留原始 `name`、在保存前拒绝 `__proto__` 并保留大小写不同名称及 `constructor`；由 `src/renderer/utils/__tests__/mcpTransfer.test.ts` 覆盖（PR #26233 更新）。
- AC3 — `src/renderer/utils/mcpTransfer.ts` 原样保留已存储凭据及显式 `false`、`0`、`""` 和空集合；由 `src/renderer/utils/__tests__/mcpTransfer.test.ts` 覆盖。
- AC4 — `src/renderer/hooks/resourceCatalog/useResourceCatalogController.ts` 与 `src/renderer/pages/extensions/plugins/PluginsSettings.tsx` 在分配键前排除内置/内存服务器并独立于目录搜索导出完整列表；由 `src/renderer/hooks/resourceCatalog/__tests__/useResourceCatalogController.test.tsx` 与 `src/renderer/pages/extensions/plugins/__tests__/PluginsSettings.test.tsx` 覆盖。
- AC5 — `src/renderer/components/resourceCatalog/dialogs/export/ExportAssistantsDialog.tsx` 读取超出 500 条的全部页面并用打开周期防过期结果覆盖；由 `src/renderer/components/resourceCatalog/dialogs/export/__tests__/ExportAssistantsDialog.test.tsx` 覆盖。
- AC6 — `src/renderer/components/resourceCatalog/dialogs/export/ExportAssistantsDialog.tsx` 按读取顺序导出含已解析分组与有序提示词的旧版数组，分组或提示词失败时不保存；由 `src/renderer/components/resourceCatalog/dialogs/export/__tests__/ExportAssistantsDialog.test.tsx` 覆盖。
- AC7 — `src/renderer/components/resourceCatalog/dialogs/export/ExportAssistantsDialog.tsx` 支持默认按 ID 全选、整表全选/取消、搜索隐藏项保留选择、取消与重试；由 `src/renderer/components/resourceCatalog/dialogs/export/__tests__/ExportAssistantsDialog.test.tsx` 覆盖。
- AC8 — `src/renderer/components/resourceCatalog/dialogs/export/ExportAssistantsDialog.tsx` 在保存前强制 5,242,880 UTF-8 字节上限并允许恰好相等；由 `src/renderer/components/resourceCatalog/dialogs/export/__tests__/ExportAssistantsDialog.test.tsx` 覆盖。
- AC9 — 既有单个导出以及 MCP/助手导入契约由 `src/renderer/hooks/resourceCatalog/__tests__/useResourceCatalogController.test.tsx` 与 `src/renderer/utils/__tests__/mcpTransfer.test.ts` 保持覆盖。
- AC10 — 渲染进程语言包（`src/renderer/i18n/locales/*.json`）与双语文档（含本双语 Agent Note）均包含全部导出文案与说明。
- AC11 — `src/renderer/components/resourceCatalog/dialogs/export/ExportAssistantsDialog.tsx` 与 `src/renderer/hooks/resourceCatalog/useResourceCatalogController.ts` 的原生保存/取消接线与键盘交互由渲染层单元测试覆盖；本次校验未重新执行 Electron 真机验收。

## Consequences

文件包含凭据，分享时需谨慎。包路径不会携带二进制程序或文件。现有助手导入拒绝空提示词；导出不会编造内容，也不承诺所有助手都能往返导入。并发读取不是原子快照。原生对话框、目标环境依赖和 Windows 行为仍需运行时测量。不提议修改主进程、IPC、DataApi、结构定义或迁移。
