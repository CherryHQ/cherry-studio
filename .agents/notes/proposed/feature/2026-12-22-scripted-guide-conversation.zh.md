# Agent Note: 脚本化引导对话

Status: proposed

[English](2026-12-22-scripted-guide-conversation.md) | 中文

## 问题

有两个时刻决定用户能不能看到 Cherry Studio 能做什么，目前两者都以一条通知收尾，而不是让用户动手。

- 用户在外部浏览器订阅 Cherry Cloud 套餐后回到应用，看到「{{plan}} 已生效」toast；如果自动采用了目录默认模型（[云端默认模型 note](../../implemented/feature/2026-12-07-cloud-default-model-on-subscription.md)），还会再弹一条「默认模型已切换为 {{model}}」toast。国内版通知中心在线时，第一条 toast 由通知中心弹窗代替。这些提示都不能让用户试用套餐模型。另有一个未合并的提案 PR #24424（实现草稿 #24425）采用不同的方式：开通弹窗，加上一个指向输入框模型按钮的聚光引导。
- 新用户离开引导页后，看到的是一个空的「工作」页，唯一的提示是「今天想做点什么？」。没有任何地方说明 Cherry Assistant 能动手做事：查资料、写文件、做网页、定时运行。

两个时刻需要的是同一件事：Cherry Assistant 打开一个会话，用按钮给出几个具体的首个任务，然后真正执行用户选中的任务。只有在用户准备好时才调用模型，这样引导本身不消耗 token，在还没有可用模型时也能运行。

## 提案

### 范围：只做加法

引导只在产品中新增内容。已有的一切保持现有行为，不因这项工作改变：

- 「{{plan}} 已生效」toast、#26737 的「默认模型已切换为 {{model}}」toast 和国内版通知中心弹窗都完全保持原样。引导是在它们之外额外出现的，不抑制任何提示。
- #26737 的自动采用默认模型逻辑和 Cherry Assistant 自己的模型设置都不变。引导只给它新建的会话设置模型。
- product-guide skill 及其规则不变，脚本按现有规则编写。特别是，文案从不提套餐名，也不自己宣布订阅变化，因为 toast 和通知中心已经宣布过。
- PR #24424 和 #24425 不做任何修改。本 Spec 是另一种方案，两者是否继续由用户决定。
- 已有用户永远不会看到首次启动脚本。

### 一套机制，两份脚本

**脚本化引导**是一段由客户端写定的 Cherry Assistant 消息序列，消息下方带快捷回复按钮。它被写入「工作」页上一个专门的 Agent 会话，不发起任何模型请求。脚本定义、状态和所有写入都由 Main 负责。同一机制服务两份脚本：

1. `subscription`：付费套餐生效时发出。这份脚本先上线。
2. `first-run`：全新安装离开引导页时发出。它在之后的层中上线，基于新用户引导探索中的方案 D 原型。

每一步包含一条消息、最多四个回复和一个可选的低调退出项。一个回复做以下四种事之一：

- `next` 发出下一步脚本。
- `handoff` 发送一条真实的用户消息并运行模型。
- `action` 执行确定性的本地操作：切换会话模型、发起登录、打开设置、创建定时任务或显示引导浮层。
- `end` 结束脚本。

### 表示方式：持久化的会话消息，带脚本标记

