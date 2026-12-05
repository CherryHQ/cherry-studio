# Agent Note: Joplin 导出的默认笔记本

Status: proposed

[English](2026-12-03-joplin-export-notebook.md) | 中文

## 问题

Cherry Studio 的 Joplin 设置保存了 Web Clipper 连接和导出选项，但共享导出函数调用 `POST /notes` 时未提供笔记本 ID。按多个笔记本组织内容的用户需要在 Joplin 中手动移动已导出的笔记。[Issue #11139](https://github.com/CherryHQ/cherry-studio/issues/11139)

## 方案

在「设置 → 数据 → Joplin」中增加可选的默认笔记本。使用已配置的 Clipper URL 和令牌读取笔记本。使用 `GET /folders` 的平铺响应，读取 `id`、`title` 和 `parent_id`，并在 `has_more` 为真时继续分页。显示笔记本路径以区分不同分支中的同名笔记本，通过 Preference 保存选定 ID。Clipper URL 变更后按新连接处理，忽略旧连接迟到的响应。实现时用受支持的 Joplin Desktop 版本核对列表接口。[Joplin Data API](https://joplinapp.org/help/api/references/rest_api/) · [Joplin 笔记本路由](https://github.com/laurent22/joplin/blob/dev/packages/lib/services/rest/routes/folders.ts)

所有现有 Joplin 导出入口使用共享的 `POST /notes` 请求，将已保存的 ID 作为 `parent_id` 传入。未选择笔记本时省略该字段，沿用 Joplin 当前的默认落点。用户可以清除选择。选定笔记本已删除或不可用时，导出应给出可操作的错误提示，并保留选择以便用户更改或清除。验证目标和创建笔记应使用同一连接。失败时避免向其他笔记本发起第二次创建请求。

## 考虑过的替代方案

- 每次导出时询问目标。适合频繁更换目标，同时为每次导出增加一步操作。
- 手动输入笔记本名称。同名和重命名会让目标难以确定。

## 验收标准

- AC1 — 设置页显示 API 首页以外的笔记本，并区分不同分支中的同名笔记本。选定的 ID 在应用重启后仍然有效。 (verification: renderer | Electron)
- AC2 — 所有现有 Joplin 导出入口都将笔记创建在选定笔记本。升级后没有选项值或用户主动清除选择时，沿用 Joplin 当前的默认落点。 (verification: renderer | Electron)
- AC3 — 加载列表失败可以重试，已保存的选择得以保留。选定笔记本已删除或无权访问时，导出给出可恢复的错误，且不会在其他位置创建笔记。 (verification: renderer | Electron)
- AC4 — 更改 Clipper URL 后，旧连接的选择和仍在请求中的列表结果均不会影响新连接。 (verification: renderer)

## 风险

列表读取与创建笔记是独立请求，笔记本可能在两次请求之间消失。除测试夹具外，还需验证真实 Clipper 的错误和落点行为。诊断信息和验证材料均不得包含连接凭据。
