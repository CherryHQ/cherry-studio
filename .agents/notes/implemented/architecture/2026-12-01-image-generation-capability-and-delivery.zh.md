# Agent Note: 生图能力中间表示、渐进式降级与原子交付

Status: implemented

[English](2026-12-01-image-generation-capability-and-delivery.md) | 中文

## 问题

此前 `@cherrystudio/provider-registry` 声明的生图参数虽然能在绘画界面与 AI 工具中渲染，但在主进程中却频繁静默丢参或打向错误端点（[#17394](https://github.com/CherryHQ/cherry-studio/issues/17394)）。根源在于四个结构性缺陷：

1. **边界放宽与命名空间漂移。** `providerOptions` 按适配器家族（`openai-compatible`）而非各 AI SDK 生图模型实际读取的命名空间（`providerOptions[name]`）投递；透传请求体也直接发送规范 camelCase 而非厂商线拼写（`wireName`）。多拼写探测链、宽泛的 `Record<string, unknown>` 参数和无外部契约预言机的快照测试掩盖了错误。
2. **基于 `modes` 的能力耦合。** `ImageGenerationSupport.modes` 把业务操作（`generate`、`remix`、`upscale`）、参考图输入（`edit`/`merge`）、参数约束和传输端点混在一起。模型切换会残留失效模式，厂商特例（Seedream / GIF）也倒灌进了渲染层与准备层。
3. **分散的自定义传输循环与无谓回环。** 各自定义供应商各自实现 HTTP 错误解析、轮询和超时取消；直连自定义适配器先将规范 `ParamValues` 拆成 AI SDK 选项，进入 `doGenerate` 后又重新解析回 `ParamValues`。
4. **渲染层持久化产物与重定向/输入缺口。** 结果图片下载和 `painting_file_ref` 写入发生在 IPC 返回后的渲染层；Electron `customFetch` 的手动重定向模式会丢失 `Location`；HDR JPEG 上传归一化（#20318）也未处于统一的准备/执行边界之前。

## 决定

在 Spec PR 之上拆分为三层堆叠实现 PR 交付，分别隔离**输出暂存与原子交付（PR-1）**、**命名空间/线编码降级与统一任务运行时（PR-2）**、以及**Registry v5 能力 IR 与权威准备（PR-3）**：

1. **Saga 输出暂存与原子交付（PR-1）。** 通过 `FileManager` 以 `delete_when_unreferenced` 暂存输出文件；在 `downloadAsBase64` 中改走 `net.request` 重定向处理以修复 Electron 302 丢图；经由 `paintings.generate` 在 `PaintingService.completeGeneration` 同步事务内提交输出关联，提交前失败或中止则补偿清理未关联暂存文件，工具调用在交接时提升保留策略。
2. **品牌类型命名空间、渐进式线降级与统一任务运行时（PR-2）。** 引入 `ProviderOptionsKey` 品牌类型、`WireProfile` + `passthrough: 'wire'` 以及强类型 `buildImageRequest(paramValues: ParamValues, profile)`。将全部自定义协议收口到 `ImageGenerationTransport` 与 `imageTransportRuntime`（轮询前先 `await onTaskSubmitted`，其中由 Job 调度的异步传输会将 `taskId` 持久化到 Job metadata，而进程内直连请求无 Job 记录；错误重试分类、有界轮询、最佳努力远端取消）。导出直连构建器（`buildAihubmixCustomTransport`、`buildSiliconTransport`、`buildOllamaTransport`、`buildOvmsTransport`），在 direct/job 分流前保留 `normalizeImageEditInputs`（保住 #20318 HDR JPEG 处理），补全 `qwencloud` 探针描述符注入，并在 ComfyUI 多部分上传前将 URL 参考图物化为字节。
3. **Registry v5 能力 IR 与权威准备（PR-3）。** 将 `@cherrystudio/provider-registry` 演进至 `REGISTRY_SCHEMA_VERSION = 5`（`minAppVersion: 2.2.6`），配套 `compat/v5-validator.mjs`、基础 `supports` + `inputs`（`known | unknown`）、基于 RFC 7396 `null` 墓碑的 `withImages`/`operations` 差分以及规范宽高比（`16:9`、`auto`）。UI、Tool、`prepareImageExecution` 与 `resolveImageExecutionTarget` 共用同一解析视图。在 `executeImageRequest.ts` 内对 `kind: 'custom'` 目标直接调用 `executeImageTransport` 消除 AI SDK 拆装回环；将 `applySeedream5xGate` 收口进 `prepareImageRequest.ts`，将 GIF 静态尺寸省略下沉至 `imageSdk.ts` OpenAI 终端边界；修复同供应商切换模型时的过期 `operation` 与零上限参考图归位（`usePaintingModelSwitch`）、`generateImageTool` 的 `withImages` 图数上限推导、Ollama 纯文生图模型 `images.max = known(0)`、OpenRouter 冲突 `size` 默认值抑制与 `transparent + jpeg` 组合拦截，并将已解析能力/协议摘要纳入 `imageConnectionKey` 同时覆盖直连与 Job 路径。

### 待决策产品事项（本栈保持原状并显式记录）

- `prepareImageProbe` 仍使用公网 `PROBE_IMAGE` 发起真实生图请求；将模型连通性探测与付费推理拆分留待后续产品决策。
- 腾讯云文档已标注下线的 TokenHub 模型条目（`hy-image-v3`、`seedream-image-v5.0-lite`）在服务目录中暂保留原状，目录上下线不混入本重构栈。

## 考虑过的替代方案

- **继续在单个 284 文件巨石 PR（#20140）中原地修改。** 已拒绝：模式演进、运行时传输与交付事务混杂在一起，导致评审与 CI 回归难以隔离定位。
- **停留在 Registry v4 `modes` 并逐个修补供应商适配器。** 已拒绝：无法消除参考图存在性与业务模式的混淆，也无法阻止参数校验在 UI、Tool 和供应商间继续漂移。
- **在边界处保留多拼写兜底链或宽类型（`Record<string, unknown>`）。** 已拒绝：已在 `CLAUDE.md` 中明令禁止，此类做法会让丢参请求在绿色单测掩护下继续静默失败。

## 后果

- Registry v5 将 `REGISTRY_MIN_APP_VERSION` 提升至 `2.2.6`，`scripts/publishRegistryCatalog.js` 必须保持 v1–v4 流与旧客户端兼容。
- 将 `buildImageRequest` 收紧为 `ParamValues` 并让直连自定义目标直接走 `executeImageTransport` 去除了静默兜底路径；后续新增目录参数必须显式映射或透传，否则会暴露告警或校验失败。
- OpenRouter 与各厂商线上接口约束可能在既定检索日期（2026-09-09 / 2026-10-08 / 2026-10-09）之后演进，契约测试校验的是已记录的外部规格假设，而非替代真机线上账号验证。

## 验证

- AC1 — `pnpm test:main src/main/utils/__tests__/downloadAsBase64.test.ts src/main/ai/utils/__tests__/imageResults.test.ts src/main/services/__tests__/paintingDelivery.test.ts src/main/ai/utils/__tests__/imageProbe.test.ts` 与 `pnpm test:renderer src/renderer/pages/paintings/model/__tests__/generatePainting.test.ts src/renderer/pages/paintings/hooks/__tests__/usePaintingGeneration.test.ts`：验证 `FileManager` `delete_when_unreferenced` 暂存、`net.request` 302 重定向下载不泄漏凭据、`PaintingService.completeGeneration` 经 `paintings.generate` 原子提交，以及中止/失败时未提交文件的补偿清理。
- AC2 — `pnpm --filter @cherrystudio/ai-sdk-provider test`（3 个文件，45/45 通过）与 `pnpm test:main src/main/ai/provider/custom/wire/__tests__/buildImageRequest.test.ts src/main/ai/provider/__tests__/imageSdk.test.ts`：验证 `ProviderOptionsKey` 品牌路由、强类型 `WireProfile` + `passthrough: 'wire'` 请求体构造以及 CherryIn 规范宽高比降级。
- AC3 — `pnpm test:main src/main/ai/provider/custom/__tests__/imageTransportRuntime.test.ts src/main/ai/provider/custom/tasks/__tests__/imageJobExecution.integration.test.ts` 及全部 11 个自定义传输边界/单元测试套件：验证首次查询前持久化 `taskId`、可重试/终态错误分类、最佳努力远端取消，以及无 `.snap` 快照回声的规范参数执行。
- AC4 — `pnpm test:main src/main/ai/utils/__tests__/executeImageRequest.test.ts src/main/ai/provider/__tests__/config.test.ts src/main/ai/provider/custom/__tests__/comfyuiTransport.test.ts`：验证 direct/job 两条路径在调度前通过 `normalizeImageEditInputs` 拦截超 1 亿像素 JPEG、注入 `qwencloud` 的 `imageBinding`，并在 ComfyUI `/upload/image` 前物化 URL 参考图。
- AC5 — `pnpm test:main src/main/ai/utils/__tests__/executeImageRequest.test.ts`：验证 `kind: 'custom'` 直连目标（`aihubmix` FLUX、`silicon`）直接通过 `executeImageTransport` 发送规范 `paramValues`（`seed: 0`）并记录用量，不再调用 `@cherrystudio/ai-core` 的 `generateImage`。
- AC6 — `pnpm --filter @cherrystudio/provider-registry test`（48 个文件，677/677 通过）、`pnpm --filter @cherrystudio/provider-registry run compat:check`（`v5`）与 `pnpm test:scripts scripts/__tests__/publishRegistryCatalog.test.ts`（19/19 通过）：验证 Registry v5 Schema（`minAppVersion: 2.2.6`）、RFC 7396 `null` 覆盖、开放世界 `known | unknown` 约束、Ollama `x/z-image-turbo` / `x/flux2-klein` 声明 `images.max = known(0)` 及 v1–v4 目录发布兼容性。
- AC7 — `pnpm test:main src/main/ai/utils/__tests__/prepareImageRequest.test.ts src/main/ai/provider/__tests__/imageExecutionTarget.test.ts src/main/ai/tools/__tests__/generateImageTool.test.ts src/main/ai/tools/adapters/aiSdk/builtin/__tests__/PaintingTool.test.ts` 与 `pnpm --filter @cherrystudio/provider-registry test scripts/__tests__/upstream.test.ts src/__tests__/imageRequestParams.test.ts`：验证 `prepareImageExecution` / `resolveImageExecutionTarget`、`generateImageTool` 的 `withImages` 图数上下界（含 Ollama 纯文生图模型省略 `image_ids`）、OpenRouter `aspectRatio`/`resolution` 时的 `size: null` 抑制以及 `transparent` + `jpeg` Schema 拒绝。
- AC8 — `pnpm test:renderer src/renderer/pages/paintings/hooks/__tests__/usePaintingModelSwitch.test.ts src/renderer/pages/paintings/components/__tests__/PaintingComposerSwitch.test.tsx src/renderer/pages/paintings/utils/__tests__/computeModelFieldReset.test.ts`：验证同供应商切换模型时先将不支持的操作回落为 `generate`，并在目标 `images.max` 为 `0` 时清空 `inputFiles` 后再计算字段重置。
- AC9 — `pnpm test:renderer src/renderer/pages/paintings/model/__tests__/canonicalGenerate.test.ts` 与 `pnpm test:main src/main/ai/utils/__tests__/prepareImageRequest.test.ts src/main/ai/provider/__tests__/imageSdk.test.ts src/main/ai/utils/__tests__/executeImageRequest.test.ts`：验证渲染层输出保持规范态（无 Seedream 默认值注入或 GIF `size: 'auto'` 泄漏）、GIF 静态 `size` 在 OpenAI 终端下沉省略、Seedream 5.5 统一收口于 `prepareImageRequest` 校验，以及 direct/job 双路径复核包含能力/协议摘要的 `imageConnectionKey`。
- AC10 — `pnpm test:main src/main/ai/provider/__tests__/imageParamDeliverability.test.ts src/main/ai/provider/__tests__/imageTransportSubmittable.test.ts src/main/ai/provider/__tests__/nativeSdkImageExecution.test.ts src/main/ai/provider/__tests__/aihubmixExecution.test.ts`（受影响 23 个主进程测试文件共 1051/1051 通过），外加对 `prepareImageRequest.ts`、`imageCapabilities.ts`、`buildImageRequest.ts`、`imageTransportRuntime.ts` 的 4 次故意故障注入（均实测触发目标测试失败并干净恢复）。
- AC11 — `pnpm docs:check`：验证 `image-generation-contract.md`、`image-generation-parameters.md`、`image-generation-audit.md` 与 `packages/provider-registry/docs/architecture.md` 统一记录 registry v5（`2.2.6`）、待决策产品事项及已验证状态。
- AC12 — `pnpm typecheck:node && pnpm typecheck:web`、`checkAgentNoteTransition`（`AC1`–`AC12` 检查零错误；全局 `agent-notes:check-transition` 仅因 `origin/main` 既有重复笔记 `architecture/2026-11-13-command-approval-policy.md` 报错）、`pnpm i18n:check`（136126 条翻译），以及针对变更文件的 `oxfmt --write` / `oxlint --deny-warnings` / `eslint`：验证跨工程类型安全、双语配对、Agent Note 状态迁移、翻译完整性及代码规范。
