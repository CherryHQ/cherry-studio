# Agent Note: One protocol core module and one offering rule for `render_ui`

Status: implemented

English | [中文](2026-12-14-gen-ui-protocol-core-module.zh.md)

Partly supersedes [Generative UI in conversations](../../implemented/feature/2026-12-06-generative-ui.md): its Button rule and the list of rendering helpers the package exports give way to four entries and a narrower Button rule. The `render_ui` tool, the catalog, lenient reading, permanence, the offering rules, json-render rendering and the global switch stay as that note decides.

[GenUI composition and interaction](../../proposed/architecture/2026-12-27-gen-ui-composition.md) proposes richer children and actions alongside the existing message contract. The current write and history rules still apply.

## Problem

Generative UI shipped in v2.2.8 (2026-12-10) as the `render_ui` function tool. The tool stays: it gives a UI its own message part, so every reader of reply text stays correct without knowing about UI, and its structural checks let a model fix a UI in the same turn. Three costs remain inside that design.

Building a UI is spread across the app and two packages. The app parses partial tool arguments with partial-json. The protocol package reads leniently and builds an intermediate view. `toRenderSpec` in `packages/ui` decides whether an Image is still being written, which every reader needs. The desktop components call `genUiMetricTone`, `composeGenUiMessage` and `genUiImageSource` themselves. The package exports about twenty helpers that each reader must combine correctly, so a second reader such as Mobile would reimplement the same decisions.

A Button stays disabled until every required field in its UI has a value, even when its message references none of them. A Button that skips the question stays disabled until the form it skips is filled in.

The offering rule is only partly in one place. `resolveAgentMcpToolExposure` in `builtinAgentCapabilities.ts` already combines the switch, channel linking and the Doctor Agent for Claude Code and Pi Durable. Around it, main still reads `chat.gen_ui.enabled` in seven places (`agentMcpServers.ts`, `agentPromptPreview.ts`, `buildAgentParams.ts`, `agentSessionWarmup.ts`, `settingsBuilder.ts`, `durableDesktop.ts` and `piConnectionSignature.ts`). Assistant topics decide their own conditions in `buildAgentParams.ts`: a topic must exist and the request must not be a one-shot window. Claude Code and Pi Durable each match the agent's own `disabledTools` against the tool with their own matcher (`isToolDisallowed` in `settingsBuilder.ts`, `isPiToolDisabled` in `piPrompt.ts`). Claude Code and Pi Durable each derive the tool's runtime name and decide whether the Inline UI section applies (`settingsBuilder.ts`, `piPrompt.ts`), and each deny a subagent's call (`guardRules.ts`, `piApprovalFacts.ts`). A change to who may draw has to be repeated in every runtime.

## Decision
### The core module

`@cherrystudio/gen-ui-protocol` becomes one deep module. Its interface is four entries; everything else is internal.

| Entry | Takes | Returns | Absorbs |
| --- | --- | --- | --- |
| Read | Tool arguments, either the partial string as it streams or a stored input object, and whether they are complete | A resolved document, or nothing until an element can render | partial-json parsing, decoding an `elements` array encoded as a string, lenient reading, holding back half-written components, tree building, the Stack and Card wrappers, Tabs pruning and the element written last |
| Form | A document and the current field values | Each field's effective value and, for each Button, whether it is enabled and the message it sends | Placeholder parsing, value formatting, defaults and the required rule |
| Text | A document | Markdown | The text form used wherever a UI cannot be drawn |
| Check | A tool input the tool's input schema has accepted, and what the conversation can show, such as local images | A typed issue list (`GenUiIssue[]`) | The structural checks and the local-image rule |

A resolved document is plain data: a root, nodes by ID with defaults filled in, children, the fields, and each node's platform-neutral decisions already made. An Image node carries its source kind (URL, file or refused) and whether it waits for a complete address, and a Chart node whether it waits for the rest of its series. A Grid node counts the children that have nothing to show yet, which stays 0 once the input is complete. A Metric node carries the tone of its change. Every other node keeps the props the model wrote; an Icon keeps its meaning-based name.

The Form entry is a pure function: the adapter keeps field values in its own state and asks for Button states after each change. A Button is enabled when every required field that its message references has a value and the filled message is not blank, so a Button that references no field is enabled while other required fields are empty. A Button that references a field the UI lacks stays disabled, and the adapter still disables every Button while the reply is generating. Placeholders still name fields as `{name}`.

