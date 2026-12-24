# Agent Note: 本地隐私脱敏链路与设置控制台

Status: implemented

[English](2026-12-23-privacy-redaction.md) | 中文

## 问题

用户通过 Cherry Studio 对话、内置 Agent 和 Unified Gateway 客户端向云端大模型发送源码、日志、凭证和个人信息。敏感值可能在用户察觉前离开本机，而现有的 `@shared/utils/redaction` 仅用于日志、追踪和诊断信息脱敏。我们需要一条本地出站掩码与本地响应还原链路，在保护敏感值的同时不危及对话、Agent 和工具调用的主链路可用性。

## 决策

Cherry Studio 已交付一条以高可用为首要原则的本地可选隐私脱敏子系统：

1. **高可用不变量（P0）。**
   - 默认关闭且零开销旁路：全局关闭时 `privacyRedactionFeature.applies()` 在触碰提示词、流或存储前直接返回 `false`。
   - 非侵入式中间件：不修改已持久化的聊天记录和数据库消息格式。
   - 超时与默认 Fail-Open 降级：检测器异常、超时或熔断时放行原内容（仅 L3 失败时保留 L1+L2 结果）并记录 `status = 'degraded'`；用户可显式选择 `fail-closed`。
   - 异步非阻塞审计写入：SQLite 落盘（`RedactionAuditService`）与 `redaction.live_event` 推送永不向 AI 主链路抛错或造成阻塞。
   - 前缀缓冲流式还原：普通文本原速直出；仅在可能匹配 `[CS_` 占位符前缀时短暂缓冲，并在结束、报错或中止时强制冲刷缓冲区，确保零丢字。
   - 协议安全占位符（`[CS_<TYPE>_<N>]`）：JSON 安全令牌仅替换可读文本与工具字符串值，完整保留厂商加密或签名块（`providerOptions`、`thoughtSignature`、`redacted_thinking`、`reasoning_details`）。
   - 会话级映射隔离：`SessionMapperRegistry` 将占位符复用限定在单会话（`topicId`、`conversation.id` 或 `requestId`）及有界 LRU/TTL 注册表（200 个会话、1 小时 TTL）内。
   - 一键暂停：页头常驻总开关可立即停止拦截，不清空规则与白名单。

2. **三层检测引擎。**
   - L1 `secret`（`src/main/ai/redaction/detectors/secretDetector.ts`）：厂商 API Key、PEM 私钥块、JWT/Bearer 令牌、含凭证的连接串，以及仅替换值的环境变量/配置密钥赋值。
   - L2 `rule`（`src/main/ai/redaction/detectors/ruleDetector.ts`）：带校验的内置 PII 规则（邮箱、手机号、符合 ISO 7064 Mod 11-2 校验的 18 位中国身份证、Luhn 校验银行卡、排除版本号的 IPv4），以及受保护的自定义字面量与正则规则，统一经 `filters/falsePositiveFilter.ts` 过滤。
   - L3 `local_model`：可选本地 ONNX INT8 序列标注模型 `astrlink-guard-int8`（`QuantumNous/astrlink-guard@7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4`，Apache-2.0，7 个 SHA-256 固定文件，约 39 MB），注册于 `MODEL_TASK.REDACTION`，复用 `onnxruntime-node` 在独立 `inference-redaction` utility 进程（`RedactionInferenceService`）中运行，具备 150 ms 调用方超时、3 次失败 / 30 秒冷却熔断、SentencePiece/WordPiece BIO 解码（`bioDecoder.ts`）与防误伤后处理（`filters/localModelPostFilter.ts`）。

3. **统一拦截层。**
   - `privacyRedactionFeature` 注册于 `buildAgentParams` 的 `INTERNAL_FEATURES`，统一覆盖 Cherry 对话、内置 Agent 与 Unified Gateway 调用。
   - 出站 `transformParams` 脱敏可读文本与工具结果字符串；启用 L3 时每次请求仅执行一次批量 NER 推理。
   - 入站 `wrapGenerate` 与 `wrapStream` 在本地或 MCP 工具执行前还原文本、思考内容与工具调用参数，并统计 `restoredCount` 与 `unrestoredCount`。
   - 默认豁免本地提供方与模型（`ollama`、`lmstudio`、本地 LLM 提供方及回环地址），并支持用户自定义提供方/模型豁免。

4. **单页 UX。**
   - 管理与可观测收敛在 **设置 › 工具 › 脱敏**（`/settings/redaction`，`src/renderer/pages/settings/ToolSettings/RedactionSettings/`）。主页面默认直接展示概览视图（KPI 概览、趋势条、多股 SVG 流向图、无边框来源摘要与平铺的按请求 / 按值 / 实时视图，含显式查看原文与一键加白），并通过右上角 **规则与配置 ›** 进入页内二级配置页（返回按钮、总开关、分层开关、`astrlink-guard-int8` 下载/进度/取消/移除控件、自定义规则、白名单、豁免名单、失败模式、保留期与清空日志）。

5. **加密审计存储（方案 B）。**
   - SQLite 表 `redaction_request_audit` 与 `redaction_value_hit`（迁移 `0066_worried_kronos.sql`）保存 `maskedPreview`、SHA-256 `valueHash` 与经 `safeStorage` 加密的原文（`src/main/utils/redactionValueCrypto.ts`），支持 7 天或 30 天自动清理与手动清空。
   - 当 `safeStorage` 不可用或 Linux 使用 `basic_text` 时，平滑降级为 `masked_only`（`encryptedOriginal = null`），绝不落盘明文。