- 脚本轮次是引导会话中真实的 `agent_session_message` 行。助手行带 Cherry Assistant 的快照，没有模型 ID、统计或费用。用户选中的回复成为一条用户行，内容是回复的文字。这些行在刷新后保留，可以被搜索，引导结束后仍留在会话里。
- Main 给每行加一个仅 Main 可写的存储字段 `scriptedGuide: { scriptId, stepId }`，做法与 `locallyHandled` 相同：Main 会从渲染进程的写入中剥离该字段，因此渲染进程无法伪造它。脚本行不提供重新生成、编辑或分叉操作。删除与普通消息相同。
- 回复是新的 `data-guide-replies` part，登记在 `CherryDataPartTypes` 中，内容为 `{ scriptId, stepId, replies: [{ id, label, kind, variant }] }`。文字以解析后的文本存储，因此任何阅读端都能显示这条消息。
- Main 在写入时按当时的应用语言，从主进程 i18next key 解析文案，并存成普通文本 part。搜索、导出、远程与移动阅读端以及分叉因此都不需要脚本目录。之后切换语言不会改写旧消息，这与所有其他消息一致。
- Main 通过 IpcApi（`ai.agent.guide.reply`）校验回复点击。该回复必须属于当前分支上最新的消息，且这条消息尚未被回复。随后 Main 在一个 `withWriteTx` 中追加用户行和下一条脚本行。重复或过期的点击不产生任何效果。

### 模型上下文与 token 消耗

- 脚本行永远不会进入模型上下文。`readSessionHistory` 会跳过带 `scriptedGuide` 的行，就像跳过本地处理的输入一样。
- 在引导会话中第一次向模型提交时，Main 用一段固定的英文摘要代替这些行，长度不超过 600 个字符。摘要说明此前有一段脚本化引导、本会话使用哪个模型，以及曾提供哪些选项。这样模型能理解「第二个」之类的指代，而不用逐字重放脚本。
- 交接 prompt 本身完整独立，因此任务不依赖这段摘要。
- 发出脚本步骤、点击 `next`、`action` 和 `end` 回复以及显示引导浮层，都不会发起运行时提交，也不会记录用量。

### 快捷回复：渲染与无障碍

- 回复显示在消息下方，是一行可换行的 `@cherrystudio/ui` 按钮：描边、小尺寸，唯一推荐的操作使用 primary 样式。每个按钮都是原生 `<button>`，所以 Tab、Enter 和 Space 都可用，并使用共享的 focus-visible 指示。
- 这一行是 `role="group"`，无障碍名称取自消息中的提问。Main 处理点击期间，这一行为 `aria-busy`，按钮禁用。
- 只有最新且未回复的一组可以交互。已回复或已被取代的组会被移除。选中的文字作为用户消息保留在对话中。
- 新的一组出现时，如果焦点原本在上一组内，焦点移到新组的第一个按钮；否则焦点保持不动。新的脚本消息通过 polite live region 播报。
- 脚本消息立即显示，不使用模拟的打字延迟，所以不需要为减少动态效果做特殊处理。
- 不支持此 part 的阅读端（例如远程和移动阅读端）只显示文字，忽略回复按钮。

### 用户直接打字时

输入框始终完全可用。打字发送的消息就是普通提交：模型以固定摘要作为上下文运行，所有未回复的按钮组失效，脚本结束。如果没有可用模型，则沿用输入框现有的无模型处理。

### 脚本 1：`subscription`（先上线）

模型名和能力来自已登录账号的实时数据：有效权益中可用于「工作」的 `plan.models`（`availableModelIds.agent`）。代码和文案目录中不出现任何套餐名或模型名。按照 product-guide 的文案规则，任何消息都不提套餐名或档位，会话使用固定的本地化标题「试试新模型」/ "Try your new models"。S1 只确认默认模型，不宣布订阅本身，因此不会与 toast 或通知中心重复。**X** 是主推模型：`defaultModelId` 给出的目录默认模型如果是可用于「工作」的套餐模型，就用它；否则用第一个这样的模型。会话模型设为 X。

