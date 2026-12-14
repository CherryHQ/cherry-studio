# Agent Note: Generative UI as a reply fence read by one protocol core module

Status: proposed

English | [中文](2026-12-14-gen-ui-reply-fence-and-core-module.zh.md)

Partly supersedes [Generative UI in conversations](../../implemented/feature/2026-12-06-generative-ui.md): the `render_ui` tool, its offering rules, tool-error correction, the Button rule and json-render rendering give way to a `gen-ui` fence in the reply and one core module. The component catalog, token-only props, lenient reading, permanence, fixtures, Images, Button messages and the global switch stay as that note decides. It also removes `render_ui` from [Pi Durable MCP tool search discovery](../../implemented/bug-fix/2026-11-13-pi-durable-mcp-tool-search-discovery.md), whose always-load mechanism stays for other `cherry-tools` tools.

## Problem

Generative UI shipped in v2.2.8 (2026-12-10) as the `render_ui` function tool, on by default. A UI is part of the answer, but it travels through the tool channel, and the costs follow from that choice rather than from the protocol:

- Every request that offers the tool carries its schema and description, measured at 13,872 and 1,034 characters, plus a 960-character prompt section: about 15,900 characters whether or not the reply draws anything.
- A function tool on the request makes Gemini models before 3.1 lose Google Search on the Gemini and Vertex providers, because they cannot mix native and function tools. The composer predicts the route from MCP alone, so its search button still shows search as available.
- The tool has an `execute` and no stop condition, so every drawn UI costs one more full-context model step, and the result note has to tell the model not to repeat the UI and to end its turn.
- Only models that consume tools get it. Every runtime needs its own wiring: the AI SDK tool, the `cherry-tools` MCP registration, the always-load exception in Pi tool search, `callers: ['model']` against codemode, the Claude Code subagent guard, the Pi child-thread denial, the isolated child-task exclusion and an approval policy entry. Twenty-one main-process files carry it.
- The UI lives in a tool part, outside the reply text. Copy, export, topic naming, saving to a knowledge base and message references read text parts only, so they get nothing from it.

Building the UI is also spread across the app, two packages and main. The app parses partial tool arguments with partial-json. The protocol package reads leniently and builds an intermediate view. `toRenderSpec` in `packages/ui` decides Tab labels, whether an Image is still being written and Table cell order, which are platform-neutral. The desktop components call `genUiMetricTone`, `composeGenUiMessage` and `genUiImageSource` themselves, and main adds the local-image rule outside the package. The package exports about twenty helpers that each reader must combine correctly, so a second reader such as Mobile would reimplement the same decisions. json-render, pinned at 0.23, only walks the tree and isolates element errors, while costing a second spec format, an `as unknown as` catalog cast and a guard against its `$`-expression resolution.

Two facts lower the cost of changing course. The Mobile app has not adopted the package: `cherry-studio-app` does not depend on `@cherrystudio/gen-ui-protocol`. The tool adapters set no `strict` mode, so the tool channel does not constrain decoding either; its validation already happens after the model has written the input.

## Proposal

### Delivery: a fence in the reply

The model writes a UI as a fenced code block with the language `gen-ui` anywhere in its Markdown answer. The body is the same JSON the tool took, `{"elements": [...]}`, so one reader handles new fences and stored `render_ui` inputs. Readers also accept a bare element array. A reply may hold several fences; each is an independent UI whose field names are its own.

