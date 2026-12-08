# Agent Note: Generative UI in conversations

Status: proposed

English | [中文](2026-12-06-generative-ui.zh.md)

## Problem

Models reply in Markdown. Markdown shows text, lists and tables well, but figures meant to be taken in at a glance, such as shares, trends and progress, and status overviews made of several parts read poorly in it. Asking the user to choose among options costs them a round of typing. Cherry Studio has a design system in `@cherrystudio/ui`, but a model cannot use it in a reply.

Two adjacent features do not cover this. HTML code-block previews run markup the model wrote, outside the design system. [MCP Apps](2026-11-24-desktop-mcp-apps.md) host UI that a third-party MCP server ships. Neither lets the model compose Cherry Studio's own components.

The Cherry Studio mobile app displays Agent session tool calls, with their full input, through remote access. Whatever a reply stores must therefore render on mobile as well, including in app versions that are older or newer than the desktop that produced it.

## Proposal

### Protocol

The model calls a `render_ui` tool. Its input is `{ elements }`, a flat list of `{ id, type, props, children? }`, where `children` lists element IDs in display order. Elements that no other element lists as a child are top-level and stack vertically in order. The model lists every parent before its children, so a streaming UI grows from the top.

A Zod definition owns the catalog, and the tool's input schema, structural checks and rendering derive from it. It ships as `@cherrystudio/gen-ui-protocol`, a package under `packages/` published like `remote-protocol`, because mobile renders the same stored input: paired phones receive Agent `render_ui` calls as soon as the tool ships. Desktop main and the renderer import the package, and mobile installs it from npm. The package holds the catalog, both schemas, the structural checks and the platform-neutral logic described below. It depends on Zod only, never on React or json-render. Tool descriptions and prompt text stay in main, and desktop rendering lives in `packages/ui`. json-render's Spec is an internal desktop rendering format that is never stored or transmitted. Only the tool is named `render_ui`; packages, directories and documentation use the feature name gen-ui.

The first catalog has 20 components:

| Group | Components |
|---|---|
| Layout | Stack, Grid, Card, Tabs, Tab |
| Display | Text, Icon, Metric, Badge, Progress, Alert, Table, List, Divider, Chart |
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

Props expose only design tokens: enums such as tone, gap, padding, variant and height, each mapped to a precompiled class. No prop accepts colors, CSS or class names. Tailwind v4 collects classes at build time, so class names written by a model would not take effect. Free styling would also break theme consistency. Semantic tones (info, success, warning, error) appear only on components that carry status: Alert, Badge, Text, Icon and Metric. Structural components stay neutral.

Metric's arrow and delta show green for up and red for down in every interface language. A rise is not always good news, so the model may set Metric's `tone` to color the change by its meaning instead, for example `error` for rising costs.

Red for up and green for down is the Chinese convention for market quotes such as stocks and funds, so price quotes read against it for Chinese readers. A possible extension is a `market` tone that colors a change by the convention of the reader's region. It is outside this Spec's scope. Readers that predate it would ignore the value and fall back to the default colors.

### Persistence and compatibility

The stored record is the tool input exactly as the model sent it, and it is never migrated. Each shipped component, prop and token value must stay readable on desktop and on mobile.

- Writes are strict. The tool's input schema admits only the current catalog, so a model mistake comes back as an error the model can fix.
- Reads are lenient. Rendering a stored input uses a schema derived from the same catalog. It ignores unknown props. It treats an unknown or invalid optional token as its default. It renders the children of an unknown container in place and skips an unknown leaf. A component missing a key prop degrades on its own terms: for example, a Button whose action the reader does not recognize renders disabled. One unreadable element never blanks the rest of the UI.
- The catalog evolves only by addition. A new prop is optional, and its default reproduces the old behavior. An incompatible change requires a new component name. The protocol has no version field.
- Retiring an entry is cheap. The catalog offered to models and the catalog readers recognize may differ, so a retired component or prop leaves the tool schema while readers keep rendering it.
- Desktop and mobile release protocol changes together. How an older mobile app presents UI it cannot read is decided by mobile; this Spec does not design that fallback.

