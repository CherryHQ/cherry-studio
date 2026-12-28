# Agent Note: New-user opening on the Work page

Status: proposed

English | [中文](2026-12-22-new-user-scripted-guide.zh.md)

## Problem

A new user who finishes onboarding by signing in to Cherry Cloud finds an empty conversation on the Work page whose only text is "What would you like to do today?". Nothing says what they can hand over or how to start.

The model behind that conversation is also not the one the product intends. By business contract, the catalog's `is_default` model is free for every signed-in user. [Sign-in adoption](../../implemented/feature/2026-12-22-cloud-default-model-on-sign-in.md) moves the chat, quick assistant and translate defaults to it, but not the model of the built-in Agents. Onboarding gives those Agents the first non-exhausted agent model in server order, and a sign-in outside onboarding leaves them on `cherryai::qwen` or unset.

## Proposal

### Principles

- **Only the user's own content.** The guide shows no sample notes, sample data or demo task.
- **Nothing placed on the user's computer.** The guide creates no folder, file or scheduled task.
- **No model call before the user sends something.** The opening is fixed text.
- **No task that depends on web search.** Search can be unreachable from the user's network, and a model without results may invent them.

### Opening

While the opening is pending, an empty Cherry Assistant conversation on the Work page shows it in place of the current greeting text. Other Agents and the Chat page keep their greeting.

| | zh-CN | en-US |
|---|---|---|
| Text | 「我是 {{name}}。手头有什么要处理的，直接发给我：可以粘贴文字，也可以拖文件进来。」 | "I'm {{name}}. Send me something you're working on: paste text or drop in a file." |

`{{name}}` is the Agent's current name. Three buttons follow. Each one fills the composer, puts the caret at the end and sends nothing:

| Button | Text placed in the composer |
|---|---|
| 总结一份文件 / Summarize a file | 「总结这份文件的要点：」 / "Summarize the key points of this file:" |
| 整理会议记录 / Organize meeting notes | 「把这段会议记录整理成结论和待办，没写明的负责人和时间标为「未注明」：」 / "Turn these meeting notes into decisions and to-dos. Mark any owner or date that isn't stated as \"not specified\":" |
| 修改一段文字 / Improve some writing | 「把这段文字改得更清楚、简洁，不改变原意：」 / "Make this text clearer and more concise without changing its meaning:" |

The user adds their own text or file and sends the message, which is an ordinary submission. They can also ignore the buttons and type. The guide ends there: no follow-up message, no offer to schedule anything.

### Mechanism

- The opening is part of the empty state (`ConversationGreeting` in `AgentChat.tsx`). It is not a stored message, so it never enters history, search, export or model context.
- The buttons use the existing `requestComposerPrefill`, which asks before replacing a draft. Switching between the three buttons must not ask, so a draft that is still exactly one of the guide's own texts is replaced directly.
- A renderer persist cache entry, off by default, marks the opening as pending. Onboarding sets it when Cherry Cloud sign-in completes and the built-in Agents have their model. The first message sent in any Cherry Assistant conversation clears it for good. Losing the entry only brings back the normal greeting, so disposable storage is enough.
- The buttons are native `@cherrystudio/ui` buttons in a labeled group, reachable by Tab and operable by Enter and Space.
- All copy uses renderer i18next keys in every locale.

### Model: `is_default`, set automatically

The user is not asked to choose a model and sees no notice about it.

- **Onboarding.** `OnboardingPage` assigns `defaultModelId` to the built-in Agents when it is in `availableModelIds.agent` and not in `quotaExhaustedModelIds`. Otherwise it keeps today's rule: the first non-exhausted agent model.
- **Sign-in anywhere else.** Sign-in adoption also covers the built-in Agents, under the same availability condition. If the default model is not usable by Agents, their model stays as it is.
- **What is replaced.** In both cases only a built-in Agent whose model is unset or `cherryai::qwen` changes, which is the condition onboarding already applies. A model the user picked is never replaced.
- Plan activation keeps its current behavior and does not change Agent models.

### When it appears

The opening appears only after onboarding ends through Cherry Cloud sign-in. Choosing CherryIN, another provider or setting up later leaves the normal greeting, and so does a later sign-in elsewhere. Users who finished onboarding earlier never see it.

Cherry Cloud sign-in in onboarding is currently the treatment arm of the `onboarding-login` experiment (#28399). That experiment measures activation, and an opening shown to one arm only would change the result. The opening therefore ships after the experiment ends. The `is_default` assignment outside onboarding does not touch the experiment and can ship first.

## Alternatives considered

- **Scripted multi-step conversation** (the earlier version of this note): stored scripted messages, quick replies, hand-off prompts and a daily task. It needed a message marker, a new part type, a Main service and persistent state in order to run demo tasks.
- **Demo tasks: AI news summary, Pomodoro page, sample meeting notes, sample sales data.** News depends on reachable search and may be invented. The page's look depends on the model. Sample content is of no use to the user.
- **Organize a sample folder.** It places files the user did not ask for on their computer.
- **Send as soon as a button is clicked.** Without the user's content there is nothing to work on.
- **Offer to repeat the task every day.** It creates something the user has not asked for.
- **Always move built-in Agents to `is_default` at sign-in.** It would replace a model the user chose for an Agent.

## Acceptance criteria

- AC1 — After onboarding ends through Cherry Cloud sign-in, an empty Cherry Assistant conversation shows the opening and its three buttons, with no model request and no stored message. (verification: renderer)
- AC2 — Each button fills the composer with its text, focuses the end and sends nothing; switching buttons replaces an untouched guide text without asking, and a draft the user edited is replaced only after confirmation. (verification: renderer)
- AC3 — The first message sent in a Cherry Assistant conversation ends the opening, and it does not return after a restart. (verification: renderer)
- AC4 — The opening does not appear for other Agents, on the Chat page, after onboarding ends any other way, or after a sign-in outside onboarding. (verification: renderer)
- AC5 — Onboarding assigns `defaultModelId` to the built-in Agents when Agents can use it and its quota remains, else the first non-exhausted agent model. (verification: renderer)
- AC6 — A sign-in outside onboarding silently moves built-in Agents that are unset or on `cherryai::qwen` to `defaultModelId` when Agents can use it; an Agent on any other model, and every Agent on plan activation, stays unchanged. (verification: unit)
- AC7 — The guide creates no file, folder or scheduled task, and no copy contains sample content, a model name or a plan name. (verification: renderer)
- AC8 — With the live `is_default` model on a mainland China network without a proxy, each button is run 10 times on real user files and text; every reply stays within the source, answers in the conversation and creates no file. A button that fails once is reworked or removed before release. (verification: Electron)

## Risks

- A user with nothing at hand may leave after reading the opening. This is accepted over showing sample content.
- A user may send a prefilled text without adding content. The model then asks for it, which spends one free request.
- The rule depends on the server returning `is_default` on `/v1/models`. When it is missing, onboarding falls back to server order and other sign-ins leave Agents unchanged.
- The opening waits for the `onboarding-login` experiment to end. If Cherry Cloud sign-in is not kept in onboarding, nothing triggers it.
