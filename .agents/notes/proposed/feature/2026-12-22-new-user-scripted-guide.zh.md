# Agent Note: 新用户脚本化引导对话

Status: proposed

[English](2026-12-22-new-user-scripted-guide.md) | 中文

## 问题

新用户通过登录 Cherry Cloud 完成引导后，看到的是一个空的「工作」页，唯一的提示是「今天想做点什么？」。没有任何地方说明 Cherry Assistant 能动手做事：查资料、写文件、做网页、定时运行。用户刚刚登录，已经有可用的模型，却没有一个可以拿来试的首个任务。

Cherry Assistant 应当打开一个会话，用按钮给出几个具体的首个任务，然后真正执行用户选中的任务。只有在用户准备好时才调用模型，这样引导本身不消耗 token。

## 提案

### 范围：只做加法

引导只在产品中新增内容。已有的一切保持现有行为，不因这项工作改变：

- 引导页的行为不变：步骤、按钮和 toast，`ENABLE_CHERRY_ACCOUNT_LOGIN` 开关，以及种子智能体模型分配。那里唯一的代码改动是 `completeWithCloudAgentModel` 返回一个表示成功的布尔值，并在成功时开始引导（见触发一节）。
- 引导不涉及默认模型自动采用、开通 toast 和国内版通知中心。#29767 把默认模型自动采用移到登录时并改为静默，#29780 让套餐开通时静默采用 Auto；两者都删除了 #26737 的默认模型 toast。引导既不依赖也不改变这些工作。
- 引导不修改 Cherry Assistant 自己的模型设置。引导只给它自己的会话设置模型。
- 现有的聚光引导（`MAIN_WINDOW_ONBOARDING_GUIDES`）和 product-guide skill 不变。脚本按该 skill 的现有规则编写：不提套餐名，也不出现实时数据之外的名称或数字。
- PR #24424 和 #24425 不做任何修改，两者是否继续由用户决定。
- 已有用户（包括从 v1 升级的安装）永远不会看到这个引导。

### 机制

**脚本化引导**是一段由客户端写定的 Cherry Assistant 消息序列，消息下方带快捷回复按钮。它被写入「工作」页上的一个 Agent 会话，不发起任何模型请求。脚本定义、状态和所有写入都由 Main 负责。每一步包含一条消息和最多四个回复。一个回复做以下四种事之一：

- `next` 发出下一步脚本。
- `handoff` 把该步骤的交接 prompt 作为一条真实的用户消息发送，并运行模型。
- `action` 执行确定性的本地操作，例如创建定时任务。
- `end` 结束脚本。

这套机制的写法允许以后被其他脚本复用，但本 Spec 只定义新用户脚本。

### 表示方式：持久化的会话消息，带脚本标记

- 脚本轮次是引导会话中真实的 `agent_session_message` 行。助手行带 Cherry Assistant 的快照，没有模型 ID、统计或费用。用户选中的 `next`、`action` 或 `end` 回复成为一条用户行，内容是回复的文字。`handoff` 回复成为一次普通提交的用户行，内容是交接 prompt。这些行在刷新后保留，可以被搜索，引导结束后仍留在会话里。
- Main 给每行加一个仅 Main 可写的存储字段 `scriptedGuide: { scriptId, stepId }`，做法与 `locallyHandled` 相同：Main 会从渲染进程的写入中剥离该字段，因此渲染进程无法伪造它。脚本行不提供重新生成、编辑或分叉操作。删除与普通消息相同。
- 回复是新的 `data-guide-replies` part，登记在 `CherryDataPartTypes` 中，内容为 `{ scriptId, stepId, replies: [{ id, label, kind, variant }] }`。文字以解析后的文本存储，因此任何阅读端都能显示这条消息。
- Main 在写入时按当时的应用语言，从主进程 i18next key 解析文案，并存成普通文本 part。搜索、导出、远程与移动阅读端以及分叉因此都不需要脚本目录。之后切换语言不会改写旧消息，这与所有其他消息一致。
- Main 通过 IpcApi（`ai.agent.guide.reply`）校验回复点击。该回复必须属于当前分支上最新的消息，且这条消息尚未被回复。对于 `next`、`action` 和 `end`，Main 随后在一个 `withWriteTx` 中追加用户行和下一条脚本行。对于 `handoff`，Main 关闭该回复组，并通过与输入框提交相同的 Agent 会话运行时路径提交交接 prompt；在 N3 之前不会追加脚本行。重复或过期的点击不产生任何效果。