- No tool is offered. Requests lose the `render_ui` schema, the extra step after a drawn UI, and every per-runtime registration, guard and denial listed above.
- The Inline UI prompt section teaches the fence: when to draw, the format, a catalog index generated from the Zod catalog with one line per component, and one example. It stays within 8,000 characters. Agent sessions keep directing questions to AskUserQuestion.
- The section appears when the global switch is on, the conversation can draw and send (it has a topic and is not a one-shot window), the session is not linked to a channel, the request is not an isolated child task or the Doctor Agent, and the model is not on the Inline UI blocklist. Function-calling support is no longer required.
- The blocklist lives with prompt assembly in main and starts from the evaluation in AC14. A model is listed when its replies fail the bar there.
- `chat.gen_ui.enabled` keeps its meaning, now for the section alone, and stays on by default.
- The message's Markdown code-block routing (`src/renderer/components/chat/messages/markdown/CodeBlock.tsx`) sends `gen-ui` fences to the gen-ui view. While the fence is open the UI streams; the element written last is the one whose values may be cut short. Once complete, a fence that does not parse, or from which no element renders, shows as an ordinary code block.
- Unsent field values are cached under the message ID and the fence's index in the message.
- Stored `render_ui` parts keep rendering inline and interactive through the same core, forever. Only new requests stop offering the tool.

### The core module

`@cherrystudio/gen-ui-protocol` becomes one deep module. Its interface is four entries; everything else is internal.

| Entry | Takes | Returns | Absorbs |
| --- | --- | --- | --- |
| Read | A source (fence body or partial tool arguments as a string, or a stored input object) and whether it is complete | A resolved document, or nothing until an element can render | partial-json parsing, lenient reading, tree building, the Stack and Card wrappers, Tabs pruning and the element written last |
| Form | A document and the current field values | Each field's effective value and, for each Button, whether it is enabled and the message it sends | Placeholder parsing, value formatting, defaults and the required rule |
| Text | A document | Markdown | The text form used wherever a UI cannot be drawn |
| Check | An input and what the conversation can show, such as local images | The structural issues | The strict schema, the structural checks and the local-image rule now in main |

A resolved document is plain data: a root, nodes by ID with defaults filled in, children, the fields, and each node's platform-neutral decisions already made. A Tabs node carries its Tab labels. An Image node carries its source kind (URL, file or refused) and whether it waits for a complete address. A Table node carries its cells in column order. A Metric node carries the tone of its change. An Icon node carries its Lucide name.

The Form entry is a pure function: the adapter keeps field values in its own state and asks for Button states after each change. A Button is enabled when every required field that its message references has a value, so a Button that references no field, such as one that skips the question, is always enabled. Placeholders still name fields as `{name}`.

The Text entry writes Card and Tab titles in bold before their content. Text, Metric (`label: value (delta)`), Progress (`label: N%`), Alert (a quote), Table and List become their Markdown forms. A Chart becomes a table of categories by series. An Image with a URL becomes a Markdown image with its alt text; any other Image becomes its alt text. Fields, Buttons, Icons and Dividers are left out. Text derives on demand from the same reader, so no second copy is stored.

The package keeps exporting the catalog (Storybook controls read its Zod schema), the catalog index for the prompt, the fence language, tool-name recognition for stored parts, and the types. The strict input schema stays exported for the `render_ui` tool until layer 4 removes it. The other helpers leave the public surface. This is a breaking 0.x release; Desktop is its only consumer today.

### Adapters

An adapter maps resolved node types to components and keeps field values; it makes no decision the core can make.

- Desktop (`packages/ui`) renders the document recursively with `@cherrystudio/ui`, wraps each element in its own error boundary, and drops `@json-render/core` and `@json-render/react`. Storybook keeps one page per component and the fixtures as examples.
- Mobile, when it adopts generative UI, renders the same documents with its own UI package. It reads fences and stored `render_ui` parts the same way.
- The renderer's text boundaries apply the Text entry: `getRenderableTextContent` replaces each `gen-ui` fence in a text part with its Markdown and gives a stored `render_ui` part its Markdown. Copy, export, topic naming, saving to a knowledge base and message references all go through it. An unparseable fence stays as written.