| ID | zh-CN | en-US | 回复 → 下一步 |
|---|---|---|---|
| S1a（已采用默认模型） | 「默认模型现在是 {{model}}，这个会话也用它。想先用它做点什么？选一个，我马上开始：」 | "Your default model is now {{model}}, and this session uses it too. Want to put it to work? Pick one and I'll start right away:" | 查资料，写一页简报 / Research and write a brief → S2a；做一个小网页 / Build a small web page → S2b；看看其他模型 / See other models → S3；以后怎么换模型？ / How do I switch models later? → S4 |
| S1b（默认模型未变） | 「这个会话用的是你订阅里的 {{model}}，默认模型没有变。想先用它做点什么？选一个，我马上开始：」 | "This session uses {{model}} from your subscription; your default model hasn't changed. Want to put it to work? Pick one and I'll start right away:" | 同 S1a |
| S2a | 「好，我用 {{model}} 来做：联网搜索最近一周的 AI 行业新闻，挑 5 条最重要的写成一页简报，保存为 Markdown 文件。文件放在这个会话的工作目录里，做完可以在右侧文件面板打开。」 | "OK, I'll use {{model}}: search the web for this week's AI news, pick the 5 most important stories, and save a one-page brief as a Markdown file in this session's workspace. You can open it from the file pane when it's done." | 开始吧 / Start（primary）→ 交接；换个模型来做 / Use another model → S3；换一个任务 / Pick another task → S1 的回复 |
| S2b | 「好，我用 {{model}} 来做一个番茄钟网页：25 分钟专注、5 分钟休息，有开始和重置按钮。文件放在这个会话的工作目录里，做好后可以直接在 Cherry 里预览。」 | "OK, I'll use {{model}} to build a Pomodoro timer page: 25 minutes of focus, 5 minutes of rest, with Start and Reset buttons. The file goes in this session's workspace, and you can preview it right in Cherry." | 同 S2a |
| S3 | 「你的订阅包含这些模型，点一个，这个会话就改用它：」后接每个套餐模型一行：名称和能力标签，并标出当前模型 | "Your subscription includes these models. Pick one and this session switches to it:" followed by the same list | 用 {{name}} / Use {{name}}（每个其他模型一个，最多 3 个）→ action：切换 → S3b；先不换 / Keep {{model}} → 上一步的回复 |
| S3b | 「已切换为 {{model}}，输入框右下角的模型按钮也显示它了。」 | "Switched to {{model}}. The model button at the bottom right of the composer shows it too." | 有待执行的任务时：开始吧 / Start → 交接；换一个任务 / Pick another task。否则：S1 的任务回复 |
| S4 | 「点输入框右下角的模型按钮（现在显示 {{model}}）就能换模型。想让以后的新对话默认用别的模型，去「{{settingsPath}}」。」 | "Use the model button at the bottom right of the composer (it shows {{model}}) to switch models. To change the default for new conversations, go to {{settingsPath}}." | 指给我看 / Show me → action：引导浮层；打开默认模型设置 / Open default model settings → action：跳转；回到任务 / Back to tasks → S1 的任务回复 |
| S5（交接轮次成功结束，且用户未发送其他消息） | 「这次用的是 {{model}}。想看看别的模型做得怎么样？换一个再做一次就行。」 | "That was {{model}}. Curious how another model does it? Run it again with a different one." | 用 {{other}} 再做一次 / Run again with {{other}} → action：切换 + 用同一 prompt 交接；不用了 / No thanks → 结束 |

交接 prompt 是 i18n 文案，作为用户自己的消息发送：

- S2a：「联网搜索最近一周的 AI 行业新闻，挑 5 条最重要的，每条写一句话摘要，整理成一页简报，保存为 Markdown 文件。」
- S2b：「做一个番茄钟网页：25 分钟专注、5 分钟休息，有开始和重置按钮，界面简洁好看，做好后打开预览。」

这份脚本的其他规则：

- 任务要求会话模型支持 `function-call`，S2a 还要求网络搜索插件开启。不满足要求的任务不会出现。
- 无论来自 S3 还是 S5，模型切换都经过 Agent 输入框自己的模型选择处理函数。输入框的模型按钮因此会同步显示，并沿用现有的确认规则。
- 「指给我看」复用 `SpotlightCoachmark`，锚定在输入框模型按钮上，遵循 product-guide 规则：一个镂空、一张卡片、一个操作。卡片文字为「在这里切换模型」/ "Switch models here"，按钮为「知道了」/ "Got it"。
- `{{settingsPath}}` 以及文案中提到的界面名称，都从现有的渲染进程 key（`settings.model`、`title.work`）插值，不重复写死文字。

