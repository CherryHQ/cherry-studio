# Agent Note: Scripted guide conversation

Status: proposed

English | [中文](2026-12-22-scripted-guide-conversation.zh.md)

## Problem

Two moments decide whether a user sees what Cherry Studio can do, and both currently end in a notice instead of an action.

- After subscribing to a Cherry Cloud plan in the external browser, the user returns to a "{{plan}} activated" toast and, when the catalog default was adopted ([cloud default model note](../../implemented/feature/2026-12-07-cloud-default-model-on-subscription.md)), a second "Default model switched to {{model}}" toast. In the China edition, while the notification center is live, a pop-up replaces the first toast. None of them let the user try the plan's models. An open proposal, PR #24424 (implementation draft #24425), takes a different approach: an activation dialog and a spotlight on the composer model button.
- A new user leaves the onboarding page on an empty Work page whose only prompt is "What would you like to do today?". Nothing shows that Cherry Assistant can act: search, write files, build a page, run on a schedule.

Both moments need the same thing: Cherry Assistant opens a conversation, offers a few concrete first tasks as buttons and then runs the chosen task for real. A model should run only when the user is ready, so the guide costs no tokens and works before any model is usable.

## Proposal

### Scope: additive only

The guide only adds to the product. Everything that already exists keeps its current behavior and is not changed by this work:

- The "{{plan}} activated" toast, the "Default model switched to {{model}}" toast from #26737 and the China notification center pop-up stay exactly as they are. The guide appears in addition to them and suppresses nothing.
- The default-model adoption from #26737 and Cherry Assistant's own model setting are unchanged. The guide sets a model only on the new session it creates.
- The product-guide skill and its rules are unchanged. The scripts comply with them as written. In particular, the copy never names a plan, and it never announces the subscription change itself, because the toast and the notification center already do.
- PR #24424 and #24425 are not modified. This Spec is an alternative approach; whether either proposal continues is left to the user.
- Existing users never see the first-run script.

### One mechanism, two scripts

A **scripted guide** is a fixed, client-defined sequence of Cherry Assistant messages with quick-reply buttons. It is posted into a dedicated Agent session on the Work page without any model request. Main owns the script definitions, their state and every write. The same mechanism serves two scripts:

1. `subscription`: posted when a paid plan becomes active. This script ships first.
2. `first-run`: posted when a fresh install leaves the onboarding page. It ships in a later layer, based on prototype D of the new-user onboarding exploration.

Each step has a message, at most four replies and one optional quiet exit. A reply does one of four things:

- `next` posts the next scripted step.
- `handoff` sends a real user message and runs the model.
- `action` performs a deterministic local operation: switch the session model, start sign-in, open settings, create a schedule or show a coachmark.
- `end` closes the script.

### Representation: persisted session messages marked as scripted

- Scripted turns are real `agent_session_message` rows in the guide session. Assistant rows carry Cherry Assistant's snapshot and no model ID, stats or cost. A chosen reply becomes a user row containing the reply's label. They survive reloads, appear in search and stay in the session after the guide ends.
- Main marks each row with a Main-only stored field, `scriptedGuide: { scriptId, stepId }`, in the same way as `locallyHandled`: Main strips the field from renderer writes, so the renderer cannot forge it. Scripted rows offer no regenerate, edit or fork actions. Delete behaves as it does for any message.
- Replies are a new `data-guide-replies` part, registered in `CherryDataPartTypes`, with `{ scriptId, stepId, replies: [{ id, label, kind, variant }] }`. Labels are stored as resolved text, so any reader can show the message.
- Main resolves the copy from main-process i18next keys in the app language at write time and stores it as ordinary text parts. Search, export, the remote and mobile readers and forks therefore need no script catalog. Changing the language later does not rewrite old messages, which matches every other message.
- Main validates a reply click through IpcApi (`ai.agent.guide.reply`). The reply must belong to the newest message on the active branch and that message must still be unanswered. Main then appends the user row and the next scripted row in one `withWriteTx`. A repeated or stale click is a no-op.

### Model context and token use