## 考虑过的替代方案

- **纯正则检测：** 无法覆盖中英文混合文本和日志中依赖上下文的非结构化姓名、地址与非标准凭证。
- **使用本地对话 LLM 做脱敏：** 在同步请求链路上延迟过高，与用户对话模型争抢内存，且有改写原文本的幻觉风险。
- **独立 Launchpad 多页控制台：** 会把开关与审计记录割裂在不同导航区域；收敛到 **设置 › 工具 › 脱敏** 单页能让排障、暂停与加白在同一处完成。
- **仅存打码预览：** 会让用户无法确认疑似误报、无法精确搜索原词，也无法添加可读白名单。
- **默认 Fail-Closed：** 任意瞬时异常或超时都会阻断正常对话与 Agent 工作流。

## 后果

- 默认关闭状态下零运行时开销，不改动既有聊天记录与提供方行为。
- 开启 L3 的用户仅需一次性下载约 39 MB 模型（复用 `onnxruntime-node`），推理在独立进程中执行；冷启动或瞬时卡顿会在 150 ms 后于 `fail-open` 模式下静默降级至 L1+L2。
- 卸载 `astrlink-guard-int8` 时，`taskHooks.ts` 会自动关闭 `layers.localModel`，避免配置与本地资产状态不一致。
- 全部 12 项验收标准已在 14 个 PR 的 Stack（三波交付）中完成覆盖。

## 验证

- AC1 — `pnpm test:main src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`：已验证全局关闭时 `privacyRedactionFeature.applies()` 返回 `false`，不挂载中间件且不写入审计记录。
- AC2 — `pnpm test:main src/main/ai/redaction/__tests__/secretDetector.test.ts`：已验证 L1 可准确识别厂商 API Key、PEM 私钥、JWT/Bearer 令牌、含凭证连接串与仅替换值的密钥赋值。
- AC3 — `pnpm test:main src/main/ai/redaction/__tests__/ruleDetector.test.ts`：已验证 L2 邮箱、手机号、ISO 7064 Mod 11-2 身份证、Luhn 银行卡、排除版本号的 IPv4 与自定义字面量/正则校验规则。
- AC4 — `pnpm test:main src/main/ai/redaction/__tests__/engine.test.ts src/main/ai/redaction/__tests__/localModelPostFilter.test.ts`：已验证白名单、代码行号区间、非机密十六进制哈希、已有 `[CS_*]` 令牌、代码标识符、文件路径与无凭证公开 URL 均被正确抑制且不重复脱敏。
- AC5 — `pnpm test:main src/main/ai/redaction/__tests__/sessionMapper.test.ts`：已验证单会话确定性占位符复用及有界 LRU 多会话隔离。
- AC6 — `pnpm test:main src/main/ai/redaction/__tests__/streamRestorer.test.ts src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`：已验证跨分片流式还原、结束时强制冲刷缓冲以及已恢复/未恢复计数。
- AC7 — `pnpm test:main src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`：已验证工具调用 JSON 参数还原保持合法语法，且厂商加密/签名块保持原样。
- AC8 — `pnpm test:main src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`：已验证检测器异常与 L3 超时在 `fail-open` 模式下安全降级（放行原文本/L1+L2 结果并记录 `status = 'degraded'`），在 `fail-closed` 模式下抛出 `RedactionBlockedError`。
- AC9 — `pnpm test:main src/main/data/services/__tests__/RedactionAuditService.test.ts src/main/ai/redaction/__tests__/valueCrypto.test.ts` 与 `pnpm db:migrations:check`：已验证 SQLite 迁移 `0066_worried_kronos.sql`、`safeStorage` 加密及 `masked_only` 降级、默认打码响应以及 7/30 天清理与手动清空。
- AC10 — `pnpm test:main src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`：已验证本地提供方、回环地址与显式提供方/模型豁免均跳过拦截。
- AC11 — `pnpm test:renderer src/renderer/pages/settings/ToolSettings/RedactionSettings/__tests__/RedactionSettings.test.tsx` 与 Electron CDP `/settings/redaction` 实机验证：已验证总开关、双 Tab、分层开关、`astrlink-guard-int8` 下载/取消/移除控件、自定义规则校验、白名单、豁免、失败模式、保留期与清空日志。
- AC12 — `pnpm --filter @cherrystudio/provider-registry test && pnpm build:utility-process && pnpm test:main src/main/ai/localModel/installation/__tests__/modelBundles.test.ts src/main/ai/localModel/capabilities/__tests__/taskHooks.test.ts src/main/ai/localModel/capabilities/redaction/__tests__/bioDecoder.test.ts src/main/ai/localModel/capabilities/redaction/__tests__/RedactionInferenceService.test.ts src/main/ai/localModel/runtime/utilityEntries/__tests__/inferenceRedactionHandlers.test.ts`：已验证第二波概览/流向/审计 UI 测试（7/7）、`astrlink-guard-int8` 目录固定、独立 utility 进程构建（`inference-redaction.js`）、BIO 解码、150 ms 超时与 3 次失败 / 30 秒熔断器。