The Text entry writes Card and Tab titles in bold before their content. Text, Metric (`label: value (delta)`), Badge (its label), Progress (`label: N%`), Alert (a quote), Table and List become their Markdown forms. A Chart becomes a table of categories by series. An Image with a URL becomes a Markdown image with its alt text; any other Image becomes its alt text. Fields, Buttons, Icons and Dividers are left out. Text derives on demand, so no second copy is stored. Copy and export apply it to stored `render_ui` parts in a separate change for [#26798](https://github.com/CherryHQ/cherry-studio/issues/26798), coordinated with [#27146](https://github.com/CherryHQ/cherry-studio/pull/27146).

Both `render_ui` entry points declare the strict input schema, so the tool framework rejects a malformed input before the tool runs. The tool then runs the Check entry and keeps returning a tool error that lists each issue in English, so the model can correct the UI in the same turn. The renderer reads the same typed issues to show the failure in the interface language.

The package keeps exporting the catalog (Storybook controls read its Zod schema), the strict tool input schema, the repair that decodes an `elements` array encoded as a string before validation (`repairGenUiInput`, used by the tool adapters), tool-name recognition, the issue formatter, the `GEN_UI_LUCIDE_ICONS` reference map and the types. Icon names stay meaning-based; Lucide is the icon set both apps use today, and the map is a reference for them, not part of the document. The other helpers leave the public surface. This is a breaking 0.x release; Desktop is its only consumer today.

### Adapters

An adapter maps resolved node types to components and keeps field values; it makes no decision the core can make.

- Desktop (`packages/ui`) keeps rendering through json-render. `toRenderSpec` maps the resolved document, and the components stop calling protocol helpers. The conversions json-render needs stay in `toRenderSpec`: Tabs receive their Tab labels because json-render hands them already rendered children, and Table rows become cells in column order so model-written objects never reach json-render's `$` expressions. The protocol makes no conversion for json-render. Desktop keys its icon table by meaning-based name. Whether to keep json-render is a separate discussion.
- Mobile, when it adopts generative UI, renders the same documents with its own UI package.

```text
render_ui tool arguments (streaming or stored)
            │
            ▼
@cherrystudio/gen-ui-protocol: Read ─► document ─┬─► Desktop adapter (json-render + @cherrystudio/ui)
                                                 ├─► Mobile adapter (own UI)
                                                 └─► Text ─► copy · export (#26798)
field values ─► Form ─► Button states
tool input ─► Check ─► tool error for the model
```

### One offering rule in main

`resolveAgentMcpToolExposure` is extended to own whether a request offers `render_ui` and what the model is told; no second module is added:

- It reads `chat.gen_ui.enabled` once per request or session build; the seven reads above go through it.
- It decides whether the tool and the Inline UI section apply from the facts each runtime passes: the conversation can draw and send (for an Assistant request, a topic exists and the request is not a one-shot window), the session is not linked to a channel, the request is not a selection action window, an isolated child task or the Doctor Agent, and the agent has not disabled the tool in its `disabledTools`.
- It builds the Inline UI section from the name the runtime gives the tool, so Claude Code and Pi Durable stop deciding the section themselves.
- It owns the subagent denial and its reason. `guardRules.ts` and `piApprovalFacts.ts` ask it instead of matching the tool name themselves.

Each runtime keeps only what differs between runtimes: how it names an MCP tool and how it registers one. The offering rules themselves do not change.

### Decisions kept

A function tool on the request makes a Gemini model lose Google Search on the Gemini and Vertex providers unless it can mix native and function tools. Which models can is an exact allowlist in the provider registry (`SERVER_TOOL_FUNCTION_MIXING_MODEL_IDS`), not a version boundary: it holds only Gemini 3 and later models, but not every later one. This is a deliberate tradeoff: no compatibility path is added for models off the list, and the list grows with the registry. The generative UI note gains this line.

### Compatibility rules

The catalog still grows only by addition, and stored inputs stay readable forever. Two limits are now written down in the package README:

- A required enum or a required numeric range cannot widen. An older reader rejects the unknown value and drops the whole element; a Chart with a new `type` would vanish. A wider choice needs a new optional prop or a new component.
- A Button message cannot contain a literal `{…}`: the reader treats it as a placeholder, and no escape can be added that older readers would honor.

### Delivery

1. This Spec.
2. The core module: the four entries, the resolved document, the new Button rule, the protocol tests rewritten against the entries, the `render_ui` tool checking through the Check entry, and the Desktop adapter mapping documents onto json-render. A minor changeset records the breaking 0.x release, and the generative UI note is updated for the entries and the Button rule. Covers AC1–AC6 and AC9.
3. The offering rule: `resolveAgentMcpToolExposure` extended to own the switch, the offering conditions, the Inline UI section and the subagent denial, used by Assistant topics, Claude Code and Pi Durable. This layer adds the Gemini line to the generative UI note and moves this note to implemented. Covers AC7 and AC8.

## Alternatives considered

- **Deliver the UI as a `gen-ui` fence in the reply text.** An earlier version of this Spec proposed it, to drop the tool schema (about 1,500 tokens net after the prompt section), the extra model step after a drawn UI and the function-calling requirement. Review rejected it. Every reader of reply text would receive the fence as raw JSON unless it strips it: a scheduled task subscribed to a channel sends its reply text to the chat (`runAgentTask.ts`), and completion notifications, topic naming and the message search index read text parts directly. Each new text reader would have to remember the same. The fence also loses the tool error that lets a model correct a UI in the same turn. In Electron with DeepSeek V4.1 Flash, the fence drew UI for five of five visual prompts and none of five Markdown prompts in Assistant topics, the same as the tool, so it bought no better behavior.
- **Remove json-render now.** It contributes a tree walk and per-element error boundaries, and the Desktop adapter could do both directly. It stays out of this change so it can be discussed on its own.
- **Keep the helpers public.** Every reader would keep combining about twenty helpers, and Mobile would repeat the decisions the Desktop components make.
- **Decide json-render's conversions in the protocol.** Tab labels and column-ordered cells exist only because of json-render's limits. Other readers read child nodes and row values directly, and removing json-render later would need another breaking release.
- **A new main-process module for the offering rule.** `resolveAgentMcpToolExposure` already combines the Agent-side conditions for Claude Code and Pi Durable; a second module would split the rule again.
- **Store a text fallback with each UI.** Deriving text from the same reader on demand leaves no second copy to drift.

## Verification
- AC1 — The package's public interface is the Read, Form, Text and Check entries plus the catalog, the tool input schema, the encoded-input repair, tool-name recognition, the issue formatter, the Lucide reference map and types; a stored `render_ui` input, one whose `elements` array is encoded as a string, and partial tool arguments read through the Read entry into documents whose Image source kind and pending state, Chart pending state, Grid waiting count and Metric tone are already decided, while every other node, Tabs, Table and Icon included, keeps the props as written (verification: unit)
- AC2 — Every fixture renders every element as written through the Read entry, and an unknown prop, an unknown optional token, an unknown container and an unknown leaf each degrade only the affected element (verification: unit)
- AC3 — A Button whose message references no field is enabled while another required field is empty; a Button stays disabled while a required field its message references is empty, when its filled message is blank, when it references a field the UI lacks, and while the reply is generating (verification: unit and renderer)
- AC4 — The Text entry turns each fixture into Markdown that carries every Text, Metric, Badge, Progress, Alert, Table, List and Chart value and leaves out fields, Buttons, Icons and Dividers (verification: unit)
- AC5 — `render_ui` returns a tool error listing each typed issue the Check entry reports, including a local image the conversation cannot show, and an input without issues draws as before (verification: unit)
- AC6 — A `render_ui` part stored by v2.2.8 still renders inline through json-render, and its Buttons still send messages (verification: renderer and Electron)
- AC7 — Main reads `chat.gen_ui.enabled` in one place, and Assistant topics, Claude Code and Pi Durable get the tool and the Inline UI section from the extended `resolveAgentMcpToolExposure` under the existing rules: offered with the switch on; withheld with it off, in channel-linked sessions, Assistant requests without a topic or in a one-shot window, selection action windows, isolated child tasks, the Doctor Agent and an agent whose `disabledTools` lists the tool (verification: unit and Electron)
- AC8 — A Claude Code subagent's and an inheriting Pi Durable child task's `render_ui` call are denied by the same rule with the same reason (verification: unit)
- AC9 — The package README and the generative UI note state that a required enum or numeric range cannot widen and that a Button message cannot contain a literal `{…}` (verification: docs gate)

## Consequences
- **Breaking package release.** The public interface shrinks. Desktop is the only consumer and changes in the same layer; the Mobile app has not adopted the package.
- **A moved decision changes what users see.** Moving the Image and Chart pending states and the Grid waiting count from `toRenderSpec` and the view builder into the reader could change a rendered UI. AC2 renders every fixture through the new path, and AC6 checks stored parts in Electron.
- **One rule becomes a dependency of every runtime.** A mistake in the offering rule now reaches all runtimes at once. The rule's tests cover each runtime's facts in one place, which is also what makes the mistake visible.