- Scripted rows never reach the model. `readSessionHistory` skips rows that carry `scriptedGuide`, as it skips locally handled input.
- On the first model submission in a guide session, Main puts one fixed English summary of at most 600 characters in their place. The summary states that a scripted guide preceded the message, which model the session uses and which options were offered. The model can then resolve "the second one" without the script being replayed verbatim.
- Hand-off prompts are self-contained, so the task does not depend on the summary.
- Posting scripted steps, clicking `next`, `action` and `end` replies and showing the coachmark start no runtime submission and record no usage.

### Quick replies: rendering and accessibility

- Replies render under the message as a wrapping row of `@cherrystudio/ui` buttons: outline, small, with a primary variant for the one recommended action. Each is a native `<button>`, so Tab, Enter and Space work, and the shared focus-visible indicator applies.
- The row is `role="group"` with an accessible name taken from the message's question. While Main applies a click, the row is `aria-busy` and its buttons are disabled.
- Only the newest unanswered group is interactive. An answered or superseded group is removed. The chosen label stays visible as the user's message.
- When the new group appears and focus was inside the previous group, focus moves to the new group's first button. Otherwise focus stays where it was. New scripted messages are announced through a polite live region.
- Scripted messages appear immediately. They use no fake typing delay, so reduced-motion needs no special handling.
- Readers without support for this part, such as the remote and mobile readers, show the text and ignore the replies.

### When the user types instead

The composer stays fully usable. A typed message is an ordinary submission: the model runs with the fixed summary as context, any open reply group becomes inert and the script ends. If no model is usable, the composer's existing no-model behavior applies.

### Script 1: `subscription` (ships first)

Model names and capabilities come from the signed-in account's live data: the active entitlement's `plan.models` that are usable for Work (`availableModelIds.agent`). Code and catalogs never contain plan or model names. Following the product-guide copy rule, no message names a plan or tier, and the session has a fixed localized title, 「试试新模型」 / "Try your new models". S1 acknowledges the default model instead of announcing the subscription, so it does not repeat the toast or the notification center. **X** is the featured model: the catalog default from `defaultModelId` when it is a plan model usable for Work; otherwise the first such model. The session model is set to X.

| ID | zh-CN | en-US | Replies → next |
|---|---|---|---|
| S1a (default adopted) | 「默认模型现在是 {{model}}，这个会话也用它。想先用它做点什么？选一个，我马上开始：」 | "Your default model is now {{model}}, and this session uses it too. Want to put it to work? Pick one and I'll start right away:" | 查资料，写一页简报 / Research and write a brief → S2a; 做一个小网页 / Build a small web page → S2b; 看看其他模型 / See other models → S3; 以后怎么换模型？ / How do I switch models later? → S4 |
| S1b (default unchanged) | 「这个会话用的是你订阅里的 {{model}}，默认模型没有变。想先用它做点什么？选一个，我马上开始：」 | "This session uses {{model}} from your subscription; your default model hasn't changed. Want to put it to work? Pick one and I'll start right away:" | Same as S1a |
| S2a | 「好，我用 {{model}} 来做：联网搜索最近一周的 AI 行业新闻，挑 5 条最重要的写成一页简报，保存为 Markdown 文件。文件放在这个会话的工作目录里，做完可以在右侧文件面板打开。」 | "OK, I'll use {{model}}: search the web for this week's AI news, pick the 5 most important stories, and save a one-page brief as a Markdown file in this session's workspace. You can open it from the file pane when it's done." | 开始吧 / Start (primary) → hand-off; 换个模型来做 / Use another model → S3; 换一个任务 / Pick another task → S1 replies |
| S2b | 「好，我用 {{model}} 来做一个番茄钟网页：25 分钟专注、5 分钟休息，有开始和重置按钮。文件放在这个会话的工作目录里，做好后可以直接在 Cherry 里预览。」 | "OK, I'll use {{model}} to build a Pomodoro timer page: 25 minutes of focus, 5 minutes of rest, with Start and Reset buttons. The file goes in this session's workspace, and you can preview it right in Cherry." | Same as S2a |
| S3 | 「你的订阅包含这些模型，点一个，这个会话就改用它：」 followed by one line per plan model: name and capability labels, with the current model marked | "Your subscription includes these models. Pick one and this session switches to it:" followed by the same list | 用 {{name}} / Use {{name}} (one per other model, at most 3) → action: switch → S3b; 先不换 / Keep {{model}} → previous step's replies |
| S3b | 「已切换为 {{model}}，输入框右下角的模型按钮也显示它了。」 | "Switched to {{model}}. The model button at the bottom right of the composer shows it too." | Pending task: 开始吧 / Start → hand-off; 换一个任务 / Pick another task. Otherwise: the S1 task replies |
| S4 | 「点输入框右下角的模型按钮（现在显示 {{model}}）就能换模型。想让以后的新对话默认用别的模型，去「{{settingsPath}}」。」 | "Use the model button at the bottom right of the composer (it shows {{model}}) to switch models. To change the default for new conversations, go to {{settingsPath}}." | 指给我看 / Show me → action: coachmark; 打开默认模型设置 / Open default model settings → action: navigate; 回到任务 / Back to tasks → S1 task replies |
| S5 (after the hand-off turn succeeds and the user has sent nothing else) | 「这次用的是 {{model}}。想看看别的模型做得怎么样？换一个再做一次就行。」 | "That was {{model}}. Curious how another model does it? Run it again with a different one." | 用 {{other}} 再做一次 / Run again with {{other}} → action: switch + hand-off with the same prompt; 不用了 / No thanks → end |

