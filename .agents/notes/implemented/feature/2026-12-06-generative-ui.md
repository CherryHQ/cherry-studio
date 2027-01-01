# Agent Note: Generative UI in conversations

Status: implemented

English | [中文](2026-12-06-generative-ui.zh.md)

Partly superseded by [One protocol core module and one offering rule for `render_ui`](../../implemented/architecture/2026-12-14-gen-ui-protocol-core-module.md): the protocol package now reads a UI through four entries into a document with every platform-neutral decision made, json-render maps that document onto components, and a Button waits only for the required fields its message references. The rest of this note still holds.

## Problem

Models reply in Markdown. Markdown shows text, lists and tables well, but figures meant to be taken in at a glance, such as shares, trends and progress, and status overviews made of several parts read poorly in it. Asking the user to choose among options costs them a round of typing. Cherry Studio has a design system in `@cherrystudio/ui`, but a model cannot use it in a reply.

Two adjacent features do not cover this. HTML code-block previews run markup the model wrote, outside the design system. [MCP Apps](../../implemented/feature/2026-11-24-desktop-mcp-apps.md) host UI that a third-party MCP server ships. Neither lets the model compose Cherry Studio's own components.

The Cherry Studio mobile app displays Agent session tool calls, with their full input, through remote access. Whatever a reply stores must therefore render on mobile as well, including in app versions that are older or newer than the desktop that produced it.

## Decision

### Protocol

The model calls a `render_ui` tool. Its input is `{ elements }`, a flat list of `{ id, type, props, children? }`, where `children` lists element IDs in display order. Elements that no other element lists as a child are top-level and stack vertically in order. The model lists every parent before its children, so a streaming UI grows from the top. Within a component, the tokens that set its look come before its content, and the tool input asks the model to write props in that order, so text does not change style after the user starts reading it.

A Zod definition owns the catalog, and the tool's input schema, structural checks and rendering derive from it. It ships as `@cherrystudio/gen-ui-protocol`, a package under `packages/` published like `remote-protocol`, because mobile renders the same stored input: paired phones receive Agent `render_ui` calls. Desktop main and the renderer import the package, and mobile installs it from npm. The package holds the catalog, both schemas, the structural checks and the platform-neutral logic described below, including parsing input that is still streaming. It depends on Zod and partial-json, never on React or json-render. Tool descriptions and prompt text stay in main, and desktop rendering lives in `packages/ui`. json-render's Spec is an internal desktop rendering format that is never stored or transmitted. Only the tool is named `render_ui`; packages, directories and documentation use the feature name gen-ui.

The catalog has 21 components:

| Group | Components |
|---|---|
| Layout | Stack, Grid, Card, Tabs, Tab |
| Display | Text, Icon, Image, Metric, Badge, Progress, Alert, Table, List, Divider, Chart |
| Input | Input, Select, RadioGroup, CheckboxGroup, Button |

The props of each component follow. Bold props are required, and bold token values are the defaults. A token without a bold value falls back to the component's natural layout or to its variant.

| Component | Props | Tokens |
|---|---|---|
| Stack | `wrap` | `direction`: **vertical** · horizontal; `gap`: none · xs · sm · **md** · lg; `align`: start · center · end · stretch; `justify`: start · center · end · between |
| Grid | **`columns`** (1–4) | `gap`: none · xs · sm · **md** · lg |
| Card | `title`, `description` | `padding`: sm · **md** · lg |
| Tabs | — | — |
| Tab | **`label`** | — |
| Text | **`text`** | `variant`: title · heading · **body** · caption · code; `tone`: **default** · muted · info · success · warning · error; `weight`: regular · medium · semibold · bold; `align`: start · center · end |
| Icon | **`name`** (59 icon names) | `size`: sm · **md** · lg; `tone`: **default** · muted · info · success · warning · error |
| Image | **`src`**, **`alt`** | `aspect`: **auto** · square · landscape; `size`: thumbnail · **full** |
| Metric | **`label`**, **`value`**, `delta` | `trend`: up · down · flat; `tone`: neutral · success · warning · error |
| Badge | **`label`** | `tone`: **neutral** · info · success · warning · error |
| Progress | **`value`** (0–100), `label` | — |
| Alert | **`text`**, `title` | `tone`: **info** · success · warning · error |
| Table | **`columns`** (`key`, `label`), **`rows`** | column `align`: start · end |
| List | **`items`**, `ordered` | — |
| Divider | — | — |
| Chart | **`categories`**, **`series`** (`name`, `values`), `title`, `stacked`, `horizontal` | **`type`**: bar · line · pie; `height`: sm · **md** · lg |
| Input | **`name`**, `label`, `required`, `placeholder`, `multiline`, `defaultValue` | — |
| Select | **`name`**, **`options`**, `label`, `required`, `placeholder`, `defaultValue` | — |
| RadioGroup | **`name`**, **`options`**, `label`, `required`, `defaultValue` | `direction`: **vertical** · horizontal |
| CheckboxGroup | **`name`**, **`options`**, `label`, `required`, `defaultValue` | — |
| Button | **`label`**, **`message`** | `variant`: **primary** · secondary · outline |

