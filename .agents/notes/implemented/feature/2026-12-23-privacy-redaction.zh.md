# Agent Note: 本地隐私脱敏链路与设置控制台

Status: implemented

[English](2026-12-23-privacy-redaction.md) | 中文

## 问题

用户通过 Cherry Studio 对话、内置 Agent 和 Unified Gateway 客户端向云端大模型发送源码、日志、凭证和个人信息。敏感值可能在用户察觉前离开本机，而现有的 `@shared/utils/redaction` 仅用于日志、追踪和诊断信息脱敏。我们需要一条本地出站掩码与本地响应还原链路，在保护敏感值的同时不危及对话、Agent 和工具调用的主链路可用性。

## 决策

Cherry Studio 已交付一条以高可用为首要原则的本地可选隐私脱敏子系统：

1. **高可用不变量（P0）。**
   - 功能默认关闭。关闭时，`privacyRedactionFeature.applies()` 跳过中间件与审计写入。
   - 非侵入式中间件：不修改已持久化的聊天记录和数据库消息格式。
   - 默认采用 `fail-open`。检测失败或未完成时，审计标记为 `degraded`，已匹配的部分仍可脱敏，未检查的文本可能发往服务商。选择 `fail-closed` 后，请求在发送前阻断，也不会重试或切换备用模型。
   - 响应流无需等待 SQLite 写入。清空记录时，已排队的写入也会作废。
   - 流式文本暂存可能的占位符前缀。结束、报错或中止时，仍在读取的客户端会收到剩余文本。已知不带签名的适配器会即时还原推理内容。其他适配器的签名可能延迟到达，因此从首个已知占位符起最多缓存 8,192 个 UTF-16 码元，超限后原样传递该块的剩余内容。
   - 协议安全占位符（`[CS_<TYPE>_<N>]`）：JSON 安全令牌仅替换可读文本与工具字符串值，完整保留厂商加密或签名块（`providerOptions`、`thoughtSignature`、`redacted_thinking`、`reasoning_details`）。
   - 会话注册表按检测层和类别保存哈希与占位符编号，每个会话最多 5,000 条映射，最多保留 200 个会话，空闲期限为一小时。每次服务商调用独立管理还原所需的原文。
   - 一键暂停：页头常驻总开关可立即停止拦截，不清空规则与白名单。
   - Preference 只保存开关、策略与豁免 ID。自定义规则和白名单由独立的 SQLite 表保存，配置页通过 DataApi 读取。主进程校验写入后使内存快照失效，只通知窗口重新读取，避免随偏好变更广播原文。旧配置按原顺序迁移，写入失败时整个迁移回滚。

2. **三层检测引擎。**
   - L1 `secret`（`src/main/ai/redaction/detectors/secretDetector.ts`）：厂商和软件包仓库密钥、PEM 私钥、JWT、Bearer、Basic 和 Cookie 凭据、含凭证的连接串，以及中英文配置字段中的敏感值。
   - L2 `rule`（`src/main/ai/redaction/detectors/ruleDetector.ts`）：检测联系方式、身份证件、银行卡、企业标识和网络地址，并执行自定义字面量和正则规则。账号、设备标识等容易与普通编号混淆的值需要匹配的字段名和格式。已校验的 IBAN 和带标签的标识符跳过代码行号、版本号与哈希过滤，仍遵守白名单。
   - L3 `local_model`：可选本地 ONNX INT8 序列标注模型 `astrlink-guard-int8`（`QuantumNous/astrlink-guard@7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4`，Apache-2.0，7 个 SHA-256 固定文件，约 39 MB），注册于 `MODEL_TASK.REDACTION`，复用 `onnxruntime-node` 在独立 `inference-redaction` utility 进程（`RedactionInferenceService`）中运行，具备 150 ms 调用方超时、连续三次推理失败后熔断 30 秒、成功移除模型后重置独立的宿主进程熔断状态、SentencePiece/WordPiece BIO 解码（`bioDecoder.ts`）与防误伤后处理（`filters/localModelPostFilter.ts`）。

3. **统一拦截层。**
   - `privacyRedactionFeature` 注册于 `buildAgentParams` 的 `INTERNAL_FEATURES`，统一覆盖 Cherry 对话、内置 Agent 与 Unified Gateway 调用。
   - 出站 `transformParams` 对可读文本、工具参数和工具结果进行脱敏。上下文压缩和工具参数修复按目标模型的豁免设置执行。需要脱敏的 Anthropic 请求在本地估算令牌数。
   - 入站 `wrapGenerate` 和 `wrapStream` 在执行工具前还原文本、缓冲区限制内的未签名推理内容和工具参数，同时记录 `restoredCount` 与 `unrestoredCount`。
   - 本地模型豁免开关控制本地提供方和回环地址。用户也可以明确豁免某个提供方或该提供方下的单个模型。

4. **单页 UX。**
   - 管理与可观测收敛在 **设置 › 工具 › 脱敏**（`/settings/redaction`，`src/renderer/pages/settings/ToolSettings/RedactionSettings/`）。主页面默认直接展示概览视图（KPI 概览、趋势条、多股 SVG 流向图、无边框来源摘要与平铺的按请求 / 按值 / 实时视图，含显式查看原文与一键加白），并通过右上角 **规则与配置 ›** 进入页内二级配置页（返回按钮、总开关、分层开关、`astrlink-guard-int8` 下载/进度/取消/移除控件、自定义规则、白名单、豁免名单、失败模式、保留期与清空日志）。