Hand-off prompts are i18n strings sent as the user's own message:

- S2a: "Search the web for this week's AI industry news, pick the 5 most important stories, write one sentence on each, and save them as a one-page Markdown brief."
- S2b: "Build a Pomodoro timer web page: 25 minutes of focus, 5 minutes of rest, with Start and Reset buttons, clean and good-looking, then open a preview."

Further rules for this script:

- A task needs `function-call` on the session model. S2a also needs the Web Search plugin. A task whose requirement fails is not offered.
- Model switches, whether from S3 or S5, go through the agent composer's own model-selection handler. The composer model button therefore reflects the change, and its existing confirmation rules apply.
- "Show me" reuses `SpotlightCoachmark` on the composer model button, following the product-guide rules: one cutout, one card and one action. The card text is 「在这里切换模型」 / "Switch models here", and its button is 「知道了」 / "Got it".
- `{{settingsPath}}` and the UI labels named in copy are interpolated from the existing renderer keys (`settings.model`, `title.work`) rather than duplicated text.

### Script 2: `first-run` (later layer)

This script follows prototype D. **M** is the model the guide session would run on: Cherry Assistant's model, if it is enabled and usable for Work, otherwise a free Cherry Cloud model that the account can use. 「（免费）」 / "(free)" is shown only when M is one of the account's free models.