Tabs contains only Tab elements. Each Tab carries its own label, and its children make up the panel. Chart draws bar, line and pie charts from categories and series.

Icon names describe meaning rather than a glyph, such as `location` or `success`, and come from a fixed set of 59. The protocol package maps each name to a Lucide icon, which Desktop and Mobile both draw with; a reader using another icon set maps the names itself. Icons are decorative: readers hide them from screen readers, and the model says in text anything an icon means. An icon beside text sits with it in a horizontal Stack, and no other component takes an icon prop.

An Image's `src` is an http(s) URL or the path of an image file. File paths work in Agent sessions, where the desktop app resolves them against the workspace; an Assistant topic has no files to resolve, so the tool returns an error there. Every other source is refused, both when the model writes it and when a reader draws it: other schemes, and network paths such as `\\host\share`, because Windows sends the user's credentials to the host as soon as it draws one. A reader shows the `alt` text in place of a picture it refuses or cannot load. A phone paired with the desktop app cannot reach files on the computer, so it shows the `alt` text for them. `aspect` crops pictures to one shape so that they line up in a Grid. `thumbnail` sits beside text in a horizontal Stack.

Props expose only design tokens: enums such as tone, gap, padding, variant and height, each mapped to a precompiled class. No prop accepts colors, CSS or class names. Tailwind v4 collects classes at build time, so class names written by a model would not take effect. Free styling would also break theme consistency. Semantic tones (info, success, warning, error) appear only on components that carry status: Alert, Badge, Text, Icon and Metric. Structural components stay neutral.

Metric's arrow and delta show green for up and red for down in every interface language. A rise is not always good news, so the model may set Metric's `tone` to color the change by its meaning instead, for example `error` for rising costs.

Red for up and green for down is the Chinese convention for market quotes such as stocks and funds, so price quotes read against it for Chinese readers. A possible extension is a `market` tone that colors a change by the convention of the reader's region. It is outside this note's scope. Readers that predate it would ignore the value and fall back to the default colors.

### Persistence and compatibility

The stored record is the tool input exactly as the model sent it, and it is never migrated. Each shipped component, prop and token value must stay readable on desktop and on mobile.

- Writes are strict. The tool's input schema admits only the current catalog, so a model mistake comes back as an error the model can fix.
- Reads are lenient. Rendering a stored input uses a schema derived from the same catalog. It ignores unknown props. It treats an unknown or invalid optional token as its default. It renders the children of an unknown container in place and skips an unknown leaf. A component missing a key prop degrades on its own terms: for example, a Button whose action the reader does not recognize renders disabled. One unreadable element never blanks the rest of the UI.
- The catalog evolves only by addition. A new prop is optional, and its default reproduces the old behavior. An incompatible change requires a new component name. The protocol has no version field.
- A required enum or a required numeric range cannot widen. An older reader rejects the unknown value and drops the whole element, so a Chart with a new `type` would vanish there. A wider choice needs a new optional prop or a new component.
- A Button message cannot contain a literal `{…}`. Readers treat it as a placeholder, and no escape can be added that older readers would honor.
- Retiring an entry is cheap. The catalog offered to models and the catalog readers recognize may differ, so a retired component or prop leaves the tool schema while readers keep rendering it.
- Desktop and mobile release protocol changes together. How an older mobile app presents UI it cannot read is decided by mobile; this note does not design that fallback.

