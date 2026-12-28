# Agent Note: 以用途为起点的智能体与助手创建流程

Status: implemented

[English](2026-11-12-resource-auto-create.md) | 中文

## 问题

创建智能体或助手目前只能走分步的 `ResourceCreateWizard`（`src/renderer/components/resourceCatalog/dialogs/create/ResourceCreateWizard.tsx`）。助手有三步（基础信息 → 系统提示词 → 知识库），智能体最多四步（基础信息 → 系统提示词 → 技能 → 知识库）。用户要自己选头像、起名、写或生成提示词，再手动勾选技能和知识库。唯一的生成辅助是 `PromptPolishActions`，它只能根据名称生成系统提示词。没有任何能力能把一句用途变成一整套配置。创建时也完全无法选择 MCP 服务：`buildCreateAgentCommand` 和 `buildCreateAssistantDto`（`src/renderer/utils/resourceCatalog/resourceCreate.ts`）从不发送 MCP。

智能体向导也没覆盖智能体需要的配置。内置工具、MCP 服务、IM 频道、回复语言、心跳和环境变量，都只能在创建之后去编辑弹框或全局设置里改。系统提示词步骤只显示用户自己写的指令，用户看不到智能体实际收到的内容。创建结束时也没有任何反馈：视调用方不同，弹框要么直接关闭，要么选中新项，要么打开对话，用户始终看不到配了什么。

设计原型（`bot-profile-cherry`）定下了一个入口页：头像、名称、用途、模型，然后选择 **自动创建** 或 **手动创建**。原型还定义了完整的智能体向导、结果页和头像选择器的改进。原型的其余部分由[分页式编辑弹框](2026-11-12-resource-edit-pages.md)和[对话页资料面板](2026-11-12-chat-profile-pane.md)负责。

## 决策

### 在现有向导前加一个入口页

`ResourceCreateWizard` 打开时先显示新的入口页，助手和智能体共用。入口页包含：

- 居中的大号头像，使用共享的头像选择器；
- 名称，自动创建时可以不填；
- 用途文本框，绑定到现有的 `description` 字段；
- 模型选择器，过滤规则与基础信息步骤相同。

底部按钮是：取消、**手动创建**、**自动创建**。

有未保存的修改、配置正在生成，或图片、MCP 安装尚未完成时，点击遮罩、按 Esc 或使用关闭标签页快捷键都会保留向导。点击关闭或取消时会确认是否放弃修改。创建请求执行期间，向导保持打开。

- **手动创建** 切到步骤页的第 1 步。头像、名称、模型和用途（作为描述）共用同一个表单，所以会自动带入。如果智能体的系统提示词还是空的，用途也会预填进系统提示词。
- 填好用途并选好模型后，**自动创建** 才可点。它会生成一套配置，合并进提交的值（不改写表单），再调用调用方现有的 `onSubmit`。
- 如果调用方预置了 `initialValues.prompt`（例如已经配好的模板），向导直接打开步骤页。

### creator skill：一次生成并校验

`src/renderer/utils/resourceCatalog/autoConfigure.ts` 负责三部分。

- **creator 系统提示词。** 要求模型只返回一个 JSON 对象，包含这些字段：
  - `name`、`emoji`、`description`、`prompt`、`knowledgeBaseIds`、`mcpServerIds`；
  - 智能体另加 `skillIds` 和 `permissionMode`；
  - 助手另加 `enableWebSearch`。
- **输入构造。** 发送用途、可选的名称，以及用户实际已安装内容的精简目录：
  - 非内置技能（仅智能体）；
  - 知识库；
  - MCP 服务，以及市场精选里（`FEATURED_MCP_PRESETS`）无需配置或安装其他应用、尚未安装的服务；
  - 该运行时允许的权限模式。