| ID | zh-CN | en-US | Replies → next |
|---|---|---|---|
| N1 | 「嗨，我是 Cherry Assistant。我不只会聊天，还能替你动手做事：查资料、写文件、做网页，还能定时帮你跑任务。你最近在忙什么？选一个，我现场做给你看。」 | "Hi, I'm Cherry Assistant. I don't just chat. I can get things done for you: research, write files, build web pages, even run tasks on a schedule. What are you working on? Pick one and I'll show you." | 查资料、做汇总 / Research and summarize → N2a; 做个小工具 / Build a small tool → N2b; 整理会议待办 / Turn meeting notes into to-dos → N2c; 我先随便看看 / Just looking around → N5 |
| N2a | 「好，我来整理今天的 AI 新闻：联网搜索，挑 5 条，每条写一句话摘要，存成 Markdown 文件。文件放在这个会话的工作目录里，做完可以在右侧文件面板打开。这次用的是 {{model}}{{free}}。」 | "OK, I'll round up today's AI news: search the web, pick 5 stories, write one sentence on each, and save a Markdown file in this session's workspace. You can open it from the file pane. I'm using {{model}}{{free}}." | 开始吧 / Start (primary) → hand-off; 换一个 / Something else → N1 replies |
| N2b | 「好，我来做一个番茄钟网页：25 分钟专注、5 分钟休息，有开始和重置按钮。文件放在这个会话的工作目录里，做好后直接在 Cherry 里预览。这次用的是 {{model}}{{free}}。」 | "OK, I'll build a Pomodoro timer page: 25 minutes of focus, 5 minutes of rest, Start and Reset buttons. The file goes in this session's workspace, and you can preview it in Cherry. I'm using {{model}}{{free}}." | Same as N2a |
| N2c | 「好，我用一段示例会议记录来演示：整理成待办清单，标出负责人和截止时间。不用联网，也不写文件。这次用的是 {{model}}{{free}}。」 | "OK, I'll use a sample meeting note: turn it into a to-do list with owners and due dates. No web search, no files. I'm using {{model}}{{free}}." | Same as N2a |
| N2-signin (replaces the model sentence when no model is usable) | 「做事需要一个能用的模型。登录 Cherry 账号后就能免费体验。」 | "To get things done I need a model. Sign in to your Cherry account to try it for free." | 登录 Cherry 账号 / Sign in to Cherry (primary) → action: existing sign-in flow; 我自己配置模型 / Set up my own model → action: open model provider settings; 换一个 / Something else → N1 replies |
| N2-ready (posted when sign-in completes and M becomes usable) | 「登录好了，这次用 {{model}}{{free}}。」 | "You're signed in. I'll use {{model}}{{free}}." | 开始吧 / Start (primary) → hand-off; 换一个 / Something else |
| N3a (after a successful N2a hand-off, nothing else sent, Schedules plugin enabled) | 「做好了。想让我每天早上自动做一次吗？」 | "Done. Want me to do this automatically every morning?" | 好，每天 9 点 / Yes, every day at 9 → action: create schedule → N4; 不用了 / No thanks → N6 |
| N3b (after a successful N2b or N2c hand-off) | 「做好了。以后有事直接在下面告诉我就行。」 | "Done. Whenever you need something, just tell me below." | None; the script ends |
| N4 | 「已经建好定时任务：每天 09:00 整理 AI 新闻。可以在左边「{{scheduledTasks}}」里随时修改或暂停。以后有事直接在下面告诉我就行。」 | "Scheduled: every day at 09:00, round up AI news. You can change or pause it anytime under {{scheduledTasks}} on the left. Whenever you need something, just tell me below." | None; the script ends. If creation fails, Main posts 「定时任务没有建成，你可以在「{{scheduledTasks}}」里手动创建。」 / "I couldn't create the schedule. You can add it yourself under {{scheduledTasks}}." |
| N5 | 「好的。三个常用入口：左边的「{{work}}」是我干活的地方；「{{scheduledTasks}}」可以让我按时自动跑；「{{chat}}」适合快速问答。想试的时候，直接在下面的输入框告诉我就行。」 | "Sure. Three places to know: {{work}} on the left is where I get things done; {{scheduledTasks}} runs me on a schedule; {{chat}} is for quick questions. When you want to try something, just tell me in the box below." | 那先查个资料试试 / Let's try some research → N2a; otherwise the script ends |
| N6 | 「好。以后有事直接在下面告诉我就行。」 | "OK. Whenever you need something, just tell me below." | None; the script ends |

The hand-off prompts are the task descriptions from prototype D. The meeting note for N2c is a fixed localized sample. "Yes, every day at 9" creates one Cherry Assistant scheduled task through the existing `/agents/:agentId/tasks` path, daily at 09:00 local time, with the same prompt. It makes no model call.

Copy never promises behavior that the session does not produce. Prototype D said 「要改文件时我会先问你」 ("I'll ask before changing files"), but Cherry Assistant runs with `permission_mode: auto`. The script therefore says where files go instead.

### Triggers, state and session lifecycle

