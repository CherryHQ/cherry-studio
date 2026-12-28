# Agent Note: 「工作」页的新用户开场

Status: proposed

[English](2026-12-22-new-user-scripted-guide.md) | 中文

## 问题

新用户通过登录 Cherry Cloud 完成引导页后，在「工作」页看到的是一个空会话，只有一句「今天想做点什么？」。没有任何地方说明可以把什么交给它，也没有说明怎么开始。

## 提案

### 原则

- **只处理用户自己的内容。** 引导不展示示例记录、示例数据或演示任务。
- **不往用户电脑里放任何东西。** 引导不创建文件夹、文件或定时任务。
- **用户发送之前不调用模型。** 开场是固定文字。
- **不提供依赖联网搜索的任务。** 用户的网络可能连不上搜索服务，模型没有搜到结果时可能编造。

### 开场

开场处于待显示状态时，「工作」页上空的 Cherry Assistant 会话用它代替现有的问候文字。其他智能体和「对话」页保持原有问候。

| | zh-CN | en-US |
|---|---|---|
| 文字 | 「我是 {{name}}。手头有什么要处理的，直接发给我：可以粘贴文字，也可以拖文件进来。」 | "I'm {{name}}. Send me something you're working on: paste text or drop in a file." |

`{{name}}` 是该智能体当前的名字。下面有三个按钮。每个按钮都只填写输入框，把光标放在末尾，不发送：

| 按钮 | 填入输入框的文字 |
|---|---|
| 总结一份文件 / Summarize a file | 「总结这份文件的要点：」 / "Summarize the key points of this file:" |
| 整理会议记录 / Organize meeting notes | 「把这段会议记录整理成结论和待办，没写明的负责人和时间标为「未注明」：」 / "Turn these meeting notes into decisions and to-dos. Mark any owner or date that isn't stated as \"not specified\":" |
| 修改一段文字 / Improve some writing | 「把这段文字改得更清楚、简洁，不改变原意：」 / "Make this text clearer and more concise without changing its meaning:" |

用户加上自己的文字或文件后发送，这就是一次普通提交。用户也可以不理会按钮，直接打字。引导到此结束：没有后续消息，也不提议创建定时任务。

### 机制

- 开场是空状态的一部分（`AgentChat.tsx` 中的 `ConversationGreeting`）。它不是存储的消息，所以不会进入历史、搜索、导出或模型上下文。
- 按钮使用现有的 `requestComposerPrefill`，它在替换草稿前会询问用户。在三个按钮之间切换时不应询问，因此草稿仍与引导自己的某段文字完全一致时直接替换。
- 渲染进程持久缓存中的一个条目标记开场待显示，默认关闭。引导页在 Cherry Cloud 登录完成、内置智能体已分配模型后设置它。用户在任意 Cherry Assistant 会话中发送第一条消息后，它被永久清除。丢失该条目只会恢复原有问候，所以使用可丢弃的存储就够了。
- 按钮是带标签分组中的 `@cherrystudio/ui` 原生按钮，可用 Tab 到达，用 Enter 和 Space 操作。
- 所有文案使用渲染进程的 i18next key，覆盖每种语言。

### 模型

开场不要求用户选择模型，也不显示模型。[登录采用](../../implemented/feature/2026-12-22-cloud-default-model-on-sign-in.md)已经静默地为 Cherry Assistant 配置免费的目录默认模型，其中内置智能体由 #30643 补上。本文档不更改任何模型设置。

### 出现时机

只有引导页通过 Cherry Cloud 登录结束后，开场才会出现。选择 CherryIN、其他服务商或稍后设置时，保持原有问候；之后在其他地方登录也一样。之前已完成引导页的用户永远不会看到它。

引导页中的 Cherry Cloud 登录目前是 `onboarding-login` 实验（#28399）的实验组。该实验衡量激活，只给其中一组显示开场会改变结果。因此开场在实验结束后再上线。

## 备选方案

- **多步脚本化对话**（本文档的早期版本）：存储的脚本消息、快捷回复、交接 prompt 和每日任务。为了运行演示任务，它需要消息标记、新的 part 类型、一个 Main 服务和持久状态。
- **演示任务：AI 新闻汇总、番茄钟网页、示例会议记录、示例销售数据。** 新闻依赖能连上的搜索服务，而且可能是编造的。网页的外观取决于模型。示例内容对用户没有用处。
- **整理一个示例文件夹。** 它会在用户电脑里放入用户没有要求的文件。
- **点击按钮后立即发送。** 没有用户的内容，就没有可处理的东西。
- **提议每天重复执行任务。** 它会创建用户没有要求的东西。

## 验收标准

- AC1 — 引导页通过 Cherry Cloud 登录结束后，空的 Cherry Assistant 会话显示开场和三个按钮，没有模型请求，也没有存储消息。(verification: renderer)
- AC2 — 每个按钮把对应文字填入输入框，焦点在末尾，不发送；切换按钮时，未改动的引导文字直接被替换而不询问，用户编辑过的草稿只有在确认后才被替换。(verification: renderer)
- AC3 — 在 Cherry Assistant 会话中发送第一条消息后开场结束，重启后也不再出现。(verification: renderer)
- AC4 — 对于其他智能体、「对话」页、以其他方式结束引导页，以及在引导页以外登录，开场都不出现。(verification: renderer)
- AC5 — 引导不创建文件、文件夹或定时任务，文案中没有示例内容、模型名或套餐名。(verification: renderer)
- AC6 — 使用线上的 `is_default` 模型，在中国大陆网络且不使用代理的情况下，每个按钮用真实的用户文件和文字运行 10 次；每次回复都不超出原文内容，在对话中回答，且不创建文件。有一次不合格的按钮，在发布前重做或移除。(verification: Electron)

## 风险

- 手头没有内容的用户可能看完开场就离开。相比展示示例内容，接受这一点。
- 用户可能不加内容就发送预填文字。模型会请用户补充，这会消耗一次免费请求。
- 开场要等 `onboarding-login` 实验结束。如果引导页最终不保留 Cherry Cloud 登录，就没有任何入口会触发它。
