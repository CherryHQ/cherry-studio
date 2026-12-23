# Agent Note: New-user scripted guide conversation

Status: proposed

English | [中文](2026-12-22-new-user-scripted-guide.zh.md)

## Problem

A new user who finishes onboarding by signing in to Cherry Cloud lands on an empty Work page whose only prompt is "What would you like to do today?". Nothing shows that Cherry Assistant can act: search, write files, build a page, run on a schedule. The user has just signed in and already has a usable model, but no first task to try it on.

Cherry Assistant should open a conversation, offer a few concrete first tasks as buttons and then run the chosen task for real. A model should run only when the user is ready, so the guide itself costs no tokens.

## Proposal

### Scope: additive only

The guide only adds to the product. Everything that already exists keeps its current behavior and is not changed by this work:

- Onboarding behavior is unchanged: its steps, buttons and toasts, the `ENABLE_CHERRY_ACCOUNT_LOGIN` flag and the seeded-agent model assignment. The only code change there is that `completeWithCloudAgentModel` resolves a success boolean and starts the guide on success (see the trigger section).
- The guide does not touch default-model adoption, the activation toast or the China notification center. #29767 moves default-model adoption to sign-in and makes it silent, and #29780 makes plan activation silently adopt Auto; both remove the #26737 default-model toast. The guide neither depends on nor changes that work.
- Cherry Assistant's own model setting is not changed by the guide. The guide sets a model only on its own session.
- The existing spotlight guides (`MAIN_WINDOW_ONBOARDING_GUIDES`) and the product-guide skill are unchanged. The script complies with the skill as written: it names no plan and states no names or numbers that are not in live data.
- PR #24424 and #24425 are not modified. Whether they continue is left to the user.
- Existing users, including installs upgraded from v1, never see the guide.

### Mechanism

A **scripted guide** is a fixed, client-defined sequence of Cherry Assistant messages with quick-reply buttons. It is posted into an Agent session on the Work page without any model request. Main owns the script definition, its state and every write. Each step has a message and at most four replies. A reply does one of four things:

- `next` posts the next scripted step.
- `handoff` sends the step's hand-off prompt as a real user message and runs the model.
- `action` performs a deterministic local operation, such as creating a schedule.
- `end` closes the script.

The mechanism is written so that another script could reuse it later, but this Spec defines only the new-user script.

### Representation: persisted session messages marked as scripted

- Scripted turns are real `agent_session_message` rows in the guide session. Assistant rows carry Cherry Assistant's snapshot and no model ID, stats or cost. A chosen `next`, `action` or `end` reply becomes a user row containing the reply's label. A `handoff` reply becomes the user row of an ordinary submission containing the hand-off prompt. They survive reloads, appear in search and stay in the session after the guide ends.
- Main marks each row with a Main-only stored field, `scriptedGuide: { scriptId, stepId }`, in the same way as `locallyHandled`: Main strips the field from renderer writes, so the renderer cannot forge it. Scripted rows offer no regenerate, edit or fork actions. Delete behaves as it does for any message.
- Replies are a new `data-guide-replies` part, registered in `CherryDataPartTypes`, with `{ scriptId, stepId, replies: [{ id, label, kind, variant }] }`. Labels are stored as resolved text, so any reader can show the message.
- Main resolves the copy from main-process i18next keys in the app language at write time and stores it as ordinary text parts. Search, export, the remote and mobile readers and forks therefore need no script catalog. Changing the language later does not rewrite old messages, which matches every other message.
- Main validates a reply click through IpcApi (`ai.agent.guide.reply`). The reply must belong to the newest message on the active branch and that message must still be unanswered. For `next`, `action` and `end`, Main then appends the user row and the next scripted row in one `withWriteTx`. For `handoff`, Main closes the reply group and submits the hand-off prompt through the same Agent session runtime path as a composer submission; no scripted row follows until N3. A repeated or stale click is a no-op.

### Model context and token use

- Scripted rows never reach the model. `readSessionHistory` skips rows that carry `scriptedGuide`, as it skips locally handled input.
- No summary or other text takes their place, so the guide adds no tokens to any model request.
- Hand-off prompts are self-contained, so the task needs no context from the script.
- Posting scripted steps and clicking `next`, `action` and `end` replies start no runtime submission and record no usage.

