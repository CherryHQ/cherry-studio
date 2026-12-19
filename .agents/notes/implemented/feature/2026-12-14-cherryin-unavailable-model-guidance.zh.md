# Agent Note：CherryIN 不可用模型的指引说明

Status: implemented

[English](2026-12-14-cherryin-unavailable-model-guidance.md) | 中文

## Problem

CherryIN 曾将 `stepfun/step-3.5-flash:free` 作为免费模型提供。在 Cherry Studio 2.0.9 中，已保存的该模型显示为不可用，而 CherryIN 连通性检查仍返回 HTTP 200，用户因此失去了正常工作流，却得不到任何解释：该状态是否为暂时的、哪个可用模型可以替代，以及免费可用性是否曾经是永久承诺（#19450）。

## Decision

不可用的 CherryIN 模型保持可见，但绝不以可选状态呈现，并附带基于证据的状态解释：

- `src/renderer/utils/cherryInModelAvailability.ts` 通过 `classifyErrorCategory`，依据健康检查证据将状态分类为 `retired`、`free_tier_changed`、`temporary` 或 `unknown`。只有显式信号才给出具体原因：retired 需要已弃用或已替代（`replaceWith`）元数据、deprecated 分类或明确的 retired/sunset/discontinued 文案；free-tier 变化需要配额加 free/trial 信号；temporary 需要服务端（含 5xx）或限流证据并保留结构化状态/分类（因此携带 "model unavailable" 的 503 仍为 temporary，而非 retired）。被跳过的探测从不进入不可用指引且保持跳过状态，因此有意不存在 `unsupported` 原因，其余一律为 `unknown`，绝不猜测。
- `findCompatibleCherryInAlternatives()` 推荐最多三个同提供商、已启用、未隐藏、未弃用且操作类型一致（embedding 与 rerank、图像/视频/音频/STT 与对话需严格区分，而非仅对话/非对话二分）的模型，免费模型优先，并排除不可用行与所有完全失败的行。该函数只做推荐，从不自动替换用户已保存的配置。
- 服务商设置页在模型行展示 `Unavailable` 徽标（跳过的行保持跳过状态，永不打标；部分成功的行保持可选），并在健康检查浮层中给出简明原因、上次检查时间（`ModelWithStatus.checkedAt`，未实际探测时省略）、第三方免费可用性可能变化的声明、最多三个可直接过滤定位的替代模型按钮，以及打开 CherryIN 模型页面的提供商详情入口。
- 模型选择器（`getCherryInSelectorPresentation`，串联于 `CherryCloudModelSelector.presentModel`）将已弃用或完全健康失败的 CherryIN 行置为禁用并显示相同的原因文案，同分组内的兼容替代模型即为直接可选路径。选择器读取持久化的 `cherryin-model-availability.*` 摘要（跨设置页导航保留，按 `checkedAt` 合并更新，按模型指纹与凭证/端点变更失效，不含凭证类诊断信息），批量检查与单模型重试都会写入该摘要，而不再读取卸载时即被清空的易失性 `model-health-status.*` 缓存。当某次检查刷新后的凭证列表与已渲染列表不一致时（例如新增密钥时该列表仍为旧值，如其刷新失败或被并发的准备过程抑制了变更提升），准备阶段会在探测前同步清除既往摘要，并通过独立的发现版本号丢弃过期的已完成/易失行，从而避免在新密钥出现之前收集的证据继续禁用模型；变更后的凭证集下准备失败时同样清除既往行，且不会关掉其自身的报错提示。
- 文案位于 `settings.models.check.unavailable.*`（10 个键，已翻译全部 18 个语言）。

## Alternatives considered

- 聚光灯/新手引导：否决，因为 product-guide 规则将引导保留给移动的入口、变更的默认值或隐藏的新解锁能力；此处属于行内状态解释。
- 将已保存的默认模型自动迁移到替代模型：否决，因为静默改写用户配置会掩盖提供商的变化；替换必须由用户显式执行。
- 隐藏不可用模型：否决，因为保留上下文很重要（已保存的默认值、历史记录）；模型行保持可见、带标记，并在可选择的位置禁用。

## Consequences

过期的 CherryIN 免费模型保留其行与配置，同时以原因和时间戳明确标示为不可用。已弃用或检查失败的 CherryIN 选择器行被禁用并显示相同原因；其他提供商不受影响。健康检查结果新增 `checkedAt` 字段，为可选增量字段，不影响现有消费者。

## Verification

- 契约 — `src/renderer/utils/__tests__/cherryInModelAvailability.test.ts`：已弃用/已替代元数据映射为 retired，配额加免费信号映射为 free-tier 变化（纯付费配额耗尽保持 unknown），明确 retired 文案映射为 retired（裸 model-not-found 保持 unknown），服务端/限流映射为 temporary，携带模型文本的 503 经结构化状态仍为 temporary，网络/鉴权/权限保持 unknown，被跳过的探测从不显示不可用指引，无信号状态为 unknown；替代推荐优先免费，排除不可用/失败/隐藏/弃用行，且绝不把 reranker 推给 embedding。17 个测试通过。
- 回归 — 凭证准备：已渲染列表未跟上的新增密钥会被报告为 `credentialSetChanged`，准备阶段同步清除既往持久摘要，且仅提升发现版本号（不提升会中止运行的变更版本号，因此准备失败的报错提示及其重试得以保留）；被并发凭证变更超越的快照则拒绝运行。相关覆盖见 `useModelCheckCredentials.test.tsx`、`useProviderConnectionCheck.test.tsx` 与 `useHealthCheck.test.tsx`。
- 契约 — `cherryInModelPresentation.test.ts`：非 CherryIN 不受影响，已启用与部分恢复的 CherryIN 模型保持可选，已弃用/失败的 CherryIN 行被禁用并附 retired 原因。5 个测试通过。
- 回归 — `ModelCheckStatus.test.tsx` CherryIN 用例：retired 浮层含原因、声明、上次检查时间与替代按钮；结构化 503 显示 temporary；已失败的替代被排除；部分成功与跳过行永不显示不可用指引。所在文件 11 个测试通过。
- 回归 — ModelList、useHealthCheck、checkModelsHealth、CherryCloudModelSelector 套件通过；`tsc --noEmit`、`oxlint`、`oxfmt`、`pnpm i18n:check`（146,196 条）、`git diff --check` 均干净。
- 未在 Electron 中验证：浅色/深色浮层截图、真实应用中选择器的禁用行行为，以及查看替代的列表过滤，均未在开发实例中复演。
