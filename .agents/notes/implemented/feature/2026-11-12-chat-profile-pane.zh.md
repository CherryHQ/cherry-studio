# Agent Note: 对话页中助手与智能体的资料面板

Status: implemented

[English](2026-11-12-chat-profile-pane.md) | 中文

## 问题

在对话中，用户正在对话的助手或智能体没有资料页。点击顶栏里的名称会打开完整的编辑弹框或选择器；点击消息头里的头像没有任何反应。想知道助手知道些什么、用了哪些知识库，或者智能体产出了什么、安排了哪些任务，用户只能打开编辑弹框或其他页面。对话里也没有任何提示告诉用户可以问什么、下一步可以设置什么。

设计原型（`bot-profile-cherry`）在现有的右侧面板槽位中加入一个资料面板。完整设置复用[分页式编辑弹框](2026-11-12-resource-edit-pages.md)。

## 决策

### 位置与过渡

- 资料面板是现有右侧面板框架（`src/renderer/components/chat/panes/Shell`）中的一个新面板，在助手和智能体对话中都排在第一个。它与现有面板共用一个槽位；打开别的面板会替换它，点击当前已打开面板的入口会收起面板。
- 智能体会话详情卡片和资料面板互斥：打开其中一个会关闭另一个。卡片保持已上线的紧凑样式（[紧凑的智能体会话详情卡片](../../implemented/feature/2026-11-08-agent-session-details-card.md)）；本 Spec 只增加互斥规则，部分取代该 note。
- 新增 `profile` 宽度档：最小 300、默认 360、最大 440 像素，与其他宽度档一样会被记住。
- 在已打开的面板之间切换时，宽度从一个宽度档平滑过渡到另一个，新内容用 150 ms 淡入。被切走的面板保留状态。
- 资料面板不能最大化。在其他面板最大化时打开资料面板，会恢复正常布局。
- 面板没有标题栏：顶部是一条固定的空白条，只放关闭按钮，内容在它下方滚动。

### 入口

- **顶栏。** 头像单独成为一个按钮，点击切换资料面板。名称保持现有行为（打开编辑弹框，空对话时打开选择器）。
- **消息头。** 点击消息头里助手或智能体的头像，切换当前对话所属助手或智能体的资料面板。消息头仍显示每条消息记录时的快照。

### 内容

顶部显示可直接更换的大头像、名称和简介。助手和智能体都有**动态**和**产物**页签，智能体还有第三个页签**频道**。

**动态，助手：**

- 用量：话题数、消息数，以及最近 7 天的 token 数。
- 最近话题：这个助手最近活跃的 5 个话题。点一行打开该话题；「全部」打开筛选为这个助手的话题列表。
- 已关联知识库，带「管理」，打开编辑弹框的知识库页。
- 试试这样问：由默认模型根据助手的名称、简介和提示词生成 4 个开场问题，在其中任何一项或界面语言变化之前一直使用缓存。点击填入输入框。「隐藏」会对这个助手隐藏这一块。
- 设置：模型选择器、浏览器开关和回复语言下拉框，带「全部 ›」，打开编辑弹框。

**动态，智能体：**

- 用量：会话数、最近 7 天的任务运行次数，以及最近 7 天的 token 数。
- 定时任务：这个智能体的任务，带暂停开关；点一行打开任务表单。「新建」在输入框填入创建任务的请求。
- 推荐：由默认模型根据智能体的名称、描述、指令以及已配置的内容（定时任务、MCP 服务、知识库、技能）生成 4 到 6 条下一步建议，缓存到名称、描述、指令、界面语言或生成规则变化为止。推荐排除频道接入、频道管理和使用消息频道的任务。每条都有一个决定图标的类型：定时任务、GitHub、技能、记忆、知识库或通用。只显示尚未完成的项：没有定时任务时才推荐定时任务，未关联 GitHub MCP 服务时才推荐 GitHub，未关联知识库时才推荐知识库。重新生成期间及刷新失败后，继续显示已有卡片。没有已有卡片时，若默认模型不可用，或生成失败、超时、输出无效，则按同样的规则显示固定推荐：发送日报、连接 GitHub、寻找技能、记住我的习惯、关联知识库。点击会填入输入框，知识库推荐除外，它会打开编辑弹框。「隐藏」会对该智能体隐藏此区域。
- 工作区：当前会话的工作区，以及智能体是否正在运行。点击打开文件面板。
- 设置：模型选择器（对话已有消息时沿用现有的确认）、权限模式下拉框和回复语言下拉框，带「全部 ›」。