### 模型上下文与 token 消耗

- 脚本行永远不会进入模型上下文。`readSessionHistory` 会跳过带 `scriptedGuide` 的行，就像跳过本地处理的输入一样。
- 不用摘要或其他文字代替这些行，因此引导不会给任何模型请求增加 token。
- 交接 prompt 本身完整独立，因此任务不需要脚本中的任何上下文。
- 发出脚本步骤以及点击 `next`、`action` 和 `end` 回复，都不会发起运行时提交，也不会记录用量。

### 快捷回复：渲染与无障碍

- 回复显示在消息下方，是一行可换行的 `@cherrystudio/ui` 按钮：描边、小尺寸，唯一推荐的操作使用 primary 样式。每个按钮都是原生 `<button>`，所以 Tab、Enter 和 Space 都可用，并使用共享的 focus-visible 指示。
- 这一行是 `role="group"`，无障碍名称取自消息中的提问。Main 处理点击期间，这一行为 `aria-busy`，按钮禁用。
- 只有最新且未回复的一组可以交互。已回复或已被取代的组会被移除。选中的文字作为用户消息保留在对话中。
- 新的一组出现时，如果焦点原本在上一组内，焦点移到新组的第一个按钮；否则焦点保持不动。新的脚本消息通过 polite live region 播报。
- 脚本消息立即显示，不使用模拟的打字延迟，所以不需要为减少动态效果做特殊处理。
- 不支持此 part 的阅读端（例如远程和移动阅读端）只显示文字，忽略回复按钮。

### 用户直接打字时

输入框始终完全可用。打字发送的消息就是普通提交：模型只看到用户的消息，看不到脚本；所有未回复的按钮组失效，脚本结束。

### 引导页中的触发

引导页（`OnboardingPage.tsx`）只有在 `shouldUseCherryAccountLogin` 为 true 时，才在欢迎步骤提供 Cherry Cloud 登录。这个值等于 `isCnEdition && ENABLE_CHERRY_ACCOUNT_LOGIN`，而该开关目前为 `false`。否则主按钮是连接 CherryIN。引导挂在 Cherry Cloud 这条路径上，在这条现有路径启用之前不会生效；本 Spec 不修改这个开关。

在 Cherry Cloud 路径上，现有流程如下：

1. 用户点击「Cherry Cloud 登录」/ "Sign in to Cherry Cloud"，并在浏览器中完成登录。
2. 会话变为 `signed-in` 后，引导页请求 `cherry_cloud.models.sync`，选出 `availableModelIds.agent` 中第一个不在 `quotaExhaustedModelIds` 里的 ID。
3. `completeWithCloudAgentModel` 保存隐私选择，把该模型分配给模型为空或为 CherryAI 默认模型的种子内置智能体，然后把 `app.onboarding.provider_setup.status` 设为 `skipped`，主窗口离开引导页。

引导只在第 3 步的种子智能体模型更新成功后开始。这需要一处最小的渲染进程改动。目前 `completeWithCloudAgentModel` 不返回任何值，并自行处理错误；而设为 `skipped` 会卸载 `OnboardingPage`，因为 `MainApp.tsx` 只在状态为 `pending` 时渲染它。因此该函数改为返回一个它内部已经知道的布尔值：隐私选择已保存、模型更新成功且 Cloud 作用域未变时为 `true`；现有的每个提前返回和 catch 中为 `false`，catch 仍显示现有的 toast。在 `true` 路径上，渲染进程在现有的状态更新之前立即发出 `ai.agent.guide.start({ scriptId: 'first-run' })`，这样该调用不依赖会被卸载的页面。成功后「工作」页打开到返回的会话。开始失败或被拒绝时只记录日志并忽略。用户在引导页看到的步骤、按钮、toast 和时序都不变。Main 只在以下条件全部满足时才开始脚本：