### 脚本 2：`first-run`（之后的层）

这份脚本沿用方案 D 原型。**M** 是引导会话将要使用的模型：Cherry Assistant 的模型如果已启用且可用于「工作」，就用它；否则用账号可用的免费 Cherry Cloud 模型。只有当 M 是账号的免费模型时，才显示「（免费）」/ "(free)"。

| ID | zh-CN | en-US | 回复 → 下一步 |
|---|---|---|---|
| N1 | 「嗨，我是 Cherry Assistant。我不只会聊天，还能替你动手做事：查资料、写文件、做网页，还能定时帮你跑任务。你最近在忙什么？选一个，我现场做给你看。」 | "Hi, I'm Cherry Assistant. I don't just chat. I can get things done for you: research, write files, build web pages, even run tasks on a schedule. What are you working on? Pick one and I'll show you." | 查资料、做汇总 / Research and summarize → N2a；做个小工具 / Build a small tool → N2b；整理会议待办 / Turn meeting notes into to-dos → N2c；我先随便看看 / Just looking around → N5 |
| N2a | 「好，我来整理今天的 AI 新闻：联网搜索，挑 5 条，每条写一句话摘要，存成 Markdown 文件。文件放在这个会话的工作目录里，做完可以在右侧文件面板打开。这次用的是 {{model}}{{free}}。」 | "OK, I'll round up today's AI news: search the web, pick 5 stories, write one sentence on each, and save a Markdown file in this session's workspace. You can open it from the file pane. I'm using {{model}}{{free}}." | 开始吧 / Start（primary）→ 交接；换一个 / Something else → N1 的回复 |
| N2b | 「好，我来做一个番茄钟网页：25 分钟专注、5 分钟休息，有开始和重置按钮。文件放在这个会话的工作目录里，做好后直接在 Cherry 里预览。这次用的是 {{model}}{{free}}。」 | "OK, I'll build a Pomodoro timer page: 25 minutes of focus, 5 minutes of rest, Start and Reset buttons. The file goes in this session's workspace, and you can preview it in Cherry. I'm using {{model}}{{free}}." | 同 N2a |
| N2c | 「好，我用一段示例会议记录来演示：整理成待办清单，标出负责人和截止时间。不用联网，也不写文件。这次用的是 {{model}}{{free}}。」 | "OK, I'll use a sample meeting note: turn it into a to-do list with owners and due dates. No web search, no files. I'm using {{model}}{{free}}." | 同 N2a |
| N2-signin（没有可用模型时代替模型那句话） | 「做事需要一个能用的模型。登录 Cherry 账号后就能免费体验。」 | "To get things done I need a model. Sign in to your Cherry account to try it for free." | 登录 Cherry 账号 / Sign in to Cherry（primary）→ action：现有登录流程；我自己配置模型 / Set up my own model → action：打开模型服务设置；换一个 / Something else → N1 的回复 |
| N2-ready（登录完成且 M 变为可用时发出） | 「登录好了，这次用 {{model}}{{free}}。」 | "You're signed in. I'll use {{model}}{{free}}." | 开始吧 / Start（primary）→ 交接；换一个 / Something else |
| N3a（N2a 交接成功、未发送其他消息且定时任务插件开启） | 「做好了。想让我每天早上自动做一次吗？」 | "Done. Want me to do this automatically every morning?" | 好，每天 9 点 / Yes, every day at 9 → action：创建定时任务 → N4；不用了 / No thanks → N6 |
| N3b（N2b 或 N2c 交接成功后） | 「做好了。以后有事直接在下面告诉我就行。」 | "Done. Whenever you need something, just tell me below." | 无；脚本结束 |
| N4 | 「已经建好定时任务：每天 09:00 整理 AI 新闻。可以在左边「{{scheduledTasks}}」里随时修改或暂停。以后有事直接在下面告诉我就行。」 | "Scheduled: every day at 09:00, round up AI news. You can change or pause it anytime under {{scheduledTasks}} on the left. Whenever you need something, just tell me below." | 无；脚本结束。创建失败时，Main 发出「定时任务没有建成，你可以在「{{scheduledTasks}}」里手动创建。」/ "I couldn't create the schedule. You can add it yourself under {{scheduledTasks}}." |
| N5 | 「好的。三个常用入口：左边的「{{work}}」是我干活的地方；「{{scheduledTasks}}」可以让我按时自动跑；「{{chat}}」适合快速问答。想试的时候，直接在下面的输入框告诉我就行。」 | "Sure. Three places to know: {{work}} on the left is where I get things done; {{scheduledTasks}} runs me on a schedule; {{chat}} is for quick questions. When you want to try something, just tell me in the box below." | 那先查个资料试试 / Let's try some research → N2a；否则脚本结束 |
| N6 | 「好。以后有事直接在下面告诉我就行。」 | "OK. Whenever you need something, just tell me below." | 无；脚本结束 |