### Quick replies: rendering and accessibility

- Replies render under the message as a wrapping row of `@cherrystudio/ui` buttons: outline, small, with a primary variant for the one recommended action. Each is a native `<button>`, so Tab, Enter and Space work, and the shared focus-visible indicator applies.
- The row is `role="group"` with an accessible name taken from the message's question. While Main applies a click, the row is `aria-busy` and its buttons are disabled.
- Only the newest unanswered group is interactive. An answered or superseded group is removed. The chosen label stays visible as the user's message.
- When the new group appears and focus was inside the previous group, focus moves to the new group's first button. Otherwise focus stays where it was. New scripted messages are announced through a polite live region.
- Scripted messages appear immediately. They use no fake typing delay, so reduced-motion needs no special handling.
- Readers without support for this part, such as the remote and mobile readers, show the text and ignore the replies.

### When the user types instead

The composer stays fully usable. A typed message is an ordinary submission: the model sees the user's message without the script, any open reply group becomes inert and the script ends.

### Trigger in onboarding

The onboarding page (`OnboardingPage.tsx`) offers Cherry Cloud sign-in on its welcome step only when `shouldUseCherryAccountLogin` is true. That value is `isCnEdition && ENABLE_CHERRY_ACCOUNT_LOGIN`, and the flag is currently `false`. Otherwise the primary button connects CherryIN. The guide attaches to the Cherry Cloud path and is dormant until that existing path is enabled; this Spec does not change the flag.

On the Cherry Cloud path, the existing flow runs as follows:

1. The user clicks 「Cherry Cloud 登录」 / "Sign in to Cherry Cloud" and finishes sign-in in the browser.
2. When the session becomes `signed-in`, onboarding requests `cherry_cloud.models.sync`. It picks the first ID in `availableModelIds.agent` that is not in `quotaExhaustedModelIds`.
3. `completeWithCloudAgentModel` saves the privacy choice and assigns that model to the seeded built-in agents whose model is unset or the CherryAI default. It then sets `app.onboarding.provider_setup.status` to `skipped`, and the main window leaves onboarding.

The guide starts only after step 3's seeded-agent model update succeeds. This needs the smallest renderer change. Today `completeWithCloudAgentModel` returns nothing and handles its own errors, and setting `skipped` unmounts `OnboardingPage`, because `MainApp.tsx` renders it only while the status is `pending`. The function therefore resolves a boolean it already knows internally: `true` once the privacy choice is saved, the model update succeeds and the Cloud scope is unchanged, and `false` on every existing early return and in the catch, which keeps today's toast. On the `true` path, the renderer issues `ai.agent.guide.start({ scriptId: 'first-run' })` immediately before the existing status change, so the call does not depend on the page that the change unmounts. On success the Work page opens on the returned session. A failed or refused start is logged and ignored. The steps, buttons, toasts and timing that the user sees in onboarding do not change. Main starts the script only when all of these hold:

- No `scripted-guide:first-run` record exists.
- It is a fresh install: the existing migration status (`readMigrationV2Status`) does not record `migratedFromV1: true`, and no assistant topic or agent session contains any message.
- The Cherry Cloud account is signed in, and Main can choose a guide model (see below).
- Cherry Assistant exists. A deleted Cherry Assistant is not restored for the guide.

The guide does not start in any other case, and nothing else changes:

- Onboarding finished without Cherry Cloud sign-in: 「稍后设置」, 「配置其他服务商」 or 「连接 CherryIN」. This is the smaller option; the script therefore has no signed-out branch.
- The Cherry Cloud path ended in the "no available models" dialog or in a failed model sync. Both lead to provider setup.
- The user signs in to Cherry Cloud later from anywhere else, such as the account menu, settings or a quota notice. Only the onboarding completion starts the guide.
- v1-upgraded installs and installs with existing data, per the fresh-install condition above. Onboarding status is not a condition, because step 3 itself sets `skipped`.

### Model choice

The guide session pins its own per-session model, **M**, so the hand-off runs on a model the account can actually use. Main chooses M from the latest Cherry Cloud model sync:

