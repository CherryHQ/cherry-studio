# Agent Note: 用共享大小上限约束 IPC 字节传输

Status: implemented

[English](2026-11-28-ipc-byte-transfer-limits.md) | 中文

## Problem

多处渲染进程到主进程的字节传输经结构化克隆过 IPC，且没有任何大小上限：主/渲染进程需同时持有完整副本，峰值内存成倍放大。包括 MCP `.dxt`/`.mcpb` 插件包上传（`plugin.install.preview_archive`，技能-MCP 插件迁移前为 `mcp.package.upload_dxt` / `upload_mcpb`）、`file.batch_create_internal_entries` 的 `bytes` 分支、经 legacy `File_Write` 通道的无路径剪贴板图片，以及 `file.write_if_unchanged` 的数据载荷。此前只有插件包服务在主进程侧有上限（100 MiB，且在克隆完成后才校验）；路由 schema 与渲染进程调用方均无限制。

## Decision

以 `src/shared/ipc/limits.ts` 中的共享契约为准，执行三层防护：`MCP_PACKAGE_UPLOAD_MAX_BYTES`（100 MiB，保持既有行为）、`FILE_IPC_MAX_BYTES_PER_ENTRY`（50 MiB）、`FILE_IPC_MAX_BATCH_BYTES_TOTAL`（100 MiB）。

- 渲染进程在 `arrayBuffer()` 之前预检 `file.size` / `blob.size`（插件包弹窗、会话粘贴、翻译页粘贴、发送时组装、笔记编辑器），长文本转文件粘贴经 `exceedsUtf8ByteLimit` 以无分配、早退出的方式预检 UTF-8 字节数（不调用 `TextEncoder.encode` 构造完整缓冲），超限载荷根本不进入 IPC；面向用户的提示中携带 MiB 上限。
- 主进程侧 zod 路由 schema 拒收超限缓冲。`base64` 按解码后字节数（扣除 padding，单条与批量总量共用同一 helper）判定，因此 50 MiB + 1 字节的图片被拒绝，而恰好 100 MiB 的带 padding base64 + 二进制混合被放行。`file.write_if_unchanged` 仅对 `entry` 句柄限流（内部附件）；`path` 句柄（用户文档）豁免，以保留文件夹模式导出中图片密集型 Markdown 的版本校验修复。同一条目 schema 支撑 `file.create_internal_entry` 与 `file.batch_create_internal_entries` 路由。
- 无 schema 通道的主进程侧兜底：`FileStorage.writeFile` 对二进制与字符串载荷仅在剪贴板拥有的临时写入（`tempDir` 内且带 `temp_file_*` 前缀）上限流——位于笔记目录的 `temp_file_archive.md` 等合法文档不在 temp 内，不受上限影响；笔记导入、配置目录导出与文件夹模式导出的图片资源等用户文件（非 temp 路径）对两种载荷均不受上限影响；`validateArchiveUploadPayload` 与 schema、渲染进程预检共用同一 `MCP_PACKAGE_UPLOAD_MAX_BYTES` 常量（服务端无独立常量需同步），并配有对应的 `plugin.install.preview_archive` schema refine。

用户文档可合法超过 50 MiB（4K 截图约 1–3 MB，但包含四个不同 10 MiB 内嵌图片的 Markdown 导出会超过上限，且通过保存对话框、笔记导入与导出修复仍受支持），文件夹模式导出的图片资源同样如此：超过 50 MiB 的内嵌图片（如 MCP `generate_image` 的 data URL）会被写为导出 .md 旁的资源文件，而不是被丢弃；`path` / `url` 分支不受影响；单条 50 MiB 仍容纳大尺寸照片，而批量总上限约束了单次 100 条的调用。

## Alternatives considered

- 带逐块确认背压的分块传输：在所有调用方都 fit 上限的前提下属于过度设计；聊天主链路本来就是小对象分页。
- 插件包改走“渲染进程传路径、主进程直接读文件”：能像 PDF 预览的 `?url` 模式一样避免拷贝，但拖拽来源的包文件并非在所有窗口都有可靠磁盘路径；留作后续优化。
- 把 MCP 上限降到约 50 MiB：相对已发布的 100 MiB 服务端行为属于 breaking change，不予采纳。

## Consequences

超限的剪贴板与附件上传快速失败并给出明确错误，不再出现瞬时数百 MiB 的内存峰值；用户文件（笔记导入、配置目录导出、文件夹模式导出的图片资源、导出悬空链接修复）保留其既有支持的输入。`buildFileParts` 在首次 `createInternalEntry` 之前预检全部 blob 尺寸，合法 path + 超限 blob 的混合发送不留下未引用残留。schema 校验仍在反序列化之后执行，无法阻止克隆本身——内存层面依靠渲染进程预检承重，schema 与服务则面向不可信调用方保证正确性。调高上限只需改一处常量；调低上限可能让现有合法调用方失败。

## Verification

- AC1 — 超过 100 MiB 的 MCP 插件包上传在 schema、服务端与渲染进程预检三层均被拒绝（verification: unit + renderer：`ipcLimits.test.ts` 覆盖 `plugin.install.preview_archive` refine，`archive.test.ts` 覆盖共用常量的服务端兜底，`AddMcpServerModal.test.tsx` 覆盖渲染进程预检——超限 `.dxt` 选择触发 `packageTooLarge` 提示，且 `arrayBuffer()` 读取与 preview IPC 调用均为零）
- AC2 — 批量条目的 `bytes` / `base64` 载荷受单条（50 MiB）与批量总量（100 MiB）约束，且解码尺寸计算一致（含 padding：50 MiB + 1 字节拒绝、恰好 100 MiB 的带 padding 混合放行；`write_if_unchanged` 仅对 entry 限流、path 修复放行）（verification: unit：`ipcLimits.test.ts`，含 3 x 40 MiB 超总量用例）
- AC3 — 超限剪贴板粘贴（图片、blob 与长文本 UTF-8，均以无完整编码的方式计数，超限路径不调用 `TextEncoder.encode`）不进入 IPC 并给出明确提示；合法 path + 超限 blob 的混合发送零创建（verification: renderer：`pasteHandling.test.ts`、`buildFileParts.test.ts`；`FileStorage.test.ts` 覆盖作用域限定的 `writeFile` 兜底：二进制与字符串仅在 `tempDir` 内的剪贴板临时写入限流，含 temp 外超限的二进制文件夹导出资源与 temp 外的超限 `temp_file_*` 笔记文件名放行、同种形状在 temp 内拒绝）
- AC4 — 大 Markdown 修复保留链接清除与版本 + contentHash 校验，且 temp 外超限的文件夹模式图片资源不受限（verification: renderer：`markdownImageExport.test.ts` 大文档修复；`ipcLimits.test.ts` path 句柄放行；`FileStorage.test.ts` temp 外超限二进制资源）
- Regression — `pnpm typecheck:web`、`pnpm typecheck:node`、`oxlint --deny-warnings`、`eslint`、`oxfmt --check` 与 `pnpm i18n:check` 通过；handler、FileManager、Translate、Files 套件证明限内载荷行为无变化