交接 prompt 使用方案 D 原型中的任务描述。N2c 的会议记录是一段固定的本地化示例。「好，每天 9 点」通过现有的 `/agents/:agentId/tasks` 路径创建一个 Cherry Assistant 定时任务，每天本地时间 09:00 运行，使用同一 prompt。它不调用模型。

文案绝不承诺会话不会产生的行为。方案 D 原型中写了「要改文件时我会先问你」，但 Cherry Assistant 以 `permission_mode: auto` 运行。因此脚本改为说明文件放在哪里。

### 触发、状态与会话生命周期

- **状态。** Main 为每份脚本保存一条 `app_state` 记录，key 为 `scripted-guide:<scriptId>`，值为 `{ phase: 'started' | 'ended', sessionId, startedAt }`。记录归 Agent 会话领域中一个新的 Main 生命周期服务所有。它是内部状态，必须跨重启保留，丢失会让已完成的一次性流程重复，所以适合 `app_state`。不用渲染进程持久缓存，因为它可能丢失。不用 Preference，因为这不是用户设置。记录存在的脚本在该安装上永远不会再次开始。删除会话、重启应用或登录其他账号之后也是如此。
- **`subscription` 触发。** 现有的主窗口提醒逻辑观察到「新变为有效的付费套餐」。它的基线规则保持不变：登录时就已是付费账号，或重启后才发现的套餐，都不会触发引导。它的 toast 完全照常显示。此外，在 `cherry_cloud.default_model.adopt` 完成后，它会调用 `ai.agent.guide.start({ scriptId: 'subscription' })`。Main 从 `CherryCloudService` 读取模型数据，而不是使用渲染进程传来的字符串。只有在写入时 `chat.default_model_id` 等于 X，才选用 S1a。这份脚本适用于所有用户，无论新老。
- **`first-run` 触发。** 引导页在本窗口中把 `app.onboarding.provider_setup.status` 从 `pending` 改为 `completed` 或 `skipped`。Main 只在全新安装上开始这份脚本：现有的迁移状态（`readMigrationV2Status`）没有记录 `migratedFromV1: true`，且没有任何助手话题或 Agent 会话包含消息。从 v1 升级的安装、状态已经是 `completed` 或 `skipped` 的安装，以及已有数据的安装，永远不会看到它。
- **会话。** `subscription` 总是在系统工作目录中新建一个 Cherry Assistant 会话，会话模型设为 X，使用固定标题。`first-run` 在种子 Cherry Assistant 会话还没有消息时复用它，否则新建。Main 在一个写事务中创建会话、写入记录并发出第一步。用户已删除的 Cherry Assistant 不会为引导而恢复，脚本不会开始。
- **打开。** 渲染进程等到没有强制门禁打开。随后 `first-run` 把会话打开到一个「工作」标签页中。`subscription` 只在以下两个条件都满足时才切换到一个新的「工作」标签页。否则只创建会话，会话出现在 Cherry Assistant 的会话列表中，用户当前的视图不变。
  - 用户刚从付款浏览器返回：本次运行中通过 `cherry_cloud.subscription.start` 打开过订阅页面，且这次开通是由之后的第一次主窗口聚焦刷新观察到的。引导服务在内存中记录订阅页面曾被打开，不改变该处理函数的行为。
  - 没有任何已打开的标签页有正在进行的模型轮次。