1. Prefer `defaultModelId`, the catalog's `is_default` model, when it is in `availableModelIds.agent` and not in `quotaExhaustedModelIds`. By the Cherry Cloud business contract, the `is_default` model is free and usable by any signed-in user.
2. Otherwise use the first ID in `availableModelIds.agent`, in server order, that is also in `freeModelIds` and not in `quotaExhaustedModelIds`.
3. Otherwise use the first ID in `availableModelIds.agent` that is not in `quotaExhaustedModelIds`. This is the model onboarding just assigned.
4. If none exists, the guide does not start. This case cannot follow a successful onboarding sign-in unless quotas changed in between.

Deployment: Cloud API #333 removed `is_default` from `/v1/models`, and Cloud API #392 restored it. The server team confirmed that #392 is deployed in production. If the flag is missing or its model is not usable, `defaultModelId` is `null` and steps 2 and 3 apply. 「（免费）」 / "(free)" is shown only when M is in `freeModelIds`, including for the `is_default` model.

### Session lifecycle and state

- **Session.** The guide reuses the seeded Cherry Assistant session while it has no messages; otherwise it creates one in the system workspace. The session model is set to M. Main creates or claims the session, writes the record and posts N1 in one write transaction. The renderer opens it after any mandatory gate closes.
- **State.** Main stores one `app_state` record, key `scripted-guide:first-run`, value `{ phase: 'started' | 'ended', sessionId, startedAt }`. The record is owned by a new Main lifecycle service in the Agent session domain. It is internal, must survive restarts, and losing it would repeat a completed one-time flow, so `app_state` fits. Renderer persist cache was rejected because it can be lost. Preference was rejected because this is not a user setting. Once the record exists, the guide never starts again on that install, even after the session is deleted or the app restarts.
- **Ending.** A typed message, an `end` reply or a step without replies (N3b, N4, N6) sets `phase: 'ended'`. A hand-off waits on its model turn. N3 is the only step posted after a model turn. Main posts it only when that turn ends successfully and no newer user message exists; otherwise it sets `phase: 'ended'`. Ignoring the guide leaves it `started`, which still blocks a restart.

### Script: `first-run`

The script is based on prototype D of the new-user onboarding exploration.

| ID | zh-CN | en-US | Replies → next |
|---|---|---|---|
| N1 | 「嗨，我是 Cherry Assistant。我不只会聊天，还能替你动手做事：查资料、写文件、做网页，还能定时帮你跑任务。你最近在忙什么？选一个，我现场做给你看。」 | "Hi, I'm Cherry Assistant. I don't just chat. I can get things done for you: research, write files, build web pages, even run tasks on a schedule. What are you working on? Pick one and I'll show you." | 查资料、做汇总 / Research and summarize → N2a; 做个小工具 / Build a small tool → N2b; 整理会议待办 / Turn meeting notes into to-dos → N2c; 我先随便看看 / Just looking around → N5 |
| N2a | 「好，我来整理今天的 AI 新闻：联网搜索，挑 5 条，每条写一句话摘要，存成 Markdown 文件。文件放在这个会话的工作目录里，做完可以在右侧文件面板打开。这次用的是 {{model}}{{free}}。」 | "OK, I'll round up today's AI news: search the web, pick 5 stories, write one sentence on each, and save a Markdown file in this session's workspace. You can open it from the file pane. I'm using {{model}}{{free}}." | 开始吧 / Start (primary) → hand-off; 换一个 / Something else → N1 replies |
| N2b | 「好，我来做一个番茄钟网页：25 分钟专注、5 分钟休息，有开始和重置按钮。文件放在这个会话的工作目录里，做好后直接在 Cherry 里预览。这次用的是 {{model}}{{free}}。」 | "OK, I'll build a Pomodoro timer page: 25 minutes of focus, 5 minutes of rest, Start and Reset buttons. The file goes in this session's workspace, and you can preview it in Cherry. I'm using {{model}}{{free}}." | Same as N2a |
| N2c | 「好，我用一段示例会议记录来演示：整理成待办清单，标出负责人和截止时间。不用联网，也不写文件。这次用的是 {{model}}{{free}}。」 | "OK, I'll use a sample meeting note: turn it into a to-do list with owners and due dates. No web search, no files. I'm using {{model}}{{free}}." | Same as N2a |
| N3a (after a successful N2a hand-off, nothing else sent, Schedules plugin enabled) | 「做好了。想让我每天早上自动做一次吗？」 | "Done. Want me to do this automatically every morning?" | 好，每天 9 点 / Yes, every day at 9 → action: create schedule → N4; 不用了 / No thanks → N6 |
| N3b (after a successful N2b or N2c hand-off) | 「做好了。以后有事直接在下面告诉我就行。」 | "Done. Whenever you need something, just tell me below." | None; the script ends |
| N4 | 「已经建好定时任务：每天 09:00 整理 AI 新闻。可以在左边「{{scheduledTasks}}」里随时修改或暂停。以后有事直接在下面告诉我就行。」 | "Scheduled: every day at 09:00, round up AI news. You can change or pause it anytime under {{scheduledTasks}} on the left. Whenever you need something, just tell me below." | None; the script ends. If creation fails, Main posts 「定时任务没有建成，你可以在「{{scheduledTasks}}」里手动创建。」 / "I couldn't create the schedule. You can add it yourself under {{scheduledTasks}}." |
| N5 | 「好的。三个常用入口：左边的「{{work}}」是我干活的地方；「{{scheduledTasks}}」可以让我按时自动跑；「{{chat}}」适合快速问答。想试的时候，直接在下面的输入框告诉我就行。」 | "Sure. Three places to know: {{work}} on the left is where I get things done; {{scheduledTasks}} runs me on a schedule; {{chat}} is for quick questions. When you want to try something, just tell me in the box below." | 那先查个资料试试 / Let's try some research → N2a; otherwise the script ends |
| N6 | 「好。以后有事直接在下面告诉我就行。」 | "OK. Whenever you need something, just tell me below." | None; the script ends |

