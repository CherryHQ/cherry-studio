# Agent Note: 面向商汤等厂商的 JSON 图像编辑方言

Status: implemented

[English](2026-12-15-sensenova-json-image-edit.md) | 中文

## 问题

自定义 OpenAI 兼容服务商商汤（`https://token.sensenova.cn/v1`）的 `/v1/images/generations` 纯文生图正常，但带参考图的 `/v1/images/edits` 编辑一律返回 `400 {error:{message:"invalid arguments", code:"3"}}`。

通用的 `@ai-sdk/openai-compatible` 图像模型在编辑时发送 OpenAI 标准 multipart/form-data（文件字段 `image`）。商汤要求 JSON `images: [{ image_url }]`（支持 b64 data URL 或公网 URL，最多 5 张，`n` 仅支持 1），另有 `watermark` / `prompt_extend` 等厂商字段。Multipart 形态在模型解析前即被服务端校验拒绝。序列化错误按设计保持 `responseBody: null`（避免泄露 base64 与密钥），因此只能看到 `invalid arguments`。

## 决策

在 `OPENAI_IMAGE_EDIT` 端点增加显式 `imageEditDialect`（`openai-multipart` 默认，`json-images` 可选）：

- `src/shared/data/types/provider.ts` 与 `packages/provider-registry/src/schemas/provider.ts` 的 `EndpointDialectSchema` 新增可选枚举；`resolveEndpointDialect` 默认 `openai-multipart`，`resolveImageEditDialect(provider)` 读取编辑端点。
- 新增 `JsonImageEditModel`（`src/main/ai/provider/custom/jsonImageEdit/jsonImageEditModel.ts`），向 `/images/edits` 发送 JSON `images: [{ image_url }]`（经 `fileToDataUrl`），`n`/`size`/`response_format` 沿用 OpenAI 补丁的 `b64_json` 默认；仅当 400/422 的厂商消息本身将未知/不支持参数的限定语与 `response_format` 相邻关联起来时（编辑时仅提及不够，消息中其他位置无关的“不支持”表述、如值无效的安全拒绝、限定语属于兄弟字段（如 `Unsupported field 'watermark' (received response_format=…)`）或回显的 `image_url` 亦不够）且该字段是我们注入的默认时才去掉它重试一次（用户/提供商显式设置的 `response_format` 永不被重试丢弃），普通拒绝不重试，避免同一笔付费编辑被盲目重复提交，支持 `url` 回退，输入图最多 5 张且编辑的 `n=1`，`mask` 在提交前拒绝（该方言无 mask 字段）。规范厂商键经目录 `wireName` 映射到线名（`addWatermark` → `watermark`、`promptExtend` → `prompt_extend`、驼峰转蛇形；显式线名键优先于其别名），错误消息经 `getSafeProviderErrorMessage` 提取（该提取亦会剥离厂商消息文本内回显的 data URL），厂商回显被拒绝的 `image_url` 时不会把参考图字节写入 `message`/堆栈日志。无参考图时仍走 `/images/generations` JSON，`n` 与默认模型一致转发。
- `AiService.generateImage` 仅当方言为 `json-images`、存在输入图且 SDK 路径为 `openai-compatible` 时选用 JSON 模型；并在调用 AI Core 前校验请求张数与蒙版：否则 SDK 会按 `maxImagesPerCall = 1` 把 `n` 拆成多次付费调用，每次都能通过模型自身的 `n=1` 守卫。不做 400 自动重试：同一笔付费编辑在两种载荷下结果不明确。
- Multipart 编辑遇到 400 时，仅在能生效设置的 `openai-compatible` 路径追加本地化提示，建议尝试 JSON 方言。`getSafeProviderErrorMessage` 保留附加在厂商提取消息后的提示，使其能通过序列化，同时 `responseBody` 的错误码仍驱动错误分类；`responseBody`/`requestBodyValues` 保持脱敏。
- 渲染进程 `ProviderImageEndpointFields` 增加方言下拉框，当提供商图像适配器不是 `openai-compatible`、或该预设根本不走该 SDK 路径（常驻任务传输，以及图像模型解析为自有扩展提供商的硅基流动/豆包）时禁用 JSON 选项并给出说明（`supportsJsonImageEditDialect`；不禁用整个下拉，已持久化的 `json-images` 仍可切回 multipart）；仅当所选 JSON 方言能实际生效（解析到的图像适配器为 `openai-compatible`，或提供商级别资格回退到该适配器）时隐藏蒙版编辑入口；在该方言无法激活的原生路径上（如内置 Gemini 的 `google` 适配器），已持久化的 `json-images` 值不起作用，蒙版仍可用。`read/mergeProviderImageEndpointDraft` 将其作为端点方言增量持久化（切回 multipart 即删除覆盖）。语言文件新增 `settings.provider.image_endpoints.image_edit_dialect.*`（全语言已翻译）及主进程的 `paintings.json_image_edit.*` 消息。

## 备选方案

- 400 时自动 multipart→JSON 重试：不采用，付费编辑在两种形态下结果不明确，且安全处理不同（#21316 维护者意见）。
- 仅做商汤专用预设/传输：不采用，多家厂商使用 JSON `images`/`image_url`，通用方言可覆盖自定义服务商，无需新增预设。
- 恢复原始 `responseBody`：不采用，会泄露 base64 与密钥；安全消息加提示已保留排查信息。

## 影响

默认行为不变（multipart）。JSON 编辑限制最多 5 张、`n=1`（在 `AiService` 于任何请求前校验），蒙版编辑在提交前拒绝，厂商扩展字段（`watermark`、`prompt_extend`、`size`、透传包）以 JSON 字段发送。任务传输保持自有信封，仅直接 `openai-compatible` SDK 路径分支。

## 验证

- Regression — `jsonImageEditModel.test.ts`：JSON `/images/edits` 形态、文生图路径、厂商扩展字段、仅当拒绝将未知/不支持参数的限定语与 `response_format` 关联起来时编辑才重试（普通 400/422 编辑、仅提及、无关的不支持/未知表述与回显图片的消息只提交一次）并保留原始错误、`>5`/`n!=1` 拒绝、`b64_json`→`url` 回退——18 项通过。
- Regression — `sensenova.boundary.test.ts`：同端点下 multipart 与 JSON 分流、方言默认与选择、输入限制、脱敏（消息保留 `invalid arguments`，序列化后 `responseBody/requestBodyValues` 为 null，不含 base64/密钥）、文生图路径不变——5 项通过。
- Regression — 存量 `providerImageEndpoints.test.ts`（含 2 个方言新用例）、`openaiCompatibleImagePatch.test.ts`、`doubao.boundary.test.ts`、完整 `AiService.test.ts`（201）、`ProviderService.readMerge`、`customProviderCreation`、`ProviderEditorDrawer`、`registry-utils`（共 105）、`provider-registry`（696）——全部通过。
- Regression — `tsc --noEmit` 通过；触及文件 `oxlint --deny-warnings` 通过；`pnpm docs:check` 通过。
- Regression — 评审修复（#27917）：`n != 1`/蒙版 JSON 编辑在 `AiService` 层零请求拒绝；规范厂商线名经 `AiService.generateImage` 端到端（捕获 HTTP，含 JSON 与默认 multipart 两条路径）验证；附加提示保留且错误码分类不变；错误消息对回显安全；语言文件全量翻译；非 `openai-compatible` 适配器下拉框禁用（含常驻任务传输预设与硅基流动/豆包图像扩展预设）。
- Regression — 商汤真实编辑未验证（CI 无厂商密钥）；Mock 线形与文档 JSON 请求一致。
