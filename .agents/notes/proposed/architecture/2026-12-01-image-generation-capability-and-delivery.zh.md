# Agent Note: 生图能力中间表示、渐进式降级与原子交付

Status: proposed

[English](2026-12-01-image-generation-capability-and-delivery.md) | 中文

## Problem

此前 `@cherrystudio/provider-registry` 声明的生图参数虽然能在绘画界面与 AI 工具中渲染，但在主进程中却频繁静默丢参或打向错误端点（[#17394](https://github.com/CherryHQ/cherry-studio/issues/17394)）。根源在于四个结构性缺陷：

1. **边界放宽与命名空间漂移。** `providerOptions` 按适配器家族（`openai-compatible`）而非各 AI SDK 生图模型实际读取的命名空间（`providerOptions[name]`）投递；透传请求体也直接发送规范 camelCase 而非厂商线拼写（`wireName`）。多拼写探测链、宽泛的 `Record<string, unknown>` 参数和无外部契约预言机的快照测试掩盖了错误。
2. **基于 `modes` 的能力耦合。** `ImageGenerationSupport.modes` 把业务操作（`generate`、`remix`、`upscale`）、参考图输入（`edit`/`merge`）、参数约束和传输端点混在一起。模型切换会残留失效模式，厂商特例（Seedream / GIF）也倒灌进了渲染层与准备层。
3. **分散的自定义传输循环与无谓回环。** 各自定义供应商各自实现 HTTP 错误解析、轮询和超时取消；直连自定义适配器先将规范 `ParamValues` 拆成 AI SDK 选项，进入 `doGenerate` 后又重新解析回 `ParamValues`。
4. **渲染层持久化产物与重定向/输入缺口。** 结果图片下载和 `painting_file_ref` 写入发生在 IPC 返回后的渲染层；Electron `customFetch` 的手动重定向模式会丢失 `Location`；HDR JPEG 上传归一化（#20318）也未处于统一的准备/执行边界之前。

## Proposal

在本 Spec 之上拆分为三层堆叠实现 PR，分别隔离**输出暂存与原子交付（PR-1）**、**命名空间/线编码降级与统一任务运行时（PR-2）**、以及**Registry v5 能力 IR 与权威准备（PR-3）**：

1. **Saga 输出暂存与原子交付（PR-1）。** 通过 `FileManager` 以 `delete_when_unreferenced` 暂存输出文件；在 `downloadAsBase64` 中改走 `net.request` 重定向处理以修复 Electron 302 丢图；经由 `paintings.generate` 在 `PaintingService.completeGeneration` 同步事务内提交输出关联，提交前失败或中止则补偿清理未关联暂存文件，工具调用在交接时提升保留策略。
2. **品牌类型命名空间、渐进式线降级与统一任务运行时（PR-2）。** 引入 `ProviderOptionsKey` 品牌类型、`WireProfile` + `passthrough: 'wire'` 以及强类型 `ParamValues` 线编码输入。将全部自定义协议收口到 `ImageGenerationTransport` 与 `imageTransportRuntime`（轮询前先 `await onTaskSubmitted`，其中由 Job 调度的异步传输会将 `taskId` 持久化到 Job metadata，而进程内直连请求无 Job 记录；错误重试分类、有界轮询、最佳努力远端取消）。对 `kind: 'custom'` 且直连的目标直接执行 `executeImageTransport`，消除 SDK 拆装回环。在 direct/job 分流前恢复 `normalizeImageEditInputs`（保住 #20318 HDR JPEG 处理），补全 `qwencloud` 探针描述符注入，并在 ComfyUI 多部分上传前将 URL 参考图物化为字节。
3. **Registry v5 能力 IR 与权威准备（PR-3）。** 将 `@cherrystudio/provider-registry` 演进至 `REGISTRY_SCHEMA_VERSION = 5`（`minAppVersion: 2.2.6`），配套 `compat/v5-validator.mjs`、基础 `supports` + `inputs`（`known | unknown`）、基于 RFC 7396 `null` 墓碑的 `withImages`/`operations` 差分以及规范宽高比（`16:9`、`auto`）。UI、Tool 与 `prepareImageExecution` / `resolveImageExecutionTarget` 共用同一解析视图。修复同供应商切换模型时的过期 `operation` 归位（`usePaintingModelSwitch`）、`generateImageTool` 的 `withImages` 图数上限推导、Ollama 纯文生图模型 `images.max = known(0)`、OpenRouter 冲突 `size` 默认值抑制与 `transparent + jpeg` 组合拦截；消除渲染层与 `AiService` 的 Seedream/GIF 降级泄漏，并在直连执行路径补全 `imageConnectionKey` 乐观前置校验。

### 待决策产品事项（本栈保持原状并显式记录）

- `prepareImageProbe` 仍使用公网 `PROBE_IMAGE` 发起真实生图请求；将模型连通性探测与付费推理拆分留待后续产品决策。
- 腾讯云文档已标注下线的 TokenHub 模型条目（`hy-image-v3`、`seedream-image-v5.0-lite`）在服务目录中暂保留原状，目录上下线不混入本重构栈。

## Alternatives considered

- **继续在单个 284 文件巨石 PR（#20140）中原地修改。** 已拒绝：模式演进、运行时传输与交付事务混杂在一起，导致评审与 CI 回归难以隔离定位。
- **停留在 Registry v4 `modes` 并逐个修补供应商适配器。** 已拒绝：无法消除参考图存在性与业务模式的混淆，也无法阻止参数校验在 UI、Tool 和供应商间继续漂移。
- **在边界处保留多拼写兜底链或宽类型（`Record<string, unknown>`）。** 已拒绝：已在 `CLAUDE.md` 中明令禁止，此类做法会让丢参请求在绿色单测掩护下继续静默失败。

## Acceptance criteria

- AC1 — 主进程以 `delete_when_unreferenced` 暂存生图输出，在 `downloadAsBase64` 中通过 Electron `net.request` 跟随 HTTP 302 重定向，在 `PaintingService.completeGeneration` 通过 `paintings.generate` 原子提交绘画输出集合，并在提交前失败或中止时补偿清理未提交文件。 (verification: unit)
- AC2 — `ProviderOptionsKey` 通过品牌类型隔离 `ProviderId`，`WireProfile`（`buildImageRequest` 收紧为 `ParamValues` 类型）与 `passthrough: 'wire'` 按 SDK 模型读取的命名空间投递线字段，且 `@cherrystudio/ai-sdk-provider` 保持 CherryIn 规范宽高比契约。 (verification: unit)
- AC3 — `imageTransportRuntime` 在首次查询前等待 `onTaskSubmitted`（Job 调度传输将 `taskId` 持久化至 Job 元数据，直连自定义传输保持进程内运行），在有界轮询策略内区分可重试与终态错误，在失败/中止时执行最佳努力远端取消，全部 11 家自定义传输适配器迁移至规范参数并移除行为锁定 `.snap` 快照。 (verification: unit)
- AC4 — `normalizeImageEditInputs` 在 direct/job 分流之前执行，保证两条路径均对增益图 HDR JPEG 做 SDR 归一化与像素上限校验；QwenCloud `imageBinding` 在 Check 探针路径正常注入；ComfyUI 在 `/upload/image` 前完成 URL 参考图物化。 (verification: unit)
- AC5 — `kind: 'custom'` 的直连执行直接调用 `executeImageTransport`，不再经由 AI SDK 选项拆分再在 `ImageModelV3` 内重新解析。 (verification: unit)
- AC6 — `@cherrystudio/provider-registry` v5（`minAppVersion: 2.2.6`）通过 `compat/v5-validator.mjs` 校验，基于 RFC 7396 `null` 墓碑与开放世界 `known | unknown` 语义组合 `supports`/`inputs`/`withImages`/`operations`，且 Ollama 纯文生图模型声明 `images.max = known(0)`。 (verification: unit)
- AC7 — `prepareImageRequest` 与 `resolveImageExecutionTarget` 完成规范输入校验并绑定强类型执行目标；`generateImageTool` 从 `withImages` 推导 `image_ids` 上限；OpenRouter 生成阶段抑制冲突的像素 `size` 默认值，校验阶段拦截 `transparent` + `jpeg`。 (verification: unit)
- AC8 — `usePaintingModelSwitch` 在同供应商切换至不支持当前操作的模型时，先将操作归位为 `generate` 并清空参考图后再计算字段重置，确保发送按钮可恢复可用。 (verification: renderer)
- AC9 — 渲染层 `canonicalGenerate.ts` 与 `AiService.ts` 不再重复维护 Seedream/GIF 降级逻辑：GIF `size='auto'` 下沉至 OpenAI 终端边界，Seedream 跨字段约束收口至单一权威校验边界，且 `executeDirectImageRequest` 在调度前复核 `imageConnectionKey` 前置条件。 (verification: unit)
- AC10 — 生产者驱动的可达性测试覆盖已服务目录行，外部协议契约测试标注文档出处与检索日期，且对 `prepareImageRequest`、`imageCapabilities`、`buildImageRequest` 与 `imageTransportRuntime` 完成故意故障注入以确认测试先红后绿。 (verification: unit)
- AC11 — 参考文档（`image-generation-contract.md`、`image-generation-parameters.md`、`image-generation-audit.md`、`packages/provider-registry/docs/architecture.md`）版本表述统一为 registry v5（`2.2.6`），如实记录待决策产品事项与实际验证状态。 (verification: docs gate)
- AC12 — 翻译目录、文档索引、Agent Note 生命周期迁移、变更文件格式化/Lint 及受影响工程类型检查在完整栈上全部通过。 (verification: docs gate)

## Risks

- Registry v5 将 `REGISTRY_MIN_APP_VERSION` 提升至 `2.2.6`，远端发布流水线必须保持 v1–v4 流与旧客户端兼容。
- 收紧 `buildImageRequest` 与直连自定义执行去除了静默兜底路径，后续新增目录参数必须显式映射或透传，否则会暴露告警或校验失败。
- OpenRouter 与各厂商线上接口约束可能在既定检索日期之后演进，契约测试校验的是已记录的外部规格假设，实际线上连通性仍依赖独立验收预算。