Hand-off prompts are i18n strings sent as the user's own message:

- N2a: "Search the web for today's AI industry news, pick the 5 most important stories, write one sentence on each, and save them as a Markdown file."
- N2b: "Build a Pomodoro timer web page: 25 minutes of focus, 5 minutes of rest, with Start and Reset buttons, clean and good-looking, then open a preview."
- N2c: "Turn the meeting notes below into a to-do list with owners and due dates:" followed by a fixed localized sample note.

Further rules for the script:

- N2a needs `function-call` on M and the Web Search plugin. N2b needs `function-call` on M. N2c needs neither, because it uses no tools. A task whose requirement fails is not offered, so N1 always offers at least 整理会议待办 / Turn meeting notes into to-dos and 我先随便看看 / Just looking around. N5 offers 那先查个资料试试 / Let's try some research only when N2a is offered; otherwise N5 has no replies and the script ends.
- "Yes, every day at 9" creates one Cherry Assistant scheduled task by calling `AgentJobsService.createTask` in Main, the same service behind the existing `ai.agent.task.create` IpcApi command. The DataApi `/agents/:agentId/tasks` route is read-only. The task runs daily at 09:00 local time, with the N2a prompt. It makes no model call.
- `{{work}}`, `{{chat}}` and `{{scheduledTasks}}` have their own keys in the main-process catalog (`src/main/i18n/locales`), because Main resolves all script copy and main-process i18n loads only that catalog. Their values match the renderer labels (`title.work`, `title.chat` and the Scheduled Tasks label) in every locale.
- Copy never promises behavior that the session does not produce. Prototype D said 「要改文件时我会先问你」 ("I'll ask before changing files"), but Cherry Assistant runs with `permission_mode: auto`. The script therefore says where files go instead.

## Alternatives considered

- **Start the guide with a signed-out branch when onboarding ends without sign-in.** This needs sign-in and ready steps plus their state, while those users already chose another provider or chose to set up later. Not starting is the smaller change.
- **Start the guide on the first Cherry Cloud sign-in from anywhere.** Later sign-ins happen in the middle of other work, and the user is not new to the app at that point.
- **Choose the model from server order alone.** The `is_default` model is the free model the contract names for every signed-in user, so it comes first. Server order remains the fallback while the flag is absent.
- **Let Cherry Assistant generate the guide from a prompt.** This spends tokens on every greeting, varies between runs and cannot guarantee the copy, such as what happens to files.
- **Ephemeral UI above the conversation.** It disappears on reload, leaves the hand-off turn without visible context and cannot be found in history.
- **Gen UI (`render_ui`) parts.** A Gen UI Button always sends a chat message and therefore runs the model. The parts would also be fabricated tool calls, and Gen UI can be switched off or restricted per channel.
- **Renderer-written scripted messages.** The renderer could forge the scripted marker. Main must own the marker, as it owns `locallyHandled`.
- **Store i18n keys and resolve them at display time.** Every reader, including search, export, mobile, remote and fork, would need the script catalog and fallbacks for removed keys.
- **Send the scripted turns to the model, verbatim or as a fixed summary.** Both cost tokens on the first submission (a fixed summary about 150 tokens), which breaks the rule that scripted turns cost no tokens. Verbatim turns also invite the model to imitate the script. Rejected; the hand-off prompts are self-contained instead.