- **校验解析。** 依次做这些事：
  - 去掉代码围栏，截取出 JSON 对象；
  - 用 zod 校验；
  - 丢掉不在所给目录里的 ID；
  - emoji 只有是单个 RGI emoji，且不是旗帜、单独的修饰符或纯符号时才采用，否则用该类型的默认头像；
  - 权限模式只有在运行时允许且不是 `bypassPermissions` 时才采用，否则用该运行时的创建默认值；
  - 名称或提示词为空时不返回结果。

生成通过 `fetchGenerate` 调用默认模型，和 `PromptPolishActions` 用的是同一个。用户选的模型只分配给新建的资源。没有设置默认模型时，自动创建直接提示这一点，不调用模型。超时时间为 60 秒，关闭弹框即取消。用户自己选的头像或输入的名称优先于生成值。失败时，弹框显示错误，不创建任何资源，手动创建仍然可用。

### 头像

- 默认头像：助手是 💬，智能体是 ✨。creator 提示词仍然禁止使用 🤖。
- 新建流程和编辑弹框共用一个头像选择器。弹层顶部是「选择头像」标题栏，右侧有上传按钮、随机换一个 emoji 的 🎲 按钮，已设置图片时还有移除图片按钮；下面是 emoji 选择器。没有分页，也没有图库。
- 共用的 emoji 选择器（`src/renderer/components/EmojiPicker`）调整样式：搜索框改为无边框浅灰底；当前分类和高亮用前景色而不是主题色；分类图标 16 px、灰色，悬停和选中时加浅底；emoji 24 px，一行 8 个；分类标题 12 px 灰色。键盘焦点仍然可见。
- 判断用户是否选过头像改为读表单的 dirty 状态，不再和默认值比较。

新建流程里上传的图片按编辑弹框的上传方式预处理，先作为草稿保存。创建成功后，向导通过编辑弹框所用的同一个头像命令保存它。保存失败时，资源仍然创建成功并使用 emoji 头像，结果页会提示图片没有保存。自动创建仍然生成 emoji，上传的图片优先。编辑弹框里每次选择仍然立即保存。

### 步骤

助手的步骤保持 基础信息 → 系统提示词 → 知识库。智能体的步骤改为 基础信息 → 工具 → 技能 → 知识库 → MCP → 频道 → 高级。只有智能体的运行时支持的步骤才会显示。智能体仍按现状在 Pi Durable 运行时上创建，不提供运行时选择。

- **基础信息。** 头像和名称，智能体接着是权限模式，然后是一个模型。这一步去掉描述字段；入口页填的用途仍作为描述。
- **工具（智能体）。** 浏览器控制、电脑操作两行，全局未开启时各显示「未启用」标记，并带一个跳转到其设置的链接。下面是该运行时的内置工具，按分类分组，每个一个开关。关掉一个工具，就把它加进 `disabledTools`。
- **技能、知识库和 MCP。** 三者共用一个列表组件，编辑弹框也用它。它有搜索框、「添加 …」菜单、「全部开启」，每项一行，显示图标、名称、描述和开关。添加菜单分别是：技能——在线搜索、本地导入、系统搜索；知识库——新建知识库；MCP——手动添加、导入 JSON。内置技能锁定为开启。添加操作在弹框内打开，复用设置页现有的对话框。MCP 列表还会列出市场精选里无需配置、尚未安装的服务；打开开关即在原处安装并开启，不弹任何对话框。需要配置的精选服务不会出现。

