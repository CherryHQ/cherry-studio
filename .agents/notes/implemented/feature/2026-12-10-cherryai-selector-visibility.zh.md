# Agent Note: 在模型选择器中隐藏内置 CherryAI 模型

Status: implemented

[English](2026-12-10-cherryai-selector-visibility.md) | 中文

## 问题

未订阅和未登录用户在每个对话模型选择器和智能体模型选择器中都会看到内置 CherryAI 订阅、试用和免费条目（报告中对话选择器有七条，智能体选择器有三条）。这些条目在未登录或未订阅时无法使用，使模型切换容易出错，“精简模型列表”流程永远无法完成。CherryAI 提供方有意不在“设置 → 模型服务”搜索、提供方筛选和智能体服务中出现，因此目前没有任何禁用方式。

提供方级别的 `isEnabled=false` 写入不可持久：`CherryCloudService.reconcileEntitledModels` 在每次权益同步时都会重写 `isEnabled:true`，而 `ProviderService` 中的托管 Cherry 守卫会直接拒绝该修改。

## 决策

过滤放在 UI 层，由用户持有，以渲染进程持久缓存标记为键：

- 新增持久键 `ui.model_selector.cherryai_hidden: boolean`，默认 `false`，位于 `RendererPersistCacheSchema` / `DefaultRendererPersistCache`。它经 `CacheService` 在重启后保留，独立于服务端权益同步、seeder 自愈以及数据库 `isEnabled` / `isHidden`。
- 隐藏是仅展示层的用户级控制：新增钩子 `useCherryAIModelVisibilityFilter`，隐藏时从选择器行中丢弃所有 `isManagedCherryProviderId(model.providerId)` 模型（包括 `cherryai` 与 `cherryai-subscription`），但不触碰 `selectableModelsById`——已选中的隐藏模型仍可解析（多选中再添加其他模型时仍会一并发出），不会被静默丢弃。`useCherryCloudModelSelectorPolicy` 在不变的权益/调用方 `modelFilter` 之外返回该 `visibilityFilter`；`CherryCloudModelSelector` 与 `useCherryCloudModelSelectorData` 将其透传给数据钩子，对话与智能体的档案窗 `ModelPill` 也对原生 `ModelSelector` 应用同一钩子，同时保留各自兼容性 `filter`。`ModelSelector` 新增仅展示层的 `visibilityFilter` 属性，并与其内部恢复过滤器组合使用。本地智能体会话选择器（`LocalAgentModelSelector`）与设置列表（`LocalAgentModelList`）通过网关/会话选项绕过数据库模型选择器，因此经 `groupLocalAgentModels` 应用对应钩子 `useCherryAILocalAgentModelVisibilityFilter`（`isManagedCherryLocalAgentModel` 在 `providerId`、`providerId:apiModelId` 网关地址与 `gateway-model:` 唯一 ID 三种形态中匹配完整的托管提供方段，并覆盖 Pi 的 `provider/model`、DeepSeek Harness 的 JSON `[route, address]`、Qwen 的 `(openai)` 后缀以及 Antigravity 的 `gemini-api://` 会话 ID 中嵌入的地址，以及 Grok Build 启动绑定时仅以裸 `cherry-gateway` 配置别名出现的行（`useLocalAgentModelSelection` 会用所绑定网关模型的 `providerId` 标注该行，绑定 Cherry 模型时隐藏、绑定非 Cherry 模型时保持可见），而非 Cherry 的 `cherry-gateway/<provider>:<model>` 行保持可见），已选中的隐藏网关模型不会以合成行形式重新出现，选择器能力标签也仅由可见行派生，因此仅由已隐藏 CherryAI 模型携带的标签不会清空列表。
- 隐藏时，`useCherryCloudModelSelectorOffers` 压制全部锁定行（`sign_in` / `subscription` / `amd`）、公共计划拉取和 `canOfferSubscription`，使 Cherry 条目不会以邀约卡片形式重新出现。`SubscriptionModelNotice` 在隐藏时同样不再显示，因为其仅列订阅模型的选择器否则会打开为空。
- 隐藏时，`CherryCloudModelSelector` 隐藏整个合并后的 CherryAI 分组（零模型加零操作意味着分组头被跳过），并压制头部、尾部和空态中的 `Subscribe` 入口。分组头新增 `EyeOff` 隐藏按钮（`selector.cherryai.hide`）用于置位；`SubscriptionSettings`（未登录和已登录视图）新增绑定同一键的 `Switch`（`settings.subscription.cherryai_visibility.*`）作为可逆的设置层控制。

后端执行不变：隐藏后主题命名回退到 `cherryai::qwen` 等直接服务调用仍可工作；仅过滤选择器展示。

## 考虑过的替代方案