两种类型的设置行都是内联控件，直接修改取值；只有「全部 ›」打开编辑弹框。

**频道，智能体：** 已添加频道按账号列出，显示平台、账号名称和状态，待扫码的账号也可通过「管理」打开配置，并额外提供扫码入口。关闭尚未完成的扫码弹窗或离开其所在页面会取消本次登录，频道保持禁用。尚未添加的平台在「可接入平台」中直接列出。微信、飞书、企业微信、钉钉、QQ、Telegram、Discord 和 Slack 均可在此页签找到。

**产物，智能体：** 智能体在所有会话中上报过的交付物，可按全部、页面、媒体、文件筛选并显示数量，按今天、本周、更早分组。每行显示类型缩略图、标题、类型及来源或已知大小，以及时间。点击时 HTML 在浏览器面板中打开，其他文件在文件面板中打开。

**产物，助手：** 助手在它的话题中用 `generate_image` 生成的图片，筛选、分组和行布局与智能体相同。点击打开图片预览；已删除的文件不会列出。

### 数据

- **用量。** 用量统计接口支持按来源（助手或智能体 ID）筛选。话题、消息、会话和任务运行的数量来自小型 DataApi 计数查询。「最近 7 天」是滚动窗口。删除定时计划后，执行记录仍计入所属智能体的统计。
- **最近话题。** 话题接口支持按助手筛选，并按最后活跃时间排序。
- **产物。** 一张 `artifact` 表为智能体和助手的产物建立索引，记录标题、已知大小和时间。查询时，HTML 和 Markdown 归为页面，图片、音频和视频归为媒体，其余归为文件。历史产物在启动完成后回填。记录、回填和列出智能体产物时仅使用上报信息，用户打开产物时才访问文件。回填在同一事务提交索引和完成标记。创建备份和准备恢复时会暂停启动新的回填，等待正在运行的回填结束，再计算当前数据库的指纹。恢复会话或话题后仍可查看其产物。智能体产物保存相对工作区的路径，并按当前工作区解析。
  - 智能体的行来自 `report_artifacts` 工具；归属是智能体、会话和路径。
  - 助手的行将已保存话题中的 `generate_image` 产物关联到话题和托管文件 ID。产物显示在话题当前所属助手的列表中。
  - 文件 ID 没有外键，因此产物永远不会阻止其文件被清理。
  - DataApi 接口 `GET /agents/:agentId/artifacts` 和 `GET /assistants/:id/artifacts` 列出产物，并返回每种类型的数量。
  - 助手话题中写出的 HTML 和 Markdown 页面暂不建立索引，因为产品中还没有创建它们的挂钩点。
- **助手回复语言。** 助手新增回复语言设置，选项与智能体相同，以同样方式注入系统提示词。它出现在资料面板的设置和助手编辑弹框的回答卡片中。
- **输入框预填。** 一个按对话限定的渲染进程事件，把输入框草稿替换为给定文字并聚焦，助手和智能体的输入框都支持。草稿非空时，需要用户确认后才替换。确认弹框提供「不再询问」：勾选后确认，之后都直接替换草稿；取消则永远不会保存这个选择。

### 编辑弹框链接

「全部」「管理」和知识库推荐使用编辑弹框 Spec 中的 ID，打开编辑弹框的对应页面；设置行直接修改取值。弹框关闭后资料面板仍然打开，修改会立即反映在资料面板、顶栏和输入框中。

## 备选方案

- **把智能体会话详情改回共用槽位中的整列面板。** 这会推翻一个已上线的决定；互斥规则无需推翻也能做到「同一时间一个面板」。
- **使用现有的 `inspector` 宽度。** 它的最小宽度 255 像素对资料内容来说太窄。
- **像原型一样按关键词匹配开场问题。** 成本低但千篇一律；生成方式贴合实际提示词，且有缓存，每次变化只花一次调用。
- **只显示当前会话的产物。** 这些数据已经在会话详情里；资料面板关注的是跨会话的智能体。
- **去掉助手的回复语言行。** 原型把它放在助手设置里，这个设置本身也有用。
- **资料变化时更新历史消息头。** 这需要修改 `MessageSnapshot`，不在本次范围内。

## 验证