- 不存在 `scripted-guide:first-run` 记录。
- 是全新安装：现有的迁移状态（`readMigrationV2Status`）没有记录 `migratedFromV1: true`，且没有任何助手话题或 Agent 会话包含消息。
- Cherry Cloud 账号已登录，并且 Main 能选出引导模型（见下文）。
- Cherry Assistant 存在。用户已删除的 Cherry Assistant 不会为引导而恢复。

其他情况下引导都不会开始，也不会有任何其他变化：

- 引导页没有通过 Cherry Cloud 登录就结束：选择了「稍后设置」、「配置其他服务商」或「连接 CherryIN」。这是改动更小的选项，因此脚本没有未登录分支。
- Cherry Cloud 路径以「没有可用模型」弹窗或模型同步失败结束，两者都会进入服务商设置。
- 用户之后从其他地方登录 Cherry Cloud，例如账号菜单、设置或额度提示。只有引导页的完成才会开始引导。
- 从 v1 升级的安装和已有数据的安装，依据上面的全新安装条件。引导页状态不作为条件，因为第 3 步本身就会设为 `skipped`。

### 模型选择

引导会话固定使用自己的会话级模型 **M**，这样交接运行在账号真正可用的模型上。Main 根据最近一次 Cherry Cloud 模型同步选择 M：

1. 优先取 `defaultModelId`，即目录中的 `is_default` 模型，前提是它在 `availableModelIds.agent` 中且不在 `quotaExhaustedModelIds` 中。按 Cherry Cloud 的业务约定，`is_default` 模型是免费模型，任何已登录用户都能免费使用。
2. 否则取 `availableModelIds.agent` 中按服务端顺序第一个、同时在 `freeModelIds` 中且不在 `quotaExhaustedModelIds` 中的 ID。
3. 否则取 `availableModelIds.agent` 中第一个不在 `quotaExhaustedModelIds` 中的 ID，也就是引导页刚刚分配的模型。
4. 以上都不存在时，引导不会开始。除非额度在这期间变化，否则引导页登录成功之后不会出现这种情况。

部署：Cloud API #333 曾从 `/v1/models` 中移除 `is_default`，Cloud API #392 已恢复它。服务端团队已确认 #392 部署到生产环境。如果该标记缺失或其模型不可用，`defaultModelId` 为 `null`，按第 2、3 步选择。只有当 M 在 `freeModelIds` 中时才显示「（免费）」/ "(free)"，`is_default` 模型也一样。

### 会话生命周期与状态

- **会话。** 种子 Cherry Assistant 会话还没有消息时，引导复用它；否则在系统工作目录中新建一个。会话模型设为 M。Main 在一个写事务中创建或占用会话、写入记录并发出 N1。渲染进程在所有强制门禁关闭后打开该会话。
- **状态。** Main 保存一条 `app_state` 记录，key 为 `scripted-guide:first-run`，值为 `{ phase: 'started' | 'ended', sessionId, startedAt }`。记录归 Agent 会话领域中一个新的 Main 生命周期服务所有。它是内部状态，必须跨重启保留，丢失会让已完成的一次性流程重复，所以适合 `app_state`。不用渲染进程持久缓存，因为它可能丢失。不用 Preference，因为这不是用户设置。记录一旦存在，该安装上的引导就永远不会再次开始，删除会话或重启应用之后也是如此。
- **结束。** 用户打字、`end` 回复或没有回复的步骤（N3b、N4、N6）会把记录设为 `phase: 'ended'`。交接会等待它的模型轮次。N3 是唯一在模型轮次之后发出的步骤。只有当该轮次成功结束且没有更新的用户消息时，Main 才会发出它；否则把记录设为 `phase: 'ended'`。用户不理会引导时，记录保持 `started`，同样阻止再次开始。