```text
model reply (Markdown text) ──► text part ── gen-ui fence body ─┐
stored render_ui part (v2.2.8) ── tool input ───────────────────┤
                                                                ▼
                         @cherrystudio/gen-ui-protocol: Read ─► document
                                                                   │
                 ┌─────────────────────────────┬───────────────────┴───┐
                 ▼                             ▼                       ▼
   Desktop adapter (@cherrystudio/ui)   Mobile adapter (own UI)       Text ─► copy · export · naming · knowledge · references
                 │                             │
                 └──── field values ──► Form ◄─┘ ──► Button states
```

### Compatibility rules

The catalog still grows only by addition, and stored inputs and fences stay readable forever. Two limits are now written down in the package README:

- A required enum or a required numeric range cannot widen. An older reader rejects the unknown value and drops the whole element; a Chart with a new `type` would vanish. A wider choice needs a new optional prop or a new component.
- A Button message cannot contain a literal `{…}`: the reader treats it as a placeholder, and no escape can be added that older readers would honor.

### Delivery

1. This Spec.
2. The core module and the Desktop adapter: the four entries, the resolved document, the new Button rule, the protocol tests rewritten against the entries, and the Desktop renderer moved off json-render. The app's `render_ui` path reads through the Read entry. A minor changeset records the breaking 0.x release, and the generative UI note is updated for the new rendering and Button rule. Covers AC1–AC5 and AC8.
3. Fence rendering and text boundaries: `gen-ui` fences render in messages with their drafts, and `getRenderableTextContent` applies the Text entry to fences and stored parts. Covers AC6 and AC7.
4. The delivery switch: the Inline UI section teaches fences with the generated index, requests stop offering `render_ui`, the per-runtime tool wiring is deleted, `genUiEnabled` leaves the Gemini web-route signal, and the blocklist starts from the evaluation. This layer updates the superseded notes for the delivery and moves this note to implemented. Covers AC9–AC15.

## Alternatives considered

- **Keep the tool and fix each symptom.** Yielding the tool to Gemini search, adding a text fallback and scoping the Button rule would each work, but the request would keep its per-request schema, the extra step after every UI and the per-runtime wiring, and the next provider constraint or runtime would pay again.
- **Offer both a tool and a fence, as LobeChat does.** LobeChat needs its tool to post cards to channels and gates inline fences by model. Cherry Studio posts no cards to channels, and two delivery paths would double the prompt and the test matrix. LobeChat's activator prompt itself tells models not to load the card tool when inline visuals are available.
- **Load the tool on demand.** The previous evaluation recorded Pi Durable calling a deferred `render_ui` for none of five structured prompts and four of five once it was offered upfront.
- **Adopt A2UI.** Its value is interoperability with agents outside the app, and Cherry Studio has no outside UI producer; MCP Apps covers third-party UI. Its data binding and functions cost more tokens and are harder for the weaker and local models Cherry Studio supports, and LobeChat's own inline path replaced A2UI's message envelope with a plain component array. The earlier note's reason, that A2UI keeps every visual decision away from the model, does not hold for catalogs such as LobeChat's. A later A2UI input adapter at the Read entry would leave every reader unchanged.
- **Keep json-render.** It contributes a tree walk and per-element error boundaries. The Desktop adapter can do both directly, which removes the second spec format, the catalog cast, the `$`-expression guard and a pinned pre-1.0 dependency.
- **Store a text fallback with each UI, as LobeChat stores `fallback`.** Deriving text from the same reader on demand leaves no second copy to drift, and every text boundary already depends on the package.
- **Lock a UI after its first submission, as LobeChat does.** Not adopted: the earlier note's decision that every UI stays interactive and may be submitted again still holds.
- **Rely on constrained decoding to keep the tool.** The tool adapters set no `strict` mode today, so the tool channel does not guarantee valid input either.

## Acceptance criteria