- **State.** Main stores one `app_state` record per script, key `scripted-guide:<scriptId>`, value `{ phase: 'started' | 'ended', sessionId, startedAt }`. The record is owned by a new Main lifecycle service in the Agent session domain. It is internal, must survive restarts, and losing it would repeat a completed one-time flow, so `app_state` fits. Renderer persist cache was rejected because it can be lost. Preference was rejected because this is not a user setting. A script whose record exists never starts again on that install. This holds after the session is deleted, after a restart and after signing into another account.
- **`subscription` trigger.** The existing main-window reminder observes a fresh transition to an active paid plan. Its baseline rules stay as they are: an account that is already paid at sign-in, or a plan first noticed after a restart, does not trigger the guide. Its toasts run exactly as today. In addition, once `cherry_cloud.default_model.adopt` settles, it calls `ai.agent.guide.start({ scriptId: 'subscription' })`. Main reads model facts from `CherryCloudService` instead of renderer-supplied strings. It picks S1a only when `chat.default_model_id` equals X at write time. This script applies to every user, new or existing.
- **`first-run` trigger.** The onboarding page moves `app.onboarding.provider_setup.status` from `pending` to `completed` or `skipped` in this window. Main starts the script only on a fresh install: the existing migration status (`readMigrationV2Status`) does not record `migratedFromV1: true`, and no assistant topic or agent session contains any message. Installs upgraded from v1, installs whose status was already `completed` or `skipped`, and installs with existing data never see it.
- **Session.** `subscription` always creates a new Cherry Assistant session in the system workspace, with the session model set to X and the fixed title. `first-run` reuses the seeded Cherry Assistant session while it has no messages; otherwise it creates one. Main creates the session, writes the record and posts the first step in one write transaction. A deleted Cherry Assistant is not restored for a guide; the script does not start.
- **Opening.** The renderer waits until no mandatory gate is open. `first-run` then opens its session in a Work tab. `subscription` switches to a new Work tab only when both of these hold. Otherwise it only creates the session, which appears in Cherry Assistant's session list, and the user's current view does not change.
  - The user has just returned from the payment browser: this app run opened the subscription page through `cherry_cloud.subscription.start`, and the activation is observed by the next main-window focus refresh. The guide service records the portal opening in memory, without changing that handler's behavior.
  - No open tab has a model turn in progress.
- **Unread indicator.** No existing unread indicator fits a background guide session. The session row's unread dot comes from a finished runtime stream, which scripted messages do not produce. This Spec adds no new indicator.
- **Ending.** A hand-off, a typed message or an `end` reply sets `phase: 'ended'`. S5 and N3 are the only steps posted after a model turn. Main posts them only when that turn ends successfully and no newer user message exists. Ignoring the guide leaves it `started`, which still blocks a restart.
- **Ineligible or failed start.** Main returns `{ started: false }` when the record exists, Cherry Assistant is missing or no plan model is usable for Work. Nothing else happens; the existing toasts and notifications have already run as usual.

### Interplay with #26737 and the notification center

- The "{{plan}} activated" toast, the "Default model switched to {{model}}" toast and the China notification center pop-up behave exactly as today. The guide adds a conversation and suppresses none of them.
- S1a acknowledges the default model the toast already reported. No message announces the subscription itself, so the guide does not compete with the toast or with the notification center, which the product-guide skill names as the sole announcer of subscription changes while it is live.
- The adoption is unchanged and still covers only the chat, translate and quick assistant defaults. Cherry Assistant's own model is never changed. The guide session runs on X through its own per-session model.

### Relationship to #24424

PR #24424 (`2026-11-12-subscription-activation-guide`, never on `main`) and its draft implementation #24425 propose an activation dialog plus a composer spotlight. This Spec is an alternative approach and changes neither PR. Whether either continues is left to the user. Like that proposal, this Spec routes model switches through the composer's own handler.

## Alternatives considered