### 脚本：`first-run`

脚本基于新用户引导探索中的方案 D 原型。

| ID | zh-CN | en-US | 回复 → 下一步 |
|---|---|---|---|
| N1 | 「嗨，我是 Cherry Assistant。我不只会聊天，还能替你动手做事：查资料、写文件、做网页，还能定时帮你跑任务。你最近在忙什么？选一个，我现场做给你看。」 | "Hi, I'm Cherry Assistant. I don't just chat. I can get things done for you: research, write files, build web pages, even run tasks on a schedule. What are you working on? Pick one and I'll show you." | 查资料、做汇总 / Research and summarize → N2a；做个小工具 / Build a small tool → N2b；整理会议待办 / Turn meeting notes into to-dos → N2c；我先随便看看 / Just looking around → N5 |
| N2a | 「好，我来整理今天的 AI 新闻：联网搜索，挑 5 条，每条写一句话摘要，存成 Markdown 文件。文件放在这个会话的工作目录里，做完可以在右侧文件面板打开。这次用的是 {{model}}{{free}}。」 | "OK, I'll round up today's AI news: search the web, pick 5 stories, write one sentence on each, and save a Markdown file in this session's workspace. You can open it from the file pane. I'm using {{model}}{{free}}." | 开始吧 / Start（primary）→ 交接；换一个 / Something else → N1 的回复 |
| N2b | 「好，我来做一个番茄钟网页：25 分钟专注、5 分钟休息，有开始和重置按钮。文件放在这个会话的工作目录里，做好后直接在 Cherry 里预览。这次用的是 {{model}}{{free}}。」 | "OK, I'll build a Pomodoro timer page: 25 minutes of focus, 5 minutes of rest, Start and Reset buttons. The file goes in this session's workspace, and you can preview it in Cherry. I'm using {{model}}{{free}}." | 同 N2a |
| N2c | 「好，我用一段示例会议记录来演示：整理成待办清单，标出负责人和截止时间。不用联网，也不写文件。这次用的是 {{model}}{{free}}。」 | "OK, I'll use a sample meeting note: turn it into a to-do list with owners and due dates. No web search, no files. I'm using {{model}}{{free}}." | 同 N2a |
| N3a（N2a 交接成功、未发送其他消息且定时任务插件开启） | 「做好了。想让我每天早上自动做一次吗？」 | "Done. Want me to do this automatically every morning?" | 好，每天 9 点 / Yes, every day at 9 → action：创建定时任务 → N4；不用了 / No thanks → N6 |
| N3b（N2b 或 N2c 交接成功后） | 「做好了。以后有事直接在下面告诉我就行。」 | "Done. Whenever you need something, just tell me below." | 无；脚本结束 |
| N4 | 「已经建好定时任务：每天 09:00 整理 AI 新闻。可以在左边「{{scheduledTasks}}」里随时修改或暂停。以后有事直接在下面告诉我就行。」 | "Scheduled: every day at 09:00, round up AI news. You can change or pause it anytime under {{scheduledTasks}} on the left. Whenever you need something, just tell me below." | 无；脚本结束。创建失败时，Main 发出「定时任务没有建成，你可以在「{{scheduledTasks}}」里手动创建。」/ "I couldn't create the schedule. You can add it yourself under {{scheduledTasks}}." |
| N5 | 「好的。三个常用入口：左边的「{{work}}」是我干活的地方；「{{scheduledTasks}}」可以让我按时自动跑；「{{chat}}」适合快速问答。想试的时候，直接在下面的输入框告诉我就行。」 | "Sure. Three places to know: {{work}} on the left is where I get things done; {{scheduledTasks}} runs me on a schedule; {{chat}} is for quick questions. When you want to try something, just tell me in the box below." | 那先查个资料试试 / Let's try some research → N2a；否则脚本结束 |
| N6 | 「好。以后有事直接在下面告诉我就行。」 | "OK. Whenever you need something, just tell me below." | 无；脚本结束 |

