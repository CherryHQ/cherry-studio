# Agent Note: 完整图片请求地址按原样 POST

Status: implemented

[English](2026-11-28-full-image-request-url.md) | 中文

## Problem

自定义图片端点 Base URL 被当作基础 host 处理：`formatApiHost` 会追加 `/v1`（带点版本号如 `/v2.1/` 无法识别），而 `OpenAICompatibleImageModel` 会追加 `/images/generations`。讯飞星火 TTI 这类完整厂商路径 `https://maas-api.cn-huabei-1.xf-yun.com/v2.1/tti` 会被拼成 `.../v2.1/tti/v1/images/generations`（404）。粘贴完整的 OpenAI 路径 `.../v1/images/generations` 同样会被重复追加后缀。

## Decision

`src/shared/utils/api/format.ts` 中的 `isFullImageRequestUrl()` 基于解析后的 pathname 识别完整的图片请求地址：以 `/images/generations|edits` 结尾（检测时忽略可选 query），或为带点版本号且其后仅有一段路径的厂商地址（`/v2.1/tti`）。`.../v2.1/openai/v1`（点版本后还有两段）、`.../v2.1/openai`/`.../v2.1/custom`（通用网关尾段：`openai`/`custom`/`gateway`/`relay`/`proxy`/`api`）或以普通版本号结尾（`.../v2.1/v1`）仍视为普通 host。检测前会先去掉末尾 `#`。`normalizeFullImageRequestUrl()` 会原样保留 query（`.../generations?tenant=x`、`.../v2.1/tti?prefix=tenant/`）。`src/main/ai/provider/config.ts` 中的 `formatBaseURL()` 仅对明确配置的图片端点返回归一化结果，不再追加 `/v1`，因此图片栏留空而回退到 `.../v2.1/openai/v1` 这类对话 host 时仍保持 SDK 拼接；`buildOpenAICompatibleConfig()` 在任一图片端点为完整地址时即安装 fetch 包装（不论入口的第一个端点是完整地址还是普通基础 host），按实际操作（`/images/edits` 与 `/images/generations`）把每个操作路由到其各自配置的目的地（完整地址原样发出，或在已配置的基础 host 上插入操作后缀、置于 query 之前），并通过 `HTTP_TRACE_FINAL_URL_SLOT` 记录实际发出的 URL，使开发者模式的 `http.url` 展示真实路径。空白的另一操作端点回退到入口目的地（单一厂商地址同时服务两种操作），但入口端点为空时仍保留已解析到 SDK base 的默认对话地址回退，并在其上拼接操作后缀。只有模型声明的操作端点才使用其各自配置的地址桶；模型未声明的操作保留标准解析（在已解析的入口端点上：完整地址按原样发出，否则在已解析的基础地址上拼接 SDK 操作后缀并置于 query 之前），即使服务商配置了另一操作桶也是如此。解析后的各操作实际服务地址通过 `imageOperationBaseURLs` 暴露，使 `AiService.generateImage` 按实际服务的那个操作对结果下载做鉴权。`customProviderCreation.ts` 中的自定义服务商预览同样原样展示最终地址。`https://relay.example.com/custom#` 这类普通 host，以及 `.../multimodal-generation/generation#` 这类不符合规范的厂商路径，仍保持 `base + /images/...` 的原有行为，相关说明已在全部 renderer 语言包中更新。

## Alternatives considered

- 为 Spark TTI 实现原生 `header/parameter/payload` 映射的专属传输：能适配 TTI 原生接口，但涉及 preset/registry 等更大改动；本 issue 要求的是完整路径直发，故暂缓。
- 将所有以 `#` 结尾的图片 host 都视为完整地址：会破坏 NewAPI 测试覆盖的 `.../custom#` 基础行为。
- 全局扩展 `hasApiVersion` 以识别带点版本号：只能解决 `/v1` 误追加，无法解决 SDK `/images/...` 追加。

## Consequences

完整图片地址（生成与编辑，保留 query）将按输入原样 POST；普通 host 与 `.../v2.1/openai/v1` 这类网关地址行为不变。生成与编辑地址不同时按实际操作路由，`/images/edits` 会发往编辑完整地址。开发者模式追踪展示解析后的实际发出地址。TTI 仍收到 OpenAI 兼容请求体，若厂商要求原生 TTI 结构，会以正确的 URL 返回其自身的 schema 错误。NewAPI/AiHubMix 等网关传输不受影响。

## Verification

- Regression — `src/shared/utils/api/__tests__/api.test.ts`：`.../v2.1/tti`、`.../v2.1/tti#` 与 `.../v1/images/generations`（含 `?tenant=x` 变体）判定为完整地址；`.../custom#`、`.../gateway/v1`、`.../v2.1/openai/v1`、`.../v2.1/openai#` 与 `.../multimodal-generation/generation#` 不是；query 值保留末尾斜杠。
- Regression — `src/main/ai/provider/__tests__/config.test.ts`：完整图片地址解析为 `openai-compatible` 且 `baseURL` 精确一致（含 query），并安装改写 fetch；图片留空回退到网关对话地址与明确配置的 `.../v2.1/openai#` 仍使用 `customFetch`；不同生成/编辑完整地址按实际操作路由（multipart 编码优先于带 query 的地址，其余以 pathname 判断，`?route=/images/edits` 不得误路由 JSON 生成）；基础 host 与完整地址混搭时，双向入口都能把两种操作发往各自目的地（生成基础 host + 编辑完整地址且生成优先时，multipart 编辑发往编辑完整地址、JSON 发往生成基础 host；编辑基础 host + 生成完整地址且编辑优先时，JSON 发往生成完整地址、multipart 发往编辑基础 host）；SDK `imageModel` 线级调用将 `.../v2.1/custom#` 发往 `.../v2.1/custom/images/generations`，而 `.../v2.1/tti` 按原样直发；入口端点为空、另一操作配置为完整地址时（两个方向），自身操作仍保留默认对话地址回退，并暴露两条已解析的服务地址；模型未声明的操作则保留已解析的入口端点（两个方向：基础 host 在 query 前拼接、完整已解析地址按原样发出），不借用另一操作的配置地址桶。
- Regression — `src/renderer/pages/settings/ProviderSettings/ProviderList/__tests__/customProviderCreation.test.ts`：完整图片地址（含 query）预览原样展示；网关风格路径保持原有预览。
- Regression — `src/main/ai/observability/__tests__/httpTraceFetch.test.ts`：`HTTP_TRACE_FINAL_URL_SLOT` 将脱敏后的 `http.url` 改写为解析后的实际发出地址。
- Regression — `src/main/ai/__tests__/AiService.test.ts`：经真实 `AiService.generateImage` 服务商解析，同时声明生成与编辑的模型（生成基础 host + 编辑完整地址）将 multipart 编辑发往编辑地址，并以编辑服务源为范围携带服务商凭据下载其 URL 结果。