Regression fixtures in the stored format cover every component and every token value. A test fails when a fixture element does not render, and when a component or token value appears in no fixture. The package ships the fixtures, so mobile tests against the same set.

### Offering the tool

- **Switch:** one global setting, on its own Inline UI page in the Built-in Tools group of Settings, governs `render_ui` in Assistant topics and Agent sessions alike. It is on by default. Turning it off withdraws the tool and its prompt section from the next request in Assistant topics and from the next turn in Agent sessions. UI already in a conversation still renders and stays interactive.
- **Assistant topics:** `render_ui` is a built-in tool. While the switch is on, it is offered on every request, never deferred, and approved automatically.
- **Agent sessions:** the in-process `cherry-tools` MCP server registers `render_ui` with the MCP `_meta['anthropic/alwaysLoad']` key. The Claude Agent SDK reads that key natively. Pi Durable reads it only on tools from `cherry-tools`. Those tools stay out of tool search and are offered upfront, so the model can see them. This amends the deferral rule in [Pi Durable MCP tool search discovery](../../implemented/bug-fix/2026-11-13-pi-durable-mcp-tool-search-discovery.md), which the implementation updates. Third-party servers cannot use the key to occupy a Pi prompt, and their tools stay deferred. The Claude Agent SDK applies the key to every server, independently of this change. [#26591](https://github.com/CherryHQ/cherry-studio/issues/26591) tracks other `cherry-tools` tools that should be offered upfront. In Pi Durable only the model can call `render_ui`, not a codemode script: the message draws the UI from the tool call itself, so a call from a script would leave nothing on screen. The built-in Doctor Agent does not offer `render_ui`, because it runs without a message list.
- **Channels:** sessions linked to a channel such as WeChat or Telegram do not offer `render_ui`, because people reading through the channel receive only text. Sessions without a channel offer it, including scheduled tasks. Linking or unlinking a channel rebuilds the session's MCP connection, so the tool set follows the link.

Execution validates only what the schema cannot express: duplicate element IDs or field names, missing children, an element listed as a child more than once or nested inside itself, a Tabs child that is not a Tab, a Tab outside Tabs, a Button placeholder that names a missing field, a default value that is not among its field's options, a Chart series without exactly one value per category, a pie Chart with more than one series, and a negative value in a pie Chart. Readers render each element once even when stored input breaks these rules. On failure the call returns a tool error listing each issue. On success the model receives a short note: the UI is visible, the model should not repeat its contents, and it should end its turn if the UI has Buttons.

### Prompt guidance

The tool description alone seldom leads a model to use the tool unasked. When `render_ui` is offered, the system prompt gains an Inline UI section. It tells the model to use the tool on its own initiative when the answer needs something Markdown cannot show: figures to take in at a glance and status overviews made of several parts. A table, list or text that Markdown shows on its own stays in Markdown, including a comparison of options; Table and List appear only inside a larger UI, and their catalog descriptions repeat this. Explanations, opinions, short answers and code stay in prose, and at most a sentence goes around the UI. Agent sessions direct questions to the runtime's AskUserQuestion tool instead of fields and Buttons. Assistant topics collect choices with fields and Buttons in a Card.

### Rendering

The message list shows a `render_ui` call as part of the reply, not as a tool card. While the call streams, the renderer parses the partial input and draws each element once it parses. A placeholder holds the space until the first element arrives. Runtimes that do not stream tool input render the UI when the call completes. A failed call shows as an ordinary tool card that lists the issues the model received.

The package also owns the platform-neutral rendering logic, so that desktop and mobile behave alike:

- tool-name recognition, including the MCP-prefixed names used in Agent sessions;
- building the tree, with a Stack around several top-level elements;
- a Card around a UI that has form fields but no Card;
- formatting field values and checking required fields;
- choosing the color of a Metric's change;
- the Lucide icon that draws each icon name.

Desktop rendering lives in `packages/ui`, beside the components it maps to. json-render turns protocol elements into `@cherrystudio/ui` components that follow the current theme. Only the desktop app consumes that package, because mobile has its own UI package, so taking on json-render and the protocol package costs no other consumer. For the same reason, the ECharts-based Chart moves from the app into `packages/ui`, and the usage statistics page imports it from there. The app keeps only the conversation wiring: parsing streamed input, holding drafts, sending messages and the message list.

### Documentation

The Storybook in `packages/ui` gains a Gen UI section with one page per catalog component.

- Story arguments are the component's protocol props. Controls for tokens and other enums come from the protocol's Zod schema, so the documented values always match what a model may send.
- Stories render through the production renderer, so each page shows what users see in a conversation.
- Page descriptions come from the catalog's descriptions rather than separate prose.
- Pages switch between light and dark themes.
- The stored-format fixtures appear as examples of complete UIs.

### Interaction

Fields and Buttons form a lightweight form. Clicking a Button sends its `message` as the user's next message, with each `{name}` replaced by that field's value. A CheckboxGroup contributes the selected options joined by ", ". The click may come several turns later, so the tool description requires a message that makes sense on its own.

- Every UI in the conversation stays interactive. Controls are disabled only while the UI streams, while a reply is generating, and on surfaces that cannot send messages, such as read-only history and embedded message lists.
- A Button stays disabled until every required field has a value. A UI can be submitted any number of times.
- Unsent input is held in the renderer's memory cache under the tool call ID. It survives scrolling away, collapsing, and switching conversations, and it is lost when the app restarts.

### Delivery

1. This Spec, the protocol package and desktop rendering: the catalog, strict and lenient schemas, structural checks, platform-neutral logic, fixtures and release wiring; rendering in `packages/ui`, including the Chart move; and the Storybook documentation.
2. Integration: the tool in Assistant topics and Agent sessions, the global switch, the upfront loading rule in Pi Durable, channel gating, prompt sections, rendering and interaction. This layer also updates the Pi Durable tool search note.

## Alternatives considered

- **A2UI.** It keeps every visual decision away from the model. Design tokens give the model enough control over layout and emphasis while keeping it inside the design system.
- **OpenUI (Thesys).** Its model output is a custom line-oriented language that it claims is about half the size of JSON. Mainstream models are trained to write JSON tool arguments. A custom language must be learned from the prompt, and the documentation shows no data for weaker or local models, which Cherry Studio supports. It is designed for reply text rather than tool arguments. Its built-in tool queries from the UI would bypass the model loop and tool approval. A comparison experiment was dropped in favor of this design.
- **UI in a Markdown code block instead of a tool call.** A tool call gives schema validation, a structural error that the model can fix in the same turn, streaming arguments, and the same path in Assistant topics and Agent sessions.
- **Drawing a table on its own through `render_ui`.** In evaluations with DeepSeek V4.1 Flash, 17 of 41 calls drew little more than one table, including every product comparison. Cherry Studio already renders Markdown tables, which cost fewer tokens and copy and export as text.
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
- **A switch per assistant and per Agent, or a global switch with per-item overrides.** The cost is the same fixed overhead on every request, and inline UI is a presentation preference rather than a per-conversation choice. One global switch covers that need without adding toggles to the composer and to Agent settings.

## Acceptance criteria

- AC1 — In an Assistant topic, asking for a breakdown of figures, such as monthly spending by category, produces a `render_ui` call that renders inline with Cherry Studio components in both light and dark themes, with elements appearing while the call streams. (verification: Electron)
- AC2 — Pi Durable and Claude Code Agent sessions offer `render_ui` without tool search and render its result inline. Other `cherry-tools` tools and third-party tools carrying the always-load key stay deferred in Pi Durable, and Pi Durable codemode scripts cannot call `render_ui`. (verification: unit | Electron)
- AC3 — A channel-linked Agent session and the built-in Doctor Agent offer neither `render_ui` nor the Inline UI prompt section. A session without a channel, including a scheduled task, offers both. (verification: unit)
- AC4 — Duplicate element IDs or field names, missing children, an element listed twice or nested inside itself, a misplaced Tab or Tabs child, a Button placeholder naming a missing field, a default value outside its field's options, a Chart series without exactly one value per category, a pie Chart with more than one series, and a negative value in a pie Chart each return a tool error that lists the issue, and the call shows as an ordinary tool card. (verification: unit | renderer)
- AC5 — With DeepSeek V4.1 Flash, Assistant topics and Pi Durable Agent sessions call `render_ui` for at least four of five visual prompts (a spending breakdown, a team progress summary, a six-month weight trend, a project status overview, a purchase that needs the user's requirements) and for at most one of five Markdown prompts (a product comparison, a career tradeoff, a concept explanation, a code snippet, a translation). In Agent sessions the purchase prompt asks through AskUserQuestion instead, which counts toward the four. Claude Code Agent sessions run the same prompts, and their results are reported without a threshold. (verification: Electron)
- AC6 — Clicking a Button sends the filled message as a user message. A Button stays disabled until required fields have values. Every UI in the conversation remains usable, is disabled while a reply generates, and can be submitted repeatedly. Surfaces that cannot send render the UI with disabled controls. (verification: renderer | Electron)
- AC7 — Unsent input survives scrolling away, collapsing and switching conversations, and is gone after an app restart. (verification: Electron)
- AC8 — Fixtures covering every component and token value render every element. In stored input, an unknown prop, an unknown optional token, an unknown container and an unknown leaf each degrade only the affected element while the rest renders. (verification: unit | renderer)
- AC9 — The switch is on by default. With it off, Assistant topics and Agent sessions offer neither `render_ui` nor the Inline UI prompt section from their next request or turn, and UI already in conversations still renders. (verification: unit | Electron)
- AC10 — Without `tone`, a Metric's upward trend shows green and its downward trend red, whatever the interface language. With `tone`, the change shows that tone's color. (verification: unit | renderer)
- AC11 — Storybook has a Gen UI page for every catalog component. Its controls offer exactly the schema's token values with their defaults, and it renders in light and dark themes. (verification: unit | Storybook)
- AC12 — An Icon draws the Lucide icon the protocol maps its name to, in its size and tone, and screen readers skip it. (verification: unit | renderer)

## Risks

- **Permanence.** Every shipped component, prop and value must render forever on desktop and mobile, so the first catalog is deliberately small. Card padding and Text weight and tone remain under observation before release. Removing them from the tool schema later costs little, because readers keep accepting them.
- **Request size.** The tool schema and description add about 13,000 characters to every request that offers the tool, roughly 3,300 tokens, and the prompt section adds about 730 characters. Assistant topics pay this on every request while the switch is on. Prompt caching offsets the cost on providers that support it, and users who do not want the cost turn the switch off.
- **Model variance.** The evaluation measured a single model. Weaker models may produce invalid structures or overuse UI. Structural errors go back to the model, and lenient reading keeps valid parts visible.
- **Dependency maturity.** json-render 0.23 is pre-1.0 and pinned exactly. Its API churn stays inside the desktop rendering in `packages/ui`, because neither the stored format nor mobile depends on it.
- **Claude Code runtime.** The runtime is being retired. It receives the tool through the SDK's native always-load support and has no runtime-specific work beyond that. Its system prompt carries Claude Code's own instructions and, for a new Agent, the bootstrap guidance. In the evaluation it drew UI less often than the other runtimes, so AC5 reports its results without a threshold.
- **Malformed arguments.** In Agent sessions, the API gateway ends the turn when a tool call's arguments are not valid JSON, for every tool ([#25237](https://github.com/CherryHQ/cherry-studio/issues/25237)). The structural checks and same-turn correction cover only input that parses. `render_ui` input is long and nested, so it is more exposed: one of about six Pi Durable calls in the evaluation failed this way. This feature makes no guarantee for that case and waits for the gateway fix.