Regression fixtures in the stored format cover every component and every token value. A test fails when a fixture element does not render, and when a component or token value appears in no fixture. The package ships the fixtures, so mobile tests against the same set.

### Offering the tool

- **Switch:** one global setting, on its own Inline UI page in the Built-in Tools group of Settings, governs `render_ui` in Assistant topics and Agent sessions alike. It is on by default. Turning it off withdraws the tool and its prompt section from the next request in Assistant topics and from the next turn in Agent sessions. UI already in a conversation still renders and stays interactive. In Agent sessions, the Agent edit dialog's Built-in tools list also exposes a per-Agent `render_ui` switch stored in `disabledTools`; turning it off withdraws the tool and section for that Agent while the global switch stays on ([built-in plugin tool catalog](../architecture/2026-12-24-agent-builtin-plugin-tool-catalog.md)).
- **Assistant topics:** `render_ui` is a built-in tool. While the switch is on, it is offered on every request, never deferred, and approved automatically.
- **Agent sessions:** the in-process `cherry-tools` MCP server registers `render_ui` with the MCP `_meta['anthropic/alwaysLoad']` key. The Claude Agent SDK reads that key natively. Pi Durable reads it only on tools from `cherry-tools`. Those tools stay out of tool search and are offered upfront, so the model can see them. This amends the deferral rule in [Pi Durable MCP tool search discovery](../../archived/bug-fix/2026-11-13-pi-durable-mcp-tool-search-discovery.md), which records the exception. Third-party servers cannot use the key to occupy a Pi prompt, and their tools stay deferred. The Claude Agent SDK applies the key to every server, independently of this change. [#26591](https://github.com/CherryHQ/cherry-studio/issues/26591) tracks other `cherry-tools` tools that should be offered upfront. In Pi Durable only the model can call `render_ui`, not a codemode script: the message draws the UI from the tool call itself, so a call from a script would leave nothing on screen. The built-in Doctor Agent does not offer `render_ui`, because it runs without a message list.
- **Channels:** sessions linked to a channel such as WeChat or Telegram do not offer `render_ui`, because people reading through the channel receive only text. Sessions without a channel offer it, including scheduled tasks. Linking or unlinking a channel rebuilds the session's MCP connection, so the tool set follows the link.
- **Subagents:** a Claude Code subagent and a Pi Durable child task work for their parent agent, which reads only their final text and never sees a drawn UI, so neither can use `render_ui`. A Pi Durable child task that does not inherit its parent's context gets only the workspace context and working directory, and its tools leave out `render_ui`. A Claude Code subagent, and a Pi Durable child task that is forked or whose Agent is set to inherit context, keep the parent's tools and prompt, Inline UI section included; for them the call is denied when it is made, with a reason that tells the model to answer in text. Claude Code knows a subagent's call by the `agent_id` in its hook input; Pi Durable knows a child task's call by a thread other than the session's root. A session that `agent_delegate` sends work to is an ordinary session a person can open, so it keeps the tool.
- **Selection action windows:** an action from the selection toolbar opens a window that shows one reply and cannot send another message, so its request does not offer `render_ui`. The Quick Assistant and the selection agent window accept follow-up messages, so they offer it and their Buttons send through them; in the Quick Assistant a Button message uses the model the window is set to.

Execution validates only what the schema cannot express: duplicate element IDs or field names, missing children, an element listed as a child more than once or nested inside itself, a Tabs child that is not a Tab, a Tab outside Tabs, a Button placeholder that names a missing field, a default value that is not among its field's options, a Chart series without exactly one value per category, a pie Chart with more than one series, a negative value in a pie Chart, and an Image source that no reader loads. Readers render each element once even when stored input breaks these rules. On failure the call returns a tool error listing each issue. On success the model receives a short note: the UI is visible, the model should not repeat its contents, and it should end its turn if the UI has Buttons.

### Prompt guidance

The tool description alone seldom leads a model to use the tool unasked. When `render_ui` is offered, the system prompt gains an Inline UI section. It tells the model to use the tool on its own initiative whenever layout, visual hierarchy or something to click would make the answer easier to take in, compare or act on, and to ask which form serves the user better, not whether Markdown would be enough. It names the uses that fit: figures to take in at a glance, status overviews, comparisons or recommendations of a few options, plans and summaries made of several parts, and several items that each have a picture and details. A plain table or list on its own reads much the same in Markdown, so the section prefers Markdown for it. That is a preference, not a ban: the model may still draw it when it judges that UI, such as a Card around it, presents it better, and the catalog descriptions of Table and List only say what the components are. UI can be one part of a longer reply, with as much Markdown around it as the answer needs. Agent sessions direct questions to the runtime's AskUserQuestion tool instead of fields and Buttons. Assistant topics collect choices with fields and Buttons in a Card.

Pictures have a section of their own, because most pictures need no layout and belong in the text as Markdown. It asks the model to decide for itself whether pictures would help, and to look for one to three before answering when the subject has a look worth knowing, or one for each item when it lays several out as Cards. When several items each have a picture and the model has a tool that draws UI, the section sends them to Cards; otherwise they go in the text. The rule has to stand here: while only the Inline UI section held it, the model followed the Markdown form in this section and recommended three films without drawing Cards. A plain "what is X" question about an animal, a building style or a person counts; code, math and abstract ideas do not. It asks the model to look pictures up together and to try again for a missing one, but not to hold up the answer for one that stays hard to find. It spells out the Markdown form with an `https://` address, rules out HTML, whose preview blocks remote pictures, and tells the model to copy addresses character for character or leave the picture out. Softer wording let DeepSeek V4.1 Flash write placeholder paths even when it had the real addresses. The section does not depend on the Inline UI switch. It appears only where the model can look a picture up and the reply can show it: an Assistant topic with web search on, or an Agent session that can call `web_search` or `web_fetch` and is not linked to a channel, because whether a channel shows a Markdown picture depends on its platform. An Agent can replace the section like its other prompt blocks.

### Rendering

The message list shows a `render_ui` call as part of the reply, not as a tool card. While the call streams, the renderer parses the partial input and draws each element once it parses. Runtimes that do not stream tool input render the UI when the call completes. A failed call shows as an ordinary tool card that lists the issues the model received.

A half-written element shows only what will not change:

- A placeholder holds the space until something other than a Stack can render, because Stacks draw nothing themselves.
- A Grid fills the row being written with placeholder cells, since a parent lists its children before they arrive.
- Text, Alert, Table, List and the fields grow as they are written.
- Metric, Progress, Badge, Button and Icon appear once they are complete. Half of one shows a wrong number or an unstyled label.
- Image and Chart show a placeholder of their final size until they are complete. Half an address loads nothing, and a Chart would replay its entrance for every value.

The package also owns the platform-neutral rendering logic, so that desktop and mobile behave alike:

- tool-name recognition, including the MCP-prefixed names used in Agent sessions;
- building the tree, with a Stack around several top-level elements;
- deciding which parts of an unfinished UI can show;
- a Card around a UI that has form fields but no Card;
- formatting field values and checking required fields;
- choosing the color of a Metric's change;
- the Lucide icon that draws each icon name;
- telling an Image's URL from a file path, and refusing other sources.

Desktop rendering lives in `packages/ui`, beside the components it maps to. json-render turns the protocol's document into `@cherrystudio/ui` components that follow the current theme. Only the desktop app consumes that package, because mobile has its own UI package, so taking on json-render and the protocol package costs no other consumer. For the same reason, the ECharts-based Chart moves from the app into `packages/ui`, and the usage statistics page imports it from there. The app keeps only the conversation wiring: passing on streamed input, holding drafts, sending messages and the message list.

### Documentation

The Storybook in `packages/ui` gains a Gen UI section with one page per catalog component.

- Story arguments are the component's protocol props. Controls for tokens and other enums come from the protocol's Zod schema, so the documented values always match what a model may send.
- Stories render through the production renderer, so each page shows what users see in a conversation.
- Page descriptions come from the catalog's descriptions rather than separate prose.
- Pages switch between light and dark themes.
- The stored-format fixtures appear as examples of complete UIs.

### Interaction

Fields and Buttons form a lightweight form. Clicking a Button sends its `message` as the user's next message, with each `{name}` replaced by that field's value. In an Assistant topic it goes to the models selected in the top bar, as a typed message does. A CheckboxGroup contributes the selected options joined by ", ". The click may come several turns later, so the tool description requires a message that makes sense on its own.

- Every UI in the conversation stays interactive. Controls are disabled only while the UI streams, while a reply is generating, and on surfaces that cannot send messages, such as read-only history and embedded message lists.
- A Button stays disabled until every required field its message references has a value and its filled message is not blank, so a Button that references no field, such as one that skips the question, is enabled while the form is still empty. A UI can be submitted any number of times.
- Unsent input is held in the renderer's memory cache under the message ID and the tool call ID, since some providers number tool calls within each reply. It survives scrolling away, collapsing, and switching conversations, and it is lost when the app restarts.

### Delivery

1. [#26601](https://github.com/CherryHQ/cherry-studio/pull/26601): this note as a Spec, the protocol package and desktop rendering: the catalog, strict and lenient schemas, structural checks, platform-neutral logic, fixtures and release wiring; rendering in `packages/ui`, including the Chart move; and the Storybook documentation.
2. The integration layer: the tool in Assistant topics and Agent sessions, the global switch, the upfront loading rule in Pi Durable, channel gating, prompt sections, rendering and interaction. It also updates the Pi Durable tool search note.
3. The Image component, and the prompt guidance on pictures.

## Alternatives considered

- **A2UI.** It keeps every visual decision away from the model. Design tokens give the model enough control over layout and emphasis while keeping it inside the design system.
- **OpenUI (Thesys).** Its model output is a custom line-oriented language that it claims is about half the size of JSON. Mainstream models are trained to write JSON tool arguments. A custom language must be learned from the prompt, and the documentation shows no data for weaker or local models, which Cherry Studio supports. It is designed for reply text rather than tool arguments. Its built-in tool queries from the UI would bypass the model loop and tool approval. A comparison experiment was dropped in favor of this design.
- **UI in a Markdown code block instead of a tool call.** A tool call gives schema validation, a structural error that the model can fix in the same turn, streaming arguments, and the same path in Assistant topics and Agent sessions.
- **Drawing a table on its own through `render_ui`.** In evaluations with DeepSeek V4.1 Flash, 17 of 41 calls drew little more than one table, including every product comparison. Cherry Studio already renders Markdown tables, which cost fewer tokens and copy and export as text. The guidance therefore prefers Markdown for a table or list on its own, and leaves the final choice to the model.
- **UI only for what Markdown cannot show.** The first shipped guidance set this bar, kept a comparison of options in Markdown, and allowed at most a sentence around the UI. Markdown can show almost anything, so the model judged it enough and seldom drew: asked what to prepare for a trip to Europe, it thought "Could use render_ui? Not necessary — Markdown list is fine".
- **At most three tool calls to find pictures.** The first version of the Pictures section asked for this. Three parallel searches used it up, and one of four dishes was left without a picture.
- **Leaving pictures to Markdown.** Markdown shows a picture but cannot lay several out beside their details. Asked for three gardens to visit, DeepSeek V4.1 Flash wrote full-width pictures between paragraphs and moved the facts into a table at the end.
- **Images by generated-image ID.** `generate_image` already shows its result in the reply, so the same picture would appear twice. A later version can accept an ID as one more form of `src`; older readers would show the `alt` text.
- **Asking the model for every container first, then the contents.** The layout would be complete sooner, but the first content would come later: in the four main fixtures, containers alone take 22–39% of the tokens, against 0–22% before the first content now. The model would also have to keep every ID in mind for longer. In 19 stored calls, 18 from DeepSeek V4.1 Flash, 18 were written one branch at a time.
- **Placeholders for every row of a Grid.** Row heights are unknown until the cells arrive, so each growing card pushed the placeholders below it down.
- **Drawing a Chart while its values arrive.** Every batch of values cleared the line and started its entrance again.
- **Free HTML, CSS or class names.** Classes written by a model do not exist in the build. Arbitrary markup breaks theme consistency, and it is the case for which HTML previews and MCP Apps already exist.
- **Storing json-render's Spec.** json-render is pre-1.0. Mobile should not depend on a desktop renderer's format.
- **A private package for desktop rendering, or a Storybook in the app.** Only the desktop app consumes `packages/ui`, so rendering can sit beside the components it uses and share their Storybook. An app-level Storybook would need its own configuration for renderer aliases and styles.
- **Keeping the catalog in `src/shared` until mobile work starts.** `src/shared` is only for code that main and the renderer share, and mobile cannot import it. Paired phones receive Agent `render_ui` calls from the first release. The lenient reader is the one part that an installed app can never update, so both apps should run the same code from the start.
- **A protocol version field.** Additive evolution and lenient reading make it unnecessary. A version would add a branch that every reader must handle.
- **Only the latest UI is interactive.** Users often ask a few follow-up questions, then scroll back to an earlier UI; disabled controls would confuse them.
- **Leaving `render_ui` behind tool search in Pi Durable.** In the demo evaluation with DeepSeek V4.1 Flash, Pi Durable called the tool for none of five structured prompts while it was deferred, and for four of five once it was offered upfront.
- **Honoring the always-load key on every Pi MCP server.** Any third-party server could then hold permanent context space. Pi's default stays deferral, and only Cherry Studio's own server may opt out.
- **Trend colors that follow the interface language, with red for up in Chinese.** That is the Chinese convention for market quotes. Other Chinese interfaces use green for good and red for bad, as other languages do.
- **Announcing icons by name, translated into the interface language.** No other icon in Cherry Studio has a name table: decorative icons are hidden, and an icon that alone carries meaning gets a name from its caller in context. The table cost 59 labels in every interface language, and an icon beside text that says the same thing was announced twice. If an icon alone must carry meaning later, an optional label the model writes, as Progress has, can be added without breaking stored inputs.
- **A switch per assistant and per Agent, or a global switch with per-item overrides.** The cost is the same fixed overhead on every request, and inline UI is a presentation preference rather than a per-conversation choice. One global switch covers that need without adding toggles to the composer and to Agent settings. A per-Agent opt-out was later added through the built-in plugin tool catalog ([Agent Note](../architecture/2026-12-24-agent-builtin-plugin-tool-catalog.md)); the global switch still governs both surfaces.

## Consequences

- **Permanence.** Every shipped component, prop and value must render forever on desktop and mobile, so the first catalog is deliberately small. Card padding and Text weight and tone stay under observation. Removing them from the tool schema later costs little, because readers keep accepting them.
- **Request size.** The tool schema and description add about 14,900 characters to every request that offers the tool, roughly 3,600 tokens, and the Inline UI section adds about 1,400 characters. The guidance also leads to more UI, and replies that draw it take more output tokens: in the comparison below, between 1.2 and 4.6 times as many. Assistant topics pay this on every request while the switch is on. Prompt caching offsets the cost on providers that support it, and users who do not want the cost turn the switch off. The Pictures section adds about 1,200 characters to requests that can search the web, whatever the switch says, and looking for a picture adds tool calls and waiting time to answers the model could give from memory.
- **Model variance.** The evaluation measured a single model. Weaker models may produce invalid structures or overuse UI. Structural errors go back to the model, and lenient reading keeps valid parts visible.
- **Remote pictures.** Drawing an Image requests its address from the host it names, as Markdown pictures in a reply already do. That host learns the user's IP address, and a page that misleads the model could hide data in the address.
- **Dependency maturity.** json-render 0.23 is pre-1.0 and pinned exactly. Its API churn stays inside the desktop rendering in `packages/ui`, because neither the stored format nor mobile depends on it.
- **Claude Code runtime.** The runtime is being retired. It receives the tool through the SDK's native always-load support and has no runtime-specific work beyond that. Its system prompt carries Claude Code's own instructions and, for a new Agent, the bootstrap guidance. In the evaluation it drew UI less often than the other runtimes, so AC5 reports its results without a threshold.
- **Malformed arguments.** In Agent sessions, the API gateway ends the turn when a tool call's arguments are not valid JSON, for every tool ([#25237](https://github.com/CherryHQ/cherry-studio/issues/25237)). The structural checks and same-turn correction cover only input that parses. `render_ui` input is long and nested, so it is more exposed: one of about six Pi Durable calls in the evaluation failed this way. This feature makes no guarantee for that case and waits for the gateway fix.

## Verification

- AC1 — In Electron with DeepSeek V4.1 Flash, an Assistant topic asked "我这个月花销：房租 5200，餐饮 2300，交通 600，娱乐 900，购物 1500。帮我看看结构合不合理。" produced a `render_ui` call with a donut Chart, three Metrics and a follow-up form; the Card's title and total showed while the call was still streaming, and the result rendered with Cherry Studio components in light and dark themes.
- AC2 — `pnpm exec vitest run --project main src/main/ai/runtime/piDurable/durableMcp.test.ts src/main/ai/mcp/servers/__tests__/cherryBuiltinTools.test.ts src/main/ai/agents/prompt/buildAgentPrompt.test.ts`: `cherry-tools` registers `render_ui` with the always-load key only when the session enables it, Pi Durable offers only always-load `cherry-tools` tools upfront, keeps another `cherry-tools` tool and a third-party always-load tool deferred, gives `render_ui` `callers: ['model']`, and each runtime's prompt names the tool it calls; in Electron, Pi Durable and Claude Code sessions called `render_ui` with no tool search before it, and the UI rendered inline.
- AC3 — `pnpm exec vitest run --project main src/main/ai/agents/builtin/__tests__/builtinAgentCapabilities.test.ts src/main/ai/agents/prompt/buildAgentPrompt.test.ts`: on every Agent type, a channel-linked session, the Doctor Agent and a session with the switch off are not offered `render_ui`, an unlinked session is, and the prompt section appears with the tool and is left out when the switch is off or the tool is disabled; `guardRules.test.ts` denies `render_ui` to a Claude Code subagent in every permission mode, `bashOutcomeRecording.test.ts` checks the hook marks a subagent call, `piApprovalFacts.test.ts` blocks the tool on a Pi Durable child thread while the root thread runs it, and `durableDesktop.test.ts` leaves it out of an isolated child task's tools while the session keeps it. For a channel-linked session and the Doctor Agent the section follows the tool by construction, because the prompt and the MCP server both read `resolveAgentMcpToolExposure`; a scheduled task's session takes the same path, because the link comes from a channel bound to the session, and no test covers a task session on its own.
- AC4 — `pnpm exec vitest run --project main src/main/ai/tools/adapters/aiSdk/builtin/__tests__/GenUiTool.test.ts src/main/ai/mcp/servers/__tests__/cherryBuiltinTools.test.ts`, with the issue list covered by `write.test.ts` in `gen-ui-protocol`, returns every structural issue as a tool error in Assistant topics and Agent sessions; `pnpm exec vitest run --project renderer src/renderer/components/chat/messages/tools/genUi src/renderer/components/chat/messages/blocks/__tests__/messagePartLayouts.test.ts` shows a failed call as the ordinary tool card, named without an empty server prefix and kept with the other tool calls; in Electron, an Assistant call that listed five elements twice failed with those five issues, and the model's next call in the same turn rendered.
- AC5 — In Electron with DeepSeek V4.1 Flash and the first shipped prompt, Assistant topics called `render_ui` for five of five visual prompts and, in each of two runs, for none of the five Markdown prompts; Pi Durable drew UI for the spending breakdown, team progress and project status and asked about the purchase through AskUserQuestion, four of five, while for the weight trend it first ran Python through Bash and was still waiting for the user's approval when the run moved on (the same prompt rendered on a rerun), and it called `render_ui` for none of the Markdown prompts; Claude Code, reported without a threshold, drew UI for four visual prompts, asked about the purchase through AskUserQuestion and drew none for the Markdown prompts.
- AC6 — `pnpm exec vitest run --project renderer src/renderer/components/chat/messages/tools/genUi` and the `packages/ui` renderer tests send a Button's filled message once required fields have values and disable every control while a reply generates, while a click is still being sent, or when the list cannot send; `ChatContent.test.tsx` sends a Button's message to the models selected in the top bar, `QuickAssistantView.test.tsx` and `SelectionAgentConversation.test.tsx` send it from those windows, and `buildAgentParams.test.ts` and `ActionGeneral.test.tsx` keep `render_ui` out of a selection action window's request; in Electron, "帮我挑一台笔记本电脑。" produced a form with four required fields whose Button stayed disabled until all four had values, a click sent the filled message as a user message, every control was disabled while the reply generated, and a second click afterwards sent it again.
- AC7 — In Electron, values entered in a form came back after the form scrolled out of the list and unmounted, and after switching to another topic and back (a switch keeps the hidden topic mounted, so the scroll is the case that reads the cache); no collapse in the message list unmounts a rendered UI, because its result part stays outside process groups and the fold layout hides other replies with CSS; after an app restart the same form came back empty, with its Button disabled; and `MessageGenUi.test.tsx` restores an unsent draft when the message mounts again and keeps drafts apart when two messages reuse a tool call ID.
- AC8 — [#26601](https://github.com/CherryHQ/cherry-studio/pull/26601): `pnpm exec vitest run --project gen-ui-protocol` (54 tests) and `pnpm exec vitest run --project ui packages/ui/src/components/composites/gen-ui` (89 tests) render every element of fixtures that together use every component and token value, and an unknown prop, an unknown optional token, an unknown container and an unknown leaf each degrade only the affected element.
- AC9 — `chat.gen_ui.enabled` defaults to `true`, and `buildAgentParams.test.ts`, `builtinAgentCapabilities.test.ts` and `buildAgentPrompt.test.ts` offer neither the tool nor the section with it off; in Electron, requests captured at the provider carried `render_ui` and the Inline UI section with the switch on and neither in the next request after turning it off, in an Assistant topic, a Pi Durable session and a Claude Code session, and a topic's existing chart and form still rendered with the switch off.
- AC10 — [#26601](https://github.com/CherryHQ/cherry-studio/pull/26601): protocol tests give a Metric without `tone` the success tone for an upward trend and the error tone for a downward one, with no locale input, and let a set `tone` win; a renderer test checks the resulting `text-success` and `text-error` classes.
- AC11 — [#26601](https://github.com/CherryHQ/cherry-studio/pull/26601): a `packages/ui` test checks one Storybook page per catalog component, its controls and defaults against the schema, and a static Storybook build was captured in light and dark themes with no page errors.
- AC12 — [#26601](https://github.com/CherryHQ/cherry-studio/pull/26601): each of the 59 icon names draws the Lucide icon `GEN_UI_LUCIDE_ICONS` maps it to, a renderer test checks an Icon's tone and that screen readers skip it, and the Storybook capture shows the sizes.
- Pictures — In Electron with DeepSeek V4.1 Flash, web search on and the first version of the section, 30 replies to four questions that do not mention pictures ("想去京都看几个安静的庭院，帮我推荐三个。", "川菜有哪些代表菜？介绍四道。", "水豚是什么？" and "榫卯是什么？") contained 79 pictures, and 78 of them loaded. Twenty replies used the default search setting and ten used the app's own search tool. Two replies about gardens drew a Grid of Cards with an Image each, and the others used Markdown. The picture that failed had an address the model had assembled itself. One reply had no picture, and one ended empty after the model called a search tool that DeepSeek Flash does not support, a fault that predates this section. "闭包是什么？" got no pictures with the earlier wordings. Asked to set three cover files from its workspace side by side, an Agent session drew them with Image from their file paths. `image.test.ts` and `write.test.ts` in `gen-ui-protocol` cover which sources are accepted, `gen-ui-renderer.test.tsx` and `MessageGenUi.test.tsx` cover the placeholder, the alt text and workspace paths, and `assembleSystemPrompt.test.ts` and `buildAgentPrompt.test.ts` cover where the Pictures section appears.
- Revised guidance — In Electron with DeepSeek V4.1 Flash and web search on, six questions that do not mention UI went once to the first shipped guidance and once to the current one. The first drew no UI for any of them. The current one drew UI for five: a form at the end of a long answer for "想去欧洲旅行需要准备什么？", and Cards with an Image each for "欧洲有什么值得去的地方吗？" (nine places), "推荐三部电影", "川菜有哪些代表菜？介绍四道。" and "为我推荐一部电影吧。", where it showed three films and named its first choice. "闭包是什么？" stayed in Markdown. One film poster did not load, because the model wrote an address from memory although a tool had given it a real one. Each question ran once, so the result shows a direction, not a rate. Agent sessions, which get the same two sections, and other models were not run.