- AC1 — `src/renderer/components/chat/panes/profile/useProfilePane.ts` 和 `src/renderer/components/chat/panes/profile/__tests__/ProfilePaneEntry.test.tsx` 验证顶栏头像和消息头头像切换助手与智能体资料面板。
- AC2 — `src/renderer/components/chat/panes/profile/ProfilePaneFrame.tsx` 和 `src/renderer/components/chat/panes/profile/__tests__/ProfilePaneEntry.test.tsx` 验证右侧面板槽位共用、与智能体会话详情卡片互斥以及资料面板不可最大化。
- AC3 — `src/renderer/components/chat/panes/profile/ProfilePaneFrame.tsx` 和 `src/renderer/components/chat/panes/Shell/RightPanel.tsx` 实现 `profile` 宽度档（300–440 px，默认 360 px）及面板切换过渡。
- AC4 — `src/renderer/components/chat/panes/profile/AssistantProfilePane.tsx` 和 `src/renderer/components/chat/panes/profile/__tests__/AssistantProfilePane.test.tsx` 验证助手维度的用量、最近话题、已关联知识库、试试这样问和内联设置。
- AC5 — `src/renderer/components/chat/panes/profile/AgentProfilePane.tsx`、`src/renderer/components/chat/panes/profile/AgentProfileActivity.tsx` 和 `src/renderer/components/chat/panes/profile/__tests__/AgentProfilePane.test.tsx` 验证智能体维度的用量、定时任务、推荐、工作区、内联设置和频道页签。
- AC6 — `src/renderer/components/chat/panes/profile/ProfilePaneStats.tsx`、`src/renderer/components/chat/panes/profile/__tests__/AgentProfilePane.test.tsx` 和 `src/renderer/components/chat/panes/profile/__tests__/AssistantProfilePane.test.tsx` 验证按对象限定的 7 天用量与计数查询。
- AC7 — `src/renderer/components/chat/panes/profile/useProfileStarters.ts` 和 `src/renderer/components/chat/panes/profile/__tests__/AssistantProfilePane.test.tsx` 验证 4 个开场问题的缓存、资料/语言变更失效及按助手隐藏。
- AC8 — `src/renderer/components/chat/panes/profile/__tests__/AssistantProfilePane.test.tsx` 和 `src/renderer/components/chat/panes/profile/__tests__/AgentProfilePane.test.tsx` 验证输入框预填及非空草稿替换确认。
- AC9 — `src/main/data/db/schemas/artifact.ts`、`src/main/data/services/ArtifactService.ts`、`src/main/data/services/__tests__/ArtifactService.test.ts`、`src/main/data/api/handlers/artifacts.ts`、`src/renderer/components/chat/panes/profile/ProfileOutputs.tsx` 和 `src/renderer/components/chat/panes/profile/__tests__/ProfileOutputs.test.tsx` 验证产物索引、类型/时间分组和打开目标。
- AC10 — `src/renderer/components/chat/panes/profile/ProfilePaneSettings.tsx`、`src/renderer/components/chat/panes/profile/__tests__/AssistantProfilePane.test.tsx` 和 `src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx` 验证助手回复语言持久化与提示词注入。
- AC11 — `src/renderer/components/chat/panes/profile/ProfilePaneSettings.tsx`、`src/renderer/components/chat/panes/profile/__tests__/AgentProfilePane.test.tsx` 和 `src/renderer/components/chat/panes/profile/__tests__/AssistantProfilePane.test.tsx` 验证内联设置原地修改及跳转至对应编辑弹框页面。
- AC12 — `src/renderer/i18n/locales/` 下的已发布渲染进程语言包包含全部资料面板文案并通过仓库 i18n 检查。
- AC13 — 已在 PR #24560 及后续修复中交付，并在 `src/renderer/components/chat/panes/profile/` 完成助手与智能体资料面板接入。

## 后果

- 同一资料在多个窗口同时生成内容时，主进程只调用一次默认模型。窗口在保存结果前关闭时，主进程会保留通过校验的结果供后续窗口使用。生成要求默认模型及供应商已启用。生成失败时隐藏「试试这样问」，智能体推荐沿用已有的兜底规则。
- 后台回填完成前，产物索引可能不完整。回填失败会在下次启动时重试。
- 每次打开资料面板都会运行用量和计数查询；历史数据多时，需要在筛选列上建索引才能保持速度。
- 助手回复语言是新的持久化设置。已有助手必须默认为不限制；如果这个设置需要新增列而不是设置字段，就随一个追加的迁移一起发布。
- 让会话详情卡片和资料面板互斥，会改变一个已上线的行为：卡片原本可以和任何面板同时打开。