5. **加密审计存储（方案 B）。**
   - SQLite 表 `redaction_request_audit` 与 `redaction_value_hit`（迁移 `0072_redaction_audit.sql`）保存 `maskedPreview`、SHA-256 `valueHash` 与经 `safeStorage` 加密的原文（`src/main/data/services/redactionValueCrypto.ts`），支持 7 天或 30 天自动清理与手动清空。
   - 当 `safeStorage` 不可用或 Linux 使用 `basic_text` 时，平滑降级为 `masked_only`（`encryptedOriginal = null`），绝不落盘明文。

## 考虑过的替代方案

- **纯正则检测：** 无法覆盖中英文混合文本和日志中依赖上下文的非结构化姓名、地址与非标准凭证。
- **使用本地对话 LLM 做脱敏：** 在同步请求链路上延迟过高，与用户对话模型争抢内存，且有改写原文本的幻觉风险。
- **独立 Launchpad 多页控制台：** 会把开关与审计记录割裂在不同导航区域；收敛到 **设置 › 工具 › 脱敏** 单页能让排障、暂停与加白在同一处完成。
- **仅存打码预览：** 会让用户无法确认疑似误报、无法精确搜索原词，也无法添加可读白名单。
- **默认 Fail-Closed：** 任意瞬时异常或超时都会阻断正常对话与 Agent 工作流。

## 后果

- 关闭脱敏时，请求跳过脱敏中间件。已保存的会话历史保留原有格式。
- L3 需一次性下载约 39 MB 模型，在独立进程中使用 CPU 推理。推理超过 150 毫秒或输入超限时，`fail-open` 模式继续应用 L1 与 L2。
- 卸载 `astrlink-guard-int8` 时，`taskHooks.ts` 会自动关闭 `layers.localModel`，避免配置与本地资产状态不一致。

## 验证

- AC1 — `pnpm test:main src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`：已验证全局关闭时 `privacyRedactionFeature.applies()` 返回 `false`，不挂载中间件且不写入审计记录。
- AC2 — `pnpm test:main src/main/ai/redaction/__tests__/secretDetector.test.ts`：已验证 L1 可准确识别厂商 API Key、PEM 私钥、JWT/Bearer 令牌、含凭证连接串与仅替换值的密钥赋值。 另覆盖 Basic、Cookie、软件包仓库令牌和中文凭据字段。
- AC3 — `pnpm test:main src/main/ai/redaction/__tests__/ruleDetector.test.ts`：已验证 L2 邮箱、手机号、ISO 7064 Mod 11-2 身份证、Luhn 银行卡、排除版本号的 IPv4 与自定义字面量/正则校验规则。 `engine.test.ts` 与 `redaction.aimock.integration.test.ts` 覆盖分段号码、校验码、带标签的标识符、IPv6 和 MAC，并验证外发前遮盖及本地还原。
- AC4 — `pnpm test:main src/main/ai/redaction/__tests__/engine.test.ts src/main/ai/redaction/__tests__/localModelPostFilter.test.ts`：已验证白名单、代码行号区间、非机密十六进制哈希、已有 `[CS_*]` 令牌、代码标识符、文件路径与无凭证公开 URL 均被正确抑制且不重复脱敏。
- AC5 — `pnpm test:main src/main/ai/redaction/__tests__/sessionMapper.test.ts`：已验证单会话确定性占位符复用及有界 LRU 多会话隔离。
- AC6 — `pnpm test:main src/main/ai/redaction/__tests__/streamRestorer.test.ts src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`：已验证跨分片流式还原、报错或中止时向仍在读取的客户端发送剩余文本、聊天停止前交付 DeepSeek 推理内容以及已恢复/未恢复计数。
- AC7 — `pnpm test:main src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`：已验证工具调用 JSON 参数还原保持合法语法，且厂商加密/签名块保持原样。
- AC8 — `pnpm test:main src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`：已验证检测器异常与 L3 超时在 `fail-open` 模式下安全降级（放行原文本/L1+L2 结果并记录 `status = 'degraded'`），在 `fail-closed` 模式下抛出 `RedactionBlockedError`。
- AC9 — `pnpm test:main src/main/data/services/__tests__/RedactionAuditService.test.ts src/main/data/services/__tests__/redactionValueCrypto.test.ts src/main/data/services/__tests__/redactionPreview.test.ts` 与 `pnpm db:migrations:check`：已验证 SQLite 迁移 `0072_redaction_audit.sql`、`safeStorage` 加密及 `masked_only` 降级、默认打码响应以及 7/30 天清理与手动清空。
- AC10 — `pnpm test:main src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts src/main/ipc/handlers/__tests__/redaction.test.ts src/main/data/services/__tests__/ProviderService.delete.test.ts` 本地及回环地址豁免受本地模型开关控制。显式豁免按服务商或包含服务商前缀的完整模型 ID 生效。删除自定义服务商时，同一事务会撤销该服务商及其模型的豁免。
- AC11 — `pnpm test:renderer src/renderer/pages/settings/ToolSettings/RedactionSettings/__tests__/RedactionSettings.test.tsx` 从概览进入“规则与配置”。测试覆盖导航、连续修改、保存失败、检测层开关、下载与移除状态、规则校验、白名单、豁免和清空记录前的确认。 通过 RedactionEntryService 和 IPC 测试验证存量记录迁移、快照更新和偏好隔离。
- AC12 — `pnpm test:main src/main/ai/localModel/installation/__tests__/modelBundles.test.ts src/main/ai/localModel/capabilities/__tests__/taskHooks.test.ts src/main/ai/localModel/capabilities/redaction/__tests__/bioDecoder.test.ts src/main/ai/localModel/capabilities/redaction/__tests__/RedactionInferenceService.test.ts src/main/ai/localModel/runtime/utilityEntries/__tests__/inferenceRedactionHandlers.test.ts` 测试覆盖七个固定版本的模型文件、安装与卸载钩子、分词位置、窗口重叠、无效推理结果、150 毫秒超时，以及连续三次失败后熔断 30 秒。