- **频道（智能体）。** 列出这个智能体将拥有的频道，「添加频道」菜单包含所有支持的平台，每个频道有一个配置对话框：名称、凭据、允许的会话 ID、平台支持时的「仅 @ 消息」，以及继承智能体或单独指定的权限模式。频道权限覆盖仅用于该频道发起的轮次，同一会话中的桌面轮次仍使用智能体的权限模式。频道随创建命令一起发送，在主进程中与智能体在同一个事务里创建。扫码登录的平台（微信，以及飞书扫码注册）创建时已绑定但未启用，扫码登录在结果页或编辑弹框里进行。
- **频道（智能体）。** 列出这个智能体将拥有的频道，「添加频道」菜单包含所有支持的平台，每个频道有一个配置对话框：名称、凭据、允许的会话 ID、平台支持时的「仅 @ 消息」，以及继承智能体或单独指定的权限模式。频道随创建命令一起发送，在主进程中与智能体在同一个事务里创建。扫码登录的平台（微信，以及飞书扫码注册）创建时已绑定但未启用，扫码登录在结果页或编辑弹框里进行。
- **高级（智能体）。** 完整系统提示词、回复语言、心跳和环境变量：
  - **完整系统提示词。** 主进程新增一个 IpcApi 路由，根据草稿（指令、语言、技能、禁用的工具、知识库），用运行时自己的构建函数组装出 Pi Durable 运行时实际会发送的提示词。渲染进程以只读分段显示，中间只有一块可编辑，即智能体自己的指令，并显示大致 token 数。技能或语言变化时会刷新。指令为空时，依赖指令的段落不出现，与运行时现有行为一致。
  - **回复语言。** 一个下拉框：跟随全局设置（显示其当前值）、不限制、预设语言之一，或「其他语言…」，选它时出现输入框。写入现有的 `languageMode` / `languageCustom` 映射。
  - **心跳。** 一张卡片，含标题、说明和开关。打开后显示间隔和最长执行时间（分钟），沿用现有的上下限和默认值。心跳任务在创建后再编辑。
  - **环境变量。** 一个文本框，每行一个 `KEY=VALUE`。

### 结果页

每条创建路径，无论自动还是手动，最后都在同一个弹框里进入结果页。自动创建生成期间，弹框显示一个进行中的视图，展示头像和正在配置的内容，不伪造逐步进度。结果页显示头像、名称、描述，以及已配置内容的摘要：系统提示词是否已填写、模型、权限模式、已启用工具（`X / Y`）、技能、知识库、MCP 服务、频道（含待扫码登录的）和心跳。它有两个操作：

- **调整设置**：打开新资源的编辑弹框。
- **开始对话**：执行调用方的开始操作。资源库、智能体页和会话选择器打开对话；选择器选中新建项；市场模板打开对话。

`onSubmit` 返回新建资源的 ID，以便向导显示它。向导的每个调用方都提供自己的开始操作。

### 创建数据

创建值新增 `mcpServerIds`，助手另加 `enableWebSearch`。智能体还新增 `disabledTools`、回复语言、心跳设置、环境变量和频道。默认都为空或关闭。

- 运行时支持 MCP 时，智能体发送 `mcps`，以及现有的 `disabledTools` 和 `configuration` 字段。
- 助手发送 `mcpServerIds`。选了 MCP 服务或网络搜索时，同时发送对应的 `settings`。
- 选中的市场精选 MCP 服务如果尚未安装，会先按市场页面的同一路径安装，再像其他选中的服务一样发送新 ID。主进程解析预设，并向并发调用方返回同一个已安装 ID。手动创建会等待当前草稿的安装完成后再继续，关闭草稿会丢弃尚未完成的绑定。安装失败时，自动创建不会保存资源。

## 备选方案