- **未读标记。** 现有的未读标记都不适用于后台创建的引导会话。会话行的未读圆点来自已完成的运行时流，而脚本消息不会产生这种流。本 Spec 不新增任何标记。
- **结束。** 交接、用户打字或 `end` 回复会把记录设为 `phase: 'ended'`。S5 和 N3 是仅有的在模型轮次之后发出的步骤。只有当该轮次成功结束且没有更新的用户消息时，Main 才会发出它们。用户不理会引导时，记录保持 `started`，同样阻止再次开始。
- **不符合条件或启动失败。** 当记录已存在、Cherry Assistant 不存在或没有可用于「工作」的套餐模型时，Main 返回 `{ started: false }`。不会发生其他事情；现有的 toast 和通知已经照常出现。

### 与 #26737 和通知中心的关系

- 「{{plan}} 已生效」toast、「默认模型已切换为 {{model}}」toast 和国内版通知中心弹窗都与现在完全相同。引导只是新增一段对话，不抑制其中任何一个。
- S1a 确认 toast 已经报告过的默认模型。没有任何消息宣布订阅本身，因此引导不会与 toast 竞争，也不会与通知中心竞争；product-guide skill 规定，通知中心在线时由它单独宣布订阅变化。
- 自动采用逻辑不变，仍然只覆盖对话、翻译和快捷助手的默认模型。Cherry Assistant 自己的模型永远不会被修改。引导会话通过它自己的会话级模型运行在 X 上。

### 与 #24424 的关系

PR #24424（`2026-11-12-subscription-activation-guide`，从未进入 `main`）及其实现草稿 #24425 提出开通弹窗加输入框聚光引导。本 Spec 是另一种方案，不修改这两个 PR。两者是否继续由用户决定。与该提案一样，本 Spec 通过输入框自己的处理函数切换模型。

## 备选方案

- **开通弹窗加输入框聚光引导（#24424 和 #24425）。** 这是一个独立的提案。它把用户引向模型按钮，而本 Spec 让用户直接用套餐模型运行一个任务。采用哪种方案由用户决定。
- **让 Cherry Assistant 按 prompt 生成引导。** 每次问候都消耗 token，每次结果不同，而且在有可用模型之前无法运行，所以未登录的首次启动路径会失败。它也无法保证文案，例如文件会怎样处理。
- **对话上方的临时 UI。** 刷新后消失，交接轮次缺少可见上下文，也无法在历史中找到。
- **Gen UI（`render_ui`）part。** Gen UI 按钮总是发送一条聊天消息，因此会运行模型。这些 part 还会是伪造的工具调用，而且 Gen UI 可以被关闭，或按渠道受限。
- **由渲染进程写入脚本消息。** 渲染进程可以伪造脚本标记。标记必须由 Main 拥有，就像 `locallyHandled` 一样。
- **存储 i18n key、在显示时解析。** 搜索、导出、移动端、远程和分叉等每个阅读端都需要脚本目录，还要处理已删除 key 的回退。
- **把脚本轮次原样发给模型。** 首次提交时消耗 token，还会诱导模型模仿脚本。完全排除又不给摘要，则「第二个」这样的指代无法理解。固定摘要只在一次提交中花费约 150 个 token。
- **引导运行时替换 toast，或让通知中心不弹窗。** 这会改变现有行为，而引导不能这样做。
- **复用已有历史的 Cherry Assistant 会话。** 这会把引导混进用户自己的工作中。