交接 prompt 是 i18n 文案，作为用户自己的消息发送：

- N2a：「帮我联网搜索今天的 AI 行业新闻，挑 5 条最重要的，每条写一句话摘要，保存成 Markdown 文件。」
- N2b：「做一个番茄钟网页：25 分钟专注、5 分钟休息，有开始和重置按钮，界面简洁好看，做好后打开预览。」
- N2c：「把下面这段会议记录整理成待办清单，标出负责人和截止时间：」后接一段固定的本地化示例记录。

这份脚本的其他规则：

- N2a 要求 M 支持 `function-call` 且网络搜索插件开启。N2b 要求 M 支持 `function-call`。N2c 不使用工具，因此两者都不需要。不满足要求的任务不会出现，所以 N1 至少总会提供 整理会议待办 / Turn meeting notes into to-dos 和 我先随便看看 / Just looking around。只有 N2a 可用时，N5 才提供 那先查个资料试试 / Let's try some research；否则 N5 没有回复，脚本结束。
- 「好，每天 9 点」由 Main 调用 `AgentJobsService.createTask` 创建一个 Cherry Assistant 定时任务，与现有 IpcApi 命令 `ai.agent.task.create` 使用同一个服务。DataApi 的 `/agents/:agentId/tasks` 路由只读。该任务每天本地时间 09:00 运行，使用 N2a 的 prompt。它不调用模型。
- `{{work}}`、`{{chat}}` 和 `{{scheduledTasks}}` 在主进程文案目录（`src/main/i18n/locales`）中有自己的 key，因为所有脚本文案都由 Main 解析，而主进程 i18n 只加载这个目录。它们在每种语言中的值都与渲染进程的界面名称（`title.work`、`title.chat` 和定时任务的名称）一致。
- 文案绝不承诺会话不会产生的行为。方案 D 原型中写了「要改文件时我会先问你」，但 Cherry Assistant 以 `permission_mode: auto` 运行。因此脚本改为说明文件放在哪里。

## 备选方案

- **引导页未登录就结束时，以未登录分支开始引导。** 这需要登录和就绪两个步骤以及对应的状态，而这些用户已经选择了其他服务商或稍后设置。不开始引导是改动更小的选项。
- **在任意地方第一次登录 Cherry Cloud 时开始引导。** 之后的登录发生在其他工作的中途，那时用户也不再是刚接触应用的新用户。
- **只按服务端顺序选择模型。** `is_default` 模型是业务约定中每个已登录用户都能免费使用的模型，所以排在第一位。该标记缺失期间，服务端顺序作为回退。
- **让 Cherry Assistant 按 prompt 生成引导。** 每次问候都消耗 token，每次结果不同，也无法保证文案，例如文件会怎样处理。
- **对话上方的临时 UI。** 刷新后消失，交接轮次缺少可见上下文，也无法在历史中找到。
- **Gen UI（`render_ui`）part。** Gen UI 按钮总是发送一条聊天消息，因此会运行模型。这些 part 还会是伪造的工具调用，而且 Gen UI 可以被关闭，或按渠道受限。
- **由渲染进程写入脚本消息。** 渲染进程可以伪造脚本标记。标记必须由 Main 拥有，就像 `locallyHandled` 一样。
- **存储 i18n key、在显示时解析。** 搜索、导出、移动端、远程和分叉等每个阅读端都需要脚本目录，还要处理已删除 key 的回退。
- **把脚本轮次发给模型，原样发送或换成固定摘要。** 两者都会在首次提交时消耗 token（固定摘要约 150 个 token），违反脚本轮次不消耗 token 的规则。原样发送还会诱导模型模仿脚本。已否决；改为让交接 prompt 本身完整独立。

## 验收标准