- **智能体在运行时自行配置。** 做法是内置一份 `SKILL.md`，给 `mcp__cherry-tools__config` 扩展头像、提示词、技能等操作，然后开第一个会话让智能体自己配置。没有采用：助手没有智能体运行时，同一流程要做两套机制；而且更慢，还会扩大一个无需授权就能运行的工具。
- **Cherry Assistant 的 `create_agent`。** 这个工具只接受 `name`、`description`、`instructions` 和 `model`，只属于内置的 Cherry Assistant，也不能创建助手。
- **通过 `ai.text.generate` 使用结构化输出。** 这比从文本里解析 JSON 更可靠。但该 IPC 路由没有输出 schema 选项，属于上游改动，留给单独决定。文本 JSON 加 zod 校验对所有服务商都可用。
- **用用户选的模型生成。** 只给智能体用的模型可能不支持 `ai.text.generate`，所以和提示词润色一样改用默认模型。
- **启用全部已安装技能，知识库和 MCP 留给用户选。** 这是原型最初的画法。让模型从已安装目录中挑选，得到的配置更贴合用途，而且之后都能改。
- **向导使用 Claude Agent 运行时。** 原型的工具页列的是 Claude Agent 的 17 个工具，提示词页却展示 Pi 的提示词。Pi Durable 是产品的创建运行时，它的提示词能组装成文本；Claude Agent 的基础提示词是 SDK 预设，无法展示。
- **在渲染进程里组装完整提示词。** 原型把组装逻辑复制到了渲染进程。副本会与运行时逐渐不一致；主进程路由复用运行时自己的构建函数。
- **先建草稿频道，提交时再绑定。** 取消时会留下无主的频道和扫码会话。和智能体在一个事务里创建可以避免。
- **频道推迟到创建之后配置。** 更简单，但原型把频道作为配置智能体的一部分，而且只有扫码登录需要智能体先存在。

## 验证