- 复用数据库 `user_model.isEnabled` / `isHidden` 或提供方 `isEnabled`：不采用，因为 `reconcileEntitledModels` 在每次同步都强制 `isEnabled:true`，`ProviderService` 拒绝托管 Cherry 修改，seeder 会自愈被删行。若不给同步路径加豁免，数据库标记会被翻转回来。
- 为托管提供方放行仅 `isEnabled` 补丁，并让同步保留用户意图：不采用，因为这会触及高频同步路径、托管提供方不变式、引导回退以及网关/CLI 过滤，代价远大于“在选择器中隐藏不可用订阅/试用行”这一诉求。
- 在模型服务中展示 CherryAI 提供方并提供受限的编辑/禁用控制：不采用，因为这会重新打开 `ProviderSettingsPage`、`ProviderList` 和 `ProviderService` 中的托管提供方编辑、删除、排序和 API Key 守卫，而持久标记能以小得多的影响面实现同一个可见性开关。
- 折叠/分组不可用行而非隐藏：不采用，因为折叠后仍占选择器空间，不满足“隐藏条目不再出现”。

## 影响

- 隐藏模式从对话、智能体、档案窗和 `DefaultModelSelector` 选择器中移除全部 CherryAI 模型行、锁定邀约行和 Subscribe 提示；CherryAI 分组头随之消失。后端模型可用性和默认值不受影响。
- 选择在重启和权益同步后保留。隐藏是跨窗口共享的窗口持久缓存，不是按账号存储；稍后登录不会自动取消隐藏。
- 已隐藏的 CherryAI 模型仍可解析：重试回退若引用已隐藏的 Cherry 模型，在模型设置中依然有效（不再提示过期），多选中添加可见模型时隐藏的 CherryAI 目标仍会一并发出；运行时回退 ID 本身不受影响。
- 工具任务选择器（`forUtilityTask`）同样隐藏 Cherry 模型以保持一致；后端工具任务仍可使用内置模型。

## 验证

- Regression — `pnpm vitest run src/renderer/components/cherryCloud/__tests__/useCherryCloudModelSelectorData.test.ts --project renderer`：16 项通过，覆盖对话与智能体策略的仅展示层隐藏过滤、已选中隐藏模型仍可解析、分组移除、邀约与订阅压制。
- Regression — `pnpm vitest run src/renderer/components/cherryCloud/__tests__/CherryCloudModelSelector.test.tsx --project renderer`：13 项通过，覆盖头部隐藏按钮持久化、预置隐藏时分组缺席，以及多选中添加可见模型时隐藏的 CherryAI 选择仍被发出。
- Regression — `pnpm vitest run src/renderer/pages/settings/__tests__/SubscriptionSettings.test.tsx --project renderer`：17 项通过，覆盖开关默认选中、点击持久化隐藏、从已隐藏恢复。
- Regression — `pnpm vitest run src/renderer/components/ModelSelector/__tests__/ModelSelector.test.tsx src/renderer/pages/settings/GeneralSettings/__tests__/GeneralSettings.test.tsx --project renderer`：54 项通过。
- Regression — `pnpm vitest run src/renderer/components/chat/panes/profile --project renderer`：4 个文件共 63 项通过，覆盖现已共用可见性规则的档案窗选择器。
- Regression — `pnpm vitest run src/renderer/components/localAgent/__tests__/LocalAgentModelList.test.tsx --project renderer`：18 项通过，覆盖本地智能体会话选择器与设置列表中内置 CherryAI 行（网关选项、会话回执地址、Pi ACP 的 `cherry-gateway/cherryai-subscription:<model>` 会话行与 Grok Build 的裸 `cherry-gateway` 配置别名行）在隐藏时不再出现、其他模型仍可选，以及仅由已隐藏 CherryAI 模型携带的能力标签不再被提供。
- Regression — `pnpm vitest run src/renderer/hooks/agent/__tests__/useLocalAgentModelSelection.test.ts --project renderer`：32 项通过，覆盖 `isManagedCherryLocalAgentModel` 对 Pi 斜杠、DeepSeek Harness JSON、Qwen 后缀与 Antigravity 网关会话 ID 形态、裸 Grok 网关配置别名及绑定提供方标注的分类，以及非 Cherry 网关的反例。
- Regression — `pnpm vitest run src/renderer/components/composer/__tests__/SubscriptionModelNotice.test.tsx --project renderer`：8 项通过，覆盖在选择器中隐藏 CherryAI 模型时提示条不再显示。
- Regression — `pnpm typecheck:web`：通过且无输出。
- Regression — `pnpm lint`（`oxlint --deny-warnings` 与 `check:case-collisions`）：通过。
- Regression — `pnpm check --group repository` 与 `pnpm check --group i18n`（包括 4 个新键的 `pnpm i18n:sync` 树干净、16 个完整翻译目录、严格的未使用/硬编码检查）：通过；`pnpm db:migrations:generate` 与 `pnpm gen:system-provider-ids` 无差异输出。