## 验收标准

- AC1 — 在没有 `subscription` 引导记录的安装上，新变为有效的付费套餐会创建一个 Cherry Assistant 会话，并发出使用实时账号数据中主推模型、且不含套餐名的 S1。(verification: renderer)
- AC2 — 脚本消息以及 `next`、`action`、`end` 回复不产生运行时提交，也不产生用量或费用记录；它们在刷新后保留，署名为 Cherry Assistant，不显示模型名，也没有重新生成、编辑或分叉操作。(verification: unit)
- AC3 — 点击回复会在一次写入中追加其文字作为用户消息，以及下一条脚本消息；只有最新且未回复的一组可交互，过期或重复的点击不产生变化；回复位于带标签的按钮组中，可以通过 Tab、Enter 和 Space 到达和操作，新消息会被屏幕阅读器播报。(verification: renderer)
- AC4 — 交接回复或用户打字会在会话模型上开始一个真实的模型轮次，其上下文排除所有脚本行，并包含一段不超过 600 个字符的固定摘要；未回复的按钮组随之失效。(verification: unit)
- AC5 — 只有写入时对话默认模型等于主推模型才出现 S1a，否则出现 S1b；不满足能力或插件要求的任务不会出现；选择另一个套餐模型会通过 Agent 输入框的模型选择处理函数切换会话，使输入框模型按钮显示该模型。(verification: renderer)
- AC6 — `app_state` 记录已存在的脚本永远不会再次开始，包括其会话被删除、应用重启或其他账号登录之后。(verification: unit)
- AC7 — 只有当这次开通由本次运行打开订阅页面后的第一次聚焦刷新观察到，且没有标签页有正在进行的模型轮次时，订阅引导会话才会在一个新激活的「工作」标签页中打开；否则只创建会话，不改变当前活动的标签页。(verification: renderer)
- AC8 — 只有交接轮次成功结束且没有更新的用户消息时才发出 S5；「再做一次」通过输入框处理函数切换模型，并以新轮次重新发送同一 prompt。(verification: renderer)
- AC9 — 只有在没有 v1 迁移、也没有已有消息的全新安装上，离开引导页才会发出带四个回复的 N1，并在种子 Cherry Assistant 会话为空时写入其中；v1 升级用户以及引导页设置已完成或已跳过的安装永远不会看到它。(verification: renderer)
- AC10 — 没有可用模型时，选择任务会显示登录分支；登录完成且免费模型可用时，发出点名该模型的 N2-ready；取消登录则回复保持可用。(verification: Electron)
- AC11 — 查资料任务交接成功后，只有在定时任务插件开启时 N3a 才提供每日运行；接受后创建一个每天 09:00 运行、使用同一 prompt 的 Cherry Assistant 定时任务，不调用模型，并可在「定时任务」中看到。(verification: Electron)
- AC12 — 所有脚本消息、回复文字、交接 prompt 和摘要都来自 i18next key，且在所有主进程和渲染进程语言中存在；脚本代码和文案目录中不出现任何套餐名或模型名。(verification: docs gate)
- AC13 — 现有行为不变：开通 toast、默认模型 toast、国内版通知中心弹窗、默认模型自动采用以及 Cherry Assistant 自己的模型，在引导开始前后表现一致，且它们的现有测试无需修改即可通过。(verification: unit)

## 风险

- 用户付款回来后立即切换到引导标签页，会改变用户当前的视图。这只在没有轮次运行时发生。
- 在后台创建的引导会话没有未读标记，用户只能在 Cherry Assistant 的会话列表中找到它。
- 用户会先看到现有的 toast 或通知，再看到引导对话。这是有意为之，因为引导只做加法。
- 固定摘要仍可能让模型误解用户指的是哪个选项。
- 以某种语言写入的文字在应用语言改变后仍保持原语言。
- 删除了 Cherry Assistant 的用户，或套餐中没有可用于「工作」的模型的用户，只会看到现有的 toast。