- AC1 — `src/renderer/components/resourceCatalog/dialogs/create/steps/AutoCreateEntry.tsx`、`src/renderer/components/resourceCatalog/dialogs/create/ResourceCreateWizard.tsx` 和 `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` 验证共享入口页及自动创建按钮启用条件。
- AC2 — `src/renderer/components/resourceCatalog/dialogs/create/ResourceCreateWizard.tsx` 和 `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` 验证手动创建带入头像、名称、模型和用途。
- AC3 — `src/renderer/utils/resourceCatalog/autoConfigure.ts`、`src/renderer/utils/resourceCatalog/__tests__/autoConfigure.test.ts` 和 `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` 验证校验后的自动创建提交及用户自定义覆盖优先级。
- AC4 — `src/renderer/utils/resourceCatalog/autoConfigure.ts` 和 `src/renderer/utils/resourceCatalog/__tests__/autoConfigure.test.ts` 丢弃未知目录 ID 且绝不接受 `bypassPermissions`。
- AC5 — `src/renderer/utils/resourceCatalog/autoConfigure.ts` 和 `src/renderer/utils/resourceCatalog/__tests__/autoConfigure.test.ts` 在旗帜、多字符或非 emoji 头像值时回退到类型默认头像。
- AC6 — `src/renderer/components/resourceCatalog/dialogs/create/ResourceCreateWizard.tsx` 和 `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` 在生成失败、输出为空或超时时不创建资源并保留手动创建可用。
- AC7 — `src/shared/ai/agentCreateCommand.ts`、`src/renderer/utils/resourceCatalog/assistantForm.ts` 和 `src/renderer/utils/resourceCatalog/__tests__/assistantForm.test.ts` 将 MCP 服务和助手网络搜索写入创建载荷。
- AC8 — 已在 PR #24379 及后续更新中交付（`src/renderer/utils/resourceCatalog/autoConfigure.ts` 与 `src/renderer/components/resourceCatalog/dialogs/create/ResourceCreateWizard.tsx`）。
- AC9 — `src/renderer/i18n/locales/` 下的已发布渲染进程语言包包含全部创建流程文案并通过仓库 i18n 检查。
- AC10 — `src/renderer/components/resourceCatalog/dialogs/create/steps/CreateAvatarPicker.tsx` 和 `src/renderer/components/resourceCatalog/dialogs/create/steps/__tests__/CreateAvatarPicker.test.tsx` 验证默认头像及随机 emoji 选择。
- AC11 — `src/renderer/components/resourceCatalog/dialogs/create/steps/BasicInfoStep.tsx`、`src/renderer/components/resourceCatalog/dialogs/create/steps/__tests__/BasicInfoStep.test.tsx` 和 `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` 验证系统提示词预填和基础信息步骤布局。
- AC12 — `src/renderer/components/resourceCatalog/dialogs/create/ResourceCreateResult.tsx` 和 `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` 验证结果页摘要、调整设置和开始对话操作。
- AC13 — `src/renderer/components/resourceCatalog/dialogs/create/ResourceCreateWizard.tsx` 和 `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` 验证智能体向导全部步骤及创建命令映射。
- AC14 — `src/renderer/components/resourceCatalog/dialogs/create/steps/ToolsStep.tsx` 和 `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` 验证 `disabledTools` 与未启用标记。
- AC15 — `src/renderer/components/resourceCatalog/dialogs/create/steps/CapabilityStep.tsx`、`src/renderer/components/resourceCatalog/dialogs/create/steps/KnowledgeStep.tsx`、`src/renderer/components/resourceCatalog/dialogs/create/steps/McpStep.tsx` 和 `src/renderer/components/resourceCatalog/dialogs/create/steps/__tests__/CapabilityStep.test.tsx` 验证搜索过滤、全部开启和添加菜单。
- AC16 — `src/renderer/components/resourceCatalog/dialogs/create/steps/ChannelsStep.tsx`、`src/main/data/services/AgentService.ts` 和 `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` 验证频道与智能体的事务化创建。
- AC17 — `src/renderer/components/resourceCatalog/dialogs/create/steps/AdvancedStep.tsx` 和 `src/main/ai/runtime/agentPromptPreview.ts` 验证组装后的 Pi Durable 系统提示词预览。
- AC18 — `src/renderer/components/resourceCatalog/dialogs/create/steps/AdvancedStep.tsx` 和 `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` 验证回复语言和环境变量（心跳后续已在 PR #27965 合并进定时任务）。
- AC19 — 已跨 PR #24379、#24491、#24511 和 #24543 交付，向导创建后直接衔接 `AgentEditDialog.tsx`。
- AC20 — `src/renderer/components/resourceCatalog/dialogs/create/steps/McpStep.tsx`、`src/renderer/utils/resourceCatalog/autoConfigure.ts` 和 `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` 验证免配置精选 MCP 服务自动安装。
- AC21 — `src/renderer/components/resourceCatalog/dialogs/create/steps/CreateAvatarPicker.tsx`、`src/renderer/components/resourceCatalog/dialogs/components/prepareAvatarImage.ts` 和 `src/renderer/components/resourceCatalog/dialogs/create/steps/__tests__/CreateAvatarPicker.test.tsx` 验证新建流程图片上传与共享编辑选择器。

## 后果

- 模型质量参差不齐。较弱的模型可能返回散文或不合格的 JSON。解析器会拒绝，手动创建只差一次点击。
- 生成时会读取已安装的技能、知识库和 MCP 服务的名称与描述，并发给默认模型的服务商。这和任何列出这些资源的对话暴露程度相同，只是现在发生在创建时。
- 自动创建可能启用用户没检查过的 MCP 服务和技能。技能和知识库仅限于用户已经安装的资源。MCP 服务还可能来自市场精选，自动创建会直接安装，不再询问；只有无需配置的服务才有资格，而且之后都可以修改。
- 每次自动创建多一次模型调用，会增加几秒延迟和 token 成本。
- emoji 选择器的样式调整和隐藏旗帜，会作用于所有使用该共享选择器的地方，包括用户资料。
- 对原本直接打开对话的调用方，结果页让用户多点一次。
- 频道和智能体一起创建，会扩大创建命令及其事务。一个频道校验失败会让整次创建失败，所以向导在提交前先校验频道表单。
- 提示词预览读取的文件与运行时相同（工作区 `system.md`、记忆、首次引导状态）。新智能体使用默认工作区，因此用户之后为某个会话选择其他工作区时，实际提示词可能和预览不同。