- AC1 — The package's public interface is the Read, Form, Text and Check entries plus the catalog, catalog index, fence language, tool-name recognition and types, and, until layer 4, the tool input schema; a stored `render_ui` input, a complete fence body and a partial fence body read through the Read entry into documents whose Tab labels, Image source kind and pending state, Table cells, Metric tone and Icon Lucide name are already decided (verification: unit)
- AC2 — Every fixture renders every element as written through the Read entry, and an unknown prop, an unknown optional token, an unknown container and an unknown leaf each degrade only the affected element (verification: unit)
- AC3 — A Button is enabled exactly when every required field its message references has a value, and a Button whose message references no field is enabled while another required field is empty (verification: unit)
- AC4 — The Text entry turns each fixture into Markdown that carries every Text, Metric, Progress, Alert, Table, List and Chart value and leaves out fields, Buttons, Icons and Dividers (verification: unit)
- AC5 — `packages/ui` no longer depends on `@json-render/core` or `@json-render/react`, and a component that throws while rendering blanks only its own element (verification: renderer)
- AC6 — A `gen-ui` fence renders inline at its place in the reply while streaming and once complete, keeps unsent values after it unmounts per message and fence index, and shows as an ordinary code block when it does not parse once complete (verification: renderer and Electron)
- AC7 — Copying, exporting, naming a topic, saving to a knowledge base and referencing a message take a message's `gen-ui` fences and stored `render_ui` parts as their Markdown text (verification: renderer)
- AC8 — A `render_ui` part stored by v2.2.8 still renders inline and its Buttons still send messages (verification: renderer and Electron)
- AC9 — With the switch on, Assistant topic and Agent session requests carry no `render_ui` tool and an Inline UI section of at most 8,000 characters; with it off they carry neither (verification: unit and Electron)
- AC10 — A reply that draws a UI completes in one model step where the tool path took two (verification: Electron request capture)
- AC11 — Gemini 2.5 Flash on the Gemini provider with web search on and no other function tool sends Google Search together with the Inline UI section (verification: unit and Electron)
- AC12 — A model served without function calling receives the Inline UI section and its reply draws a UI (verification: unit and Electron)
- AC13 — Channel-linked sessions, the Doctor Agent, one-shot windows, isolated child tasks and blocklisted models receive no Inline UI section (verification: unit)
- AC14 — With the previous note's five visual and five Markdown prompts, DeepSeek V4.1 Flash and Gemini 2.5 Flash in Assistant topics and a Pi Durable session, and the verifier's local model in an Assistant topic, a listed model draws UI for at least four of five visual prompts and none of the Markdown prompts, the evidence reports each model's share of fences that failed to parse, and a model below the bar enters the blocklist (verification: Electron evaluation)
- AC15 — The package README and the generative UI notes state that a required enum or numeric range cannot widen and that a Button message cannot contain a literal `{…}` (verification: docs gate)

## Risks

- **Fragile assumption: models write valid fence JSON without a schema or a same-turn correction.** If they do not, UIs degrade or show as code. Per-element lenient reading limits the damage to the faulty element, an unparseable fence stays visible as code rather than vanishing, and AC14 keeps models that fail the bar out through the blocklist. Rollback is reverting layer 4: fences written in the meantime still render through layers 2 and 3, and no stored data changes.
- **No structural feedback reaches the model.** A mistake shows as a degraded element instead of an error the model fixes in the same turn. The Check entry remains for tests and the evaluation.
- **Inherited prompts.** A Claude Code subagent or a forked Pi Durable child task that inherits the parent's prompt may write a fence into text its parent reads. Nothing denies it any more; the section tells the model to draw only in replies the person reads.
- **Readers that predate fences.** Mobile versions released before its adoption, and any other Markdown reader, show the fence as a JSON code block.
- **Explaining the format.** A reply that shows a `gen-ui` example renders it as UI; an example meant as code needs another fence language.
- **Breaking package release.** The public interface shrinks. Desktop is the only consumer and changes in the same layer; the Mobile app has not adopted the package.
- **Fixed prompt cost.** With the switch on, every request still carries the section, at most about half of today's tool cost.