- **Activation dialog plus composer spotlight (#24424 and #24425).** A separate proposal. It points users to the model button, while this Spec lets them run a task on the plan's models. Which approach to pursue is left to the user.
- **Let Cherry Assistant generate the guide from a prompt.** This spends tokens on every greeting, varies between runs and cannot run before a model is usable, so the signed-out first-run path would fail. It also cannot guarantee the copy, such as what happens to files.
- **Ephemeral UI above the conversation.** It disappears on reload, leaves the hand-off turn without visible context and cannot be found in history.
- **Gen UI (`render_ui`) parts.** A Gen UI Button always sends a chat message and therefore runs the model. The parts would also be fabricated tool calls, and Gen UI can be switched off or restricted per channel.
- **Renderer-written scripted messages.** The renderer could forge the scripted marker. Main must own the marker, as it owns `locallyHandled`.
- **Store i18n keys and resolve them at display time.** Every reader, including search, export, mobile, remote and fork, would need the script catalog and fallbacks for removed keys.
- **Send scripted turns to the model verbatim.** This costs tokens on the first submission and invites the model to imitate the script. Excluding them with no summary leaves "the second one" unresolvable. A fixed summary costs about 150 tokens once.
- **Replace the toasts or silence the notification center pop-up while the guide runs.** This changes existing behavior, which the guide must not do.
- **Reuse an existing Cherry Assistant session with history.** That mixes the guide into the user's own work.

## Acceptance criteria

- AC1 — On an install with no `subscription` guide record, a fresh transition to an active paid plan creates one Cherry Assistant session and posts S1 with the featured model from live account data and no plan name. (verification: renderer)
- AC2 — Scripted messages and `next`, `action` and `end` replies create no runtime submission and no usage or cost record, and they persist across reload with Cherry Assistant attribution, no model name and no regenerate, edit or fork action. (verification: unit)
- AC3 — Clicking a reply appends its label as a user message and the next scripted message in one write; only the newest unanswered group is interactive, a stale or repeated click changes nothing, and replies are reachable and operable by Tab, Enter and Space inside a labeled group whose new messages a screen reader announces. (verification: renderer)
- AC4 — A hand-off reply or a typed message starts a real model turn on the session model whose context excludes every scripted row and includes one fixed summary of at most 600 characters, and the open reply group becomes inert. (verification: unit)
- AC5 — S1a appears only when the chat default equals the featured model at write time, S1b otherwise; tasks whose capability or plugin requirement fails are not offered; and choosing another plan model switches the session through the agent composer's model-selection handler so that the composer model button shows it. (verification: renderer)
- AC6 — A script whose `app_state` record exists never starts again, including after its session is deleted, the app restarts or another account signs in. (verification: unit)
- AC7 — The subscription guide session opens in a newly activated Work tab only when the activation is observed by the first focus refresh after this app run opened the subscription page and no tab has a model turn in progress; otherwise the session is created without changing the active tab. (verification: renderer)
- AC8 — S5 is posted only after the hand-off turn ends successfully with no newer user message, and "Run again" switches the model through the composer handler and resends the same prompt as a new turn. (verification: renderer)
- AC9 — Leaving the onboarding page posts N1 with four replies only on a fresh install with no v1 migration and no existing messages, in the seeded Cherry Assistant session when it is empty; v1 upgrades and installs whose provider setup was already completed or skipped never see it. (verification: renderer)
- AC10 — With no usable model, choosing a task shows the sign-in branch; completing sign-in with a usable free model posts N2-ready naming it, and cancelling sign-in leaves the replies active. (verification: Electron)
- AC11 — After a successful research hand-off, N3a offers the daily run only while the Schedules plugin is enabled, and accepting it creates one daily 09:00 Cherry Assistant task with the same prompt, without a model call, visible under Scheduled Tasks. (verification: Electron)
- AC12 — Every script message, reply label, hand-off prompt and summary comes from i18next keys present in all main and renderer locales, and no plan or model name appears in script code or catalogs. (verification: docs gate)
- AC13 — Existing behavior is unchanged: the activation and default-model toasts, the China notification center pop-up, the default-model adoption and Cherry Assistant's own model behave as before a guide starts, and their existing tests pass without modification. (verification: unit)

## Risks

- A switch to the guide tab right after the user returns from paying moves the user's view. It happens only when no turn is running.
- When the guide is created in the background, it has no unread indicator; users find it only in Cherry Assistant's session list.
- Users see the existing toast or notification and then the guide conversation. This is intended, because the guide is additive.
- The fixed summary can still mislead the model about which option the user meant.
- Text written in one language stays in that language after the app language changes.
- Users who deleted Cherry Assistant, or whose plan has no model usable for Work, get only today's toasts.
