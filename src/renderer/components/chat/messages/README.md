# Message Components Design Rules

This directory contains the shared message display component family for Home, Agents, History, Quick Assistant, and other chat-like surfaces.

The goal is one reusable message UI implementation with page-specific data and capabilities injected through adapters and providers.

## Scope

This directory owns message display only:

- message list orchestration
- virtual scrolling, position restoration, and scroll ownership
- message grouping and multi-message layout
- message frame, header, content, footer, and actions
- message block rendering
- tool call rendering
- markdown rendering used by messages
- message-list provider contracts

This directory must not own page shell concerns:

- input/composer UI
- top navigation
- left resource lists
- right panes
- settings panels
- Home topic tabs
- Agent session sidebars

Page-only UI should stay in the page directory. If a component is only a Home or Agent adapter, keep it in `adapters/` or move it back to the page side.

## Directory Layout

- `MessageList.tsx` and `MessageListProvider.tsx`: public list entry and context provider.
- `types.ts`: stable contract for `state / actions / meta`.
- `list/`: list behavior such as grouping, virtual scrolling, selection, and sibling navigation.
- `frame/`: message skeleton such as frame, header, content, editor, footer actions, tokens, attachments.
- `blocks/`: message parts and content blocks.
- `tools/`: tool call rendering, split by source or capability.
- `markdown/`: markdown renderer and markdown-only support components/plugins.
- `stream/`: message stream collectors and stream-specific plumbing.
- `layout/`: message-list local layout helpers.
- `utils/`: shared projections and formatting helpers for the message contract.

`MessageContentProvider` owns the internal parts context. Pages and adapters should pass
`state.partsByMessageId` into the message-list provider value; they should not wrap `PartsProvider` manually.
Read one row with `messagePartsAt(rows, messageId)`. Home and Agent supply sparse live replies over the history index. Use `messagePartEntries(rows)` for operations that need the whole conversation. An addressed live row with zero parts clears the displayed body until history takes ownership.

Directory names stay lowercase. React component files stay PascalCase.

## Provider Contract

Complex UI must consume `MessageListProviderValue` rather than directly reaching into page state.

Use the standard shape:

```ts
type MessageListProviderValue = {
  state: MessageListState
  actions: MessageListActions
  meta: MessageListMeta
}
```

- `state`: renderable data and UI configuration, such as messages, topic, loading state, list key, navigation mode, sizing.
- `actions`: executable capabilities, such as loading older messages, selecting an active branch, deleting a message group, or regenerating a message.
- `meta`: environment and non-command display metadata, such as assistant profile or export filename.

Agent display segments carry a canonical source identity separately from their row IDs. In standard mode,
each visible content segment renders the Run header, unless `renderConfig.showMessageHeader` is off in bubble style.
Side-by-side replies and selection then keep a header without the avatar and name. Simplified replies show
the time and model in the message context menu. The final content
segment owns its actions and statistics. The adapter indicates whether a segment precedes its Run's
latest placed input. The shared renderer uses that fact and the group's own part states to select its
disclosure while the Run continues. Timeline markers bypass the assistant frame and are not selectable
messages. Toggling the identity slot keeps the body node and its focused or expanded tool descendants
mounted.

Shared UI components should treat missing actions as unavailable capabilities. Do not add `isAgent`, `isHome`, `mode`, or other page-mode booleans to shared components.

## Adapter Rules

Adapters are the boundary between page/business data and this component family.

Adapters may:

- call page or data hooks
- map topic/session/agent/message data into `MessageListProviderValue`
- register page-specific actions
- provide display metadata such as agent avatar/name

Adapters must not:

- render a second list implementation
- duplicate message block or tool rendering
- store business data as a second source of truth
- make Agent session messages call Home topic write APIs

Home and Agents may have separate adapters, but both must render the same `MessageList`.

## Action Rules

Message actions should be injected through provider actions or an action registry.

Shared UI should not directly call page-specific hooks such as `useV2Chat` unless that file is explicitly an adapter. If a shared component needs a capability, add it to `MessageListActions` or the message action registry and let the relevant adapter provide it.

Action visibility should be capability-driven:

- if the action exists, render the related affordance
- if the action is absent, hide or disable the affordance

Avoid separate booleans that mirror action availability.

## Variant Rules

Differences between Home and Agents should be expressed through provider values, actions, metadata, and explicit adapter composition.

Do not add page-mode props such as:

- `isAgent`
- `isHome`
- `mode`
- `showPrompt`

If the layout or behavior is truly different, create an explicit variant adapter or component around the shared pieces instead of branching inside the shared core.

## Business Data Boundaries

The message UI may own transient UI state:

- hover and open states
- temporary selection rectangles
- scroll runtime state
- measurement cache
- local expanded/collapsed state when it is purely visual

Business data stays outside:

- topics
- sessions
- agents
- persisted messages
- tool executions
- artifacts
- references

The virtual list must not become a second source of truth for messages.

## Naming Rules

- Do not use `V2` in component names in this directory.
- Use `MessageParts` for parts-based message data.
- Use `MessageMenuBar`, not `MessageMenubar`.
- Use `Message*` for shared message components.
- Use `Agent*` only for agent-specific tool renderers or adapter code.
- Do not use `Chat*` for message-list internals unless the component is outside this shared message family.

## Import Rules

Shared message components should not import from page-private paths such as:

- `@renderer/pages/home/...`
- `@renderer/pages/agents/...`

If a shared component needs UI from a page-private module, extract a smaller shared primitive or inject the capability through an adapter.

Public entry files should export shared contracts and shared UI. Avoid exporting page adapter hooks from public barrels unless there is a deliberate package-level API decision.

## Testing Expectations

For changes in this directory, prefer focused tests around the affected component family:

```bash
pnpm test:renderer src/renderer/components/chat/messages \
  src/renderer/pages/home/__tests__/ChatContent.test.tsx
```

When touching blocks, markdown, stream collectors, or tool renderers, include their local tests as well.

Before handing off implementation work, run:

```bash
pnpm lint
```

Run broader project validation when the change reaches outside the message-list vertical slice.
