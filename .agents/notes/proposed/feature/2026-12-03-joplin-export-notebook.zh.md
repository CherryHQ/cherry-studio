# Agent Note: Joplin 导出的默认笔记本

Status: proposed

[English](2026-12-03-joplin-export-notebook.md) | 中文

## 问题

Cherry Studio 的 Joplin 设置保存了 Web Clipper 连接和导出选项，但共享导出函数调用 `POST /notes` 时未提供笔记本 ID。按多个笔记本组织内容的用户需要在 Joplin 中手动移动已导出的笔记。[Issue #11139](https://github.com/CherryHQ/cherry-studio/issues/11139)

## 方案

在「设置 → 数据 → Joplin」中增加可选的默认笔记本。使用已配置的 Clipper URL 和令牌读取笔记本。使用 `GET /folders` 的平铺响应，读取 `id`、`title` 和 `parent_id`，并在 `has_more` 为真时继续分页。显示笔记本路径以区分不同分支中的同名笔记本。完整路径重复时，在列表选项和选中标签中可见地附加各笔记本的完整 ID，确保刷新或重新排序后仍能稳定区分。通过 Preference 保存选定 ID。Clipper URL 变更后按新连接处理，忽略旧连接迟到的响应。实现时用受支持的 Joplin Desktop 版本核对列表接口。[Joplin Data API](https://joplinapp.org/help/api/references/rest_api/) · [Joplin 笔记本路由](https://github.com/laurent22/joplin/blob/dev/packages/lib/services/rest/routes/folders.ts)

所有现有 Joplin 导出入口使用共享的 `POST /notes` 请求，将已保存的 ID 作为 `parent_id` 传入。未选择笔记本时省略该字段，沿用 Joplin 当前的默认落点。用户可以清除选择。发送 `POST /notes` 前，使用同一连接验证选定笔记本。验证发现笔记本已删除、不可用或验证失败时，不发送创建请求，给出可操作的导出错误提示，并保留选择以便用户更改或清除。失败时避免向其他笔记本发起第二次创建请求。这项预检查不能使验证与创建成为原子操作。

## 考虑过的替代方案

- 每次导出时询问目标。适合频繁更换目标，同时为每次导出增加一步操作。
- 手动输入笔记本名称。同名和重命名会让目标难以确定。

## 验收标准

- AC1 — 设置页显示 API 首页以外的笔记本，并区分不同分支中的同名笔记本，包括两个 `Work/Inbox` 目标这类完整路径重复的情况。重复路径的列表选项和选中标签可见地包含完整笔记本 ID，刷新或重新排序后仍可区分。选定的 ID 在应用重启后仍然有效。 (verification: renderer | Electron)
- AC2 — 选定笔记本持续可用时，所有现有 Joplin 导出入口都将笔记创建在其中。升级后没有选项值或用户主动清除选择时，沿用 Joplin 当前的默认落点。 (verification: renderer | Electron)
- AC3 — 加载列表失败可以重试，已保存的选择得以保留。目标验证发现选定笔记本已删除、无权访问或验证失败时，导出给出可恢复的错误、保留选择，且不发送 `POST /notes` 请求。该保证截至预检查验证成功；创建前删除笔记本仍存在下文所述的竞态。 (verification: renderer | Electron)
- AC4 — 更改 Clipper URL 后，旧连接的选择和仍在请求中的列表结果均不会影响新连接。 (verification: renderer)

## 风险

目标验证与创建笔记是独立请求，笔记本可能在验证成功后、`POST /notes` 前消失。Joplin `v3.8.5` 源码会传递调用方提供的 `parent_id`，且共享权限检查允许父笔记本不存在，因此失效 ID 可能被接受而非拒绝。此 Spec 不保证该时间窗口内请求会被拒绝，也不保证不会持久化笔记。目前尚未在运行中的 Desktop 版本上验证真实 Clipper 响应和笔记持久化状态；实现时需记录两者及所测试的版本，不能假定会报错或落到安全位置。[Joplin 笔记路由](https://github.com/laurent22/joplin/blob/1b81da43a185394c460a20d4f4f4867fe73cd572/packages/lib/services/rest/routes/notes.ts#L164-L170) · [Joplin 父笔记本缺失检查](https://github.com/laurent22/joplin/blob/1b81da43a185394c460a20d4f4f4867fe73cd572/packages/lib/models/utils/readOnly.ts#L51-L64)

Joplin 允许笔记本同名，因此完整路径也可能重复。可见的 ID 区分必须覆盖这些冲突。[Joplin 笔记本保存逻辑](https://github.com/laurent22/joplin/blob/1b81da43a185394c460a20d4f4f4867fe73cd572/packages/lib/models/Folder.ts#L1148-L1183)

诊断信息和验证材料均不得包含连接凭据。