## Acceptance criteria

- AC1 — On a fresh install, completing onboarding through Cherry Cloud sign-in with a usable agent model starts the guide without any model request: Main posts N1 in a Cherry Assistant session with the replies whose requirements M meets (always 整理会议待办 and 我先随便看看, plus 查资料、做汇总 and 做个小工具 when their requirements hold), and the Work page opens on that session. (verification: unit in Main for N1 and the absent model request; renderer for opening the Work page)
- AC2 — Scripted messages and `next`, `action` and `end` replies create no runtime submission and no usage or cost record, and they persist across reload with Cherry Assistant attribution, no model name and no regenerate, edit or fork action. (verification: unit)
- AC3 — Clicking a `next`, `action` or `end` reply appends its label as a user message and the next scripted message in one write, and clicking a `handoff` reply submits the hand-off prompt as an ordinary user message with no scripted message after it until N3; only the newest unanswered group is interactive, a stale or repeated click changes nothing, and replies are reachable and operable by Tab, Enter and Space inside a labeled group whose new messages a screen reader announces. (verification: renderer)
- AC4 — A hand-off reply or a typed message starts a real model turn on the session model whose context excludes every scripted row and contains no summary or other text added by the guide, and the open reply group becomes inert. (verification: unit)
- AC5 — The guide session's model is `defaultModelId` when it is a non-exhausted agent model, else the first free, non-exhausted agent model in server order, else the first non-exhausted agent model; N2 names it and shows the free label only when it is in `freeModelIds`; tasks whose capability or plugin requirement fails are not offered. (verification: unit)
- AC6 — The guide does not start after onboarding ends without Cherry Cloud sign-in, after the no-models dialog or a failed model sync, on a later sign-in elsewhere, on a v1-upgraded install, or on an install with existing messages. (verification: unit)
- AC7 — Once the `scripted-guide:first-run` record exists, the guide never starts again, including after its session is deleted or the app restarts. (verification: unit)
- AC8 — N3a or N3b is posted only after the hand-off turn ends successfully with no newer user message; N3a appears only while the Schedules plugin is enabled, and accepting it creates one daily 09:00 Cherry Assistant task with the N2a prompt, without a model call, visible under Scheduled Tasks. (verification: Electron, with `ENABLE_CHERRY_ACCOUNT_LOGIN` set to `true` locally in `OnboardingPage.tsx`)
- AC9 — Every script message, reply label and hand-off prompt, including the `{{work}}`, `{{chat}}` and `{{scheduledTasks}}` labels, comes from main-process i18next keys present in every main locale; those three labels match their renderer values in every locale; and no model or plan name appears in script code or catalogs. (verification: `pnpm i18n:check` and unit)
- AC10 — Existing behavior is unchanged: onboarding steps, buttons, toasts and flag, the seeded-agent model assignment and the existing spotlight guides behave as before; the guide does not touch default-model adoption; existing tests pass without modification, and the only new behavior of `completeWithCloudAgentModel` is its boolean result and the guide start on success. (verification: unit)

## Risks

- While `ENABLE_CHERRY_ACCOUNT_LOGIN` stays `false`, and in the global edition, onboarding has no Cherry Cloud sign-in, so the guide never starts.
- The `is_default` rule depends on the server returning `is_default` per the business contract. Cloud API #392 restored it and is confirmed deployed in production. If it goes missing again or is not usable, server order decides which free model leads, and a catalog reorder changes the guide's model.
- Users who skip sign-in in onboarding, or sign in later, never see the guide.
- A typed message that refers to the offered options, such as "the second one", reaches the model without the script, so the model may ask what the user means.
- Text written in one language stays in that language after the app language changes.