- AC1 — 在全新安装上，通过 Cherry Cloud 登录并找到可用 agent 模型而完成引导页后，引导开始且没有任何模型请求：Main 在一个 Cherry Assistant 会话中发出 N1，回复是 M 满足要求的那些（总有 整理会议待办 和 我先随便看看，查资料、做汇总 和 做个小工具 在要求满足时出现），「工作」页打开到该会话。(verification: unit in Main for N1 and the absent model request; renderer for opening the Work page)
- AC2 — 脚本消息以及 `next`、`action`、`end` 回复不产生运行时提交，也不产生用量或费用记录；它们在刷新后保留，署名为 Cherry Assistant，不显示模型名，也没有重新生成、编辑或分叉操作。(verification: unit)
- AC3 — 点击 `next`、`action` 或 `end` 回复会在一次写入中追加其文字作为用户消息，以及下一条脚本消息；点击 `handoff` 回复会把交接 prompt 作为普通用户消息提交，在 N3 之前不追加脚本消息；只有最新且未回复的一组可交互，过期或重复的点击不产生变化；回复位于带标签的按钮组中，可以通过 Tab、Enter 和 Space 到达和操作，新消息会被屏幕阅读器播报。(verification: renderer)
- AC4 — 交接回复或用户打字会在会话模型上开始一个真实的模型轮次，其上下文排除所有脚本行，也不包含引导添加的摘要或其他文字；未回复的按钮组随之失效。(verification: unit)
- AC5 — 引导会话的模型在 `defaultModelId` 是额度未用尽的 agent 模型时取它，否则是按服务端顺序第一个免费且额度未用尽的 agent 模型，再否则是第一个额度未用尽的 agent 模型；N2 点名该模型，只在它属于 `freeModelIds` 时显示免费标签；不满足能力或插件要求的任务不会出现。(verification: unit)
- AC6 — 以下情况引导不会开始：引导页未通过 Cherry Cloud 登录就结束、出现「没有可用模型」弹窗或模型同步失败、之后在其他地方登录、从 v1 升级的安装，以及已有消息的安装。(verification: unit)
- AC7 — `scripted-guide:first-run` 记录一旦存在，引导就永远不会再次开始，包括其会话被删除或应用重启之后。(verification: unit)
- AC8 — 只有交接轮次成功结束且没有更新的用户消息时才发出 N3a 或 N3b；只有在定时任务插件开启时才出现 N3a，接受后创建一个每天 09:00 运行、使用 N2a prompt 的 Cherry Assistant 定时任务，不调用模型，并可在「定时任务」中看到。(verification: Electron, with `ENABLE_CHERRY_ACCOUNT_LOGIN` set to `true` locally in `OnboardingPage.tsx`)
- AC9 — 所有脚本消息、回复文字和交接 prompt，包括 `{{work}}`、`{{chat}}` 和 `{{scheduledTasks}}` 三个名称，都来自主进程 i18next key，且在每种主进程语言中存在；这三个名称在每种语言中都与渲染进程的值一致；脚本代码和文案目录中不出现任何模型名或套餐名。(verification: `pnpm i18n:check` and unit)
- AC10 — 现有行为不变：引导页的步骤、按钮、toast 和开关，种子智能体模型分配，以及现有的聚光引导都表现如前；引导不涉及默认模型自动采用；现有测试无需修改即可通过，`completeWithCloudAgentModel` 唯一的新行为是返回布尔值并在成功时开始引导。(verification: unit)

## 风险

- 在 `ENABLE_CHERRY_ACCOUNT_LOGIN` 保持 `false` 期间，以及在海外版中，引导页没有 Cherry Cloud 登录，因此引导永远不会开始。
- `is_default` 规则依赖服务端按业务约定继续返回 `is_default`。Cloud API #392 已恢复它，并已确认部署到生产环境。如果它再次缺失或不可用，哪个免费模型排在前面由服务端顺序决定，目录顺序变化会改变引导使用的模型。
- 在引导页跳过登录或之后才登录的用户，永远不会看到这个引导。
- 用户打字提到所提供的选项时，例如「第二个」，模型看不到脚本，可能会反问用户指的是什么。
- 以某种语言写入的文字在应用语言改变后仍保持原语言。
