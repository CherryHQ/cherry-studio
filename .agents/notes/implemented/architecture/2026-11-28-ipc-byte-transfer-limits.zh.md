# Agent Note: 用共享大小上限约束 IPC 字节传输

Status: implemented

[English](2026-11-28-ipc-byte-transfer-limits.md) | 中文

## Problem

多处渲染进程到主进程的字节传输经结构化克隆过 IPC，且没有任何大小上限：主/渲染进程需同时持有完整副本，峰值内存成倍放大。包括 MCP `.dxt`/`.mcpb` 插件包上传（`mcp.package.upload_dxt` / `upload_mcpb`）、`file.batch_create_internal_entries` 的 `bytes` 分支、经 legacy `File_Write` 通道的无路径剪贴板图片，以及 `file.write_if_unchanged` 的数据载荷。此前只有 MCP 服务在主进程侧有上限（100 MiB，且在克隆完成后才校验）；路由 schema 与渲染进程调用方均无限制。

## Decision

以 `src/shared/ipc/limits.ts` 中的共享契约为准，执行三层防护：`MCP_PACKAGE_UPLOAD_MAX_BYTES`（100 MiB，保持既有行为）、`FILE_IPC_MAX_BYTES_PER_ENTRY`（50 MiB）、`FILE_IPC_MAX_BATCH_BYTES_TOTAL`（100 MiB）。

- 渲染进程在 `arrayBuffer()` 之前预检 `file.size` / `blob.size`（插件包弹窗、会话粘贴、翻译页粘贴、发送时组装、笔记编辑器），超限载荷根本不进入 IPC；面向用户的提示中携带 MiB 上限。
- 主进程侧 zod 路由 schema 拒收超限缓冲（`package exceeds max size`、`bytes exceed max size`、`batch bytes exceed max size`，外加 base64 长度上限）。legacy `File_CreateInternalEntry` 通道解析的是同一 schema，一并覆盖。
- 无 schema 通道的主进程侧兜底：`FileStorage.writeFile` 拒收超限载荷；`validatePackageUploadPayload` 保留 100 MiB 检查。

上述上限不影响任何合法流量：4K 截图约 1–3 MB，压缩后的笔记图片更小，`path` / `url` 分支不受影响；单条 50 MiB 仍容纳大尺寸照片，而批量总上限约束了单次 100 条的调用。

## Alternatives considered

- 带逐块确认背压的分块传输：在所有调用方都 fit 上限的前提下属于过度设计；聊天主链路本来就是小对象分页。
- 插件包改走“渲染进程传路径、主进程直接读文件”：能像 PDF 预览的 `?url` 模式一样避免拷贝，但拖拽来源的包文件并非在所有窗口都有可靠磁盘路径；留作后续优化。
- 把 MCP 上限降到约 50 MiB：相对已发布的 100 MiB 服务端行为属于 breaking change，不予采纳。

## Consequences

超限上传与粘贴快速失败并给出明确错误，不再出现瞬时数百 MiB 的内存峰值。schema 校验仍在反序列化之后执行，无法阻止克隆本身——内存层面依靠渲染进程预检承重，schema 与服务则面向不可信调用方保证正确性。调高上限只需改一处常量；调低上限可能让现有合法调用方失败。

## Verification

- AC1 — 超过 100 MiB 的 MCP 插件包上传在 schema、服务端与渲染进程预检三层均被拒绝（verification: unit + renderer：`ipcLimits.test.ts`、`McpPackageService.test.ts`）
- AC2 — 批量条目的 `bytes` / `base64` 载荷受单条（50 MiB）与批量总量（100 MiB）约束（verification: unit：`ipcLimits.test.ts`，含 3 x 40 MiB 超总量用例）
- AC3 — 超限剪贴板粘贴不进入 IPC 并给出明确提示（verification: renderer：`pasteHandling.test.ts`、`buildFileParts.test.ts`；`FileStorage.test.ts` 覆盖主进程侧 `writeFile` 兜底）
- Regression — `pnpm typecheck:web`、`pnpm typecheck:node`、`oxlint --deny-warnings`、`eslint`、`oxfmt --check` 与 `pnpm i18n:check` 通过；handler、FileManager、Translate、Files 套件证明限内载荷行为无变化
