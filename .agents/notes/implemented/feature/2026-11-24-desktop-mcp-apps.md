# Agent Note: MCP Apps in desktop conversations

Status: implemented

English | [中文](2026-11-24-desktop-mcp-apps.zh.md)

## Problem

Desktop Agent sessions and Assistant topics can call MCP tools, but their tool results cannot display the interactive UI declared by the originating server. Cherry Studio mobile already offers an explicit launcher and a sandboxed host. Desktop needs an inline surface with its own tool execution, conversation history and Electron isolation boundaries. See [the product issue](https://github.com/CherryHQ/cherry-studio/issues/16159).

## Decision

### Discover and open an App

Implement the [MCP Apps extension](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx) with the official `@modelcontextprotocol/ext-apps` schemas and `AppBridge` compatible with the installed MCP client. Advertise `io.modelcontextprotocol/ui` with the HTML profile on supported desktop MCP connections. Interpret `_meta.ui.resourceUri` and tool visibility at discovery. Keep App-only tools in the source catalog for policy and App calls, and exclude them from model-facing discovery and invocation, including deferred tools and forwarded Agent catalogs.

The same host supports Apps built with the standard bridge described in [OpenAI's plugin UI guide](https://developers.openai.com/plugins/build/chatgpt-ui) and [Claude's MCP Apps Quickstart](https://claude.com/docs/connectors/building/mcp-apps/quickstart). OpenAI Todo speaks JSON-RPC directly. Claude Dice uses the `ext-apps` 1.x View SDK, which shares the bridge wire protocol with the 2.x SDK used by the host. Accept valid standard metadata from older servers on the existing MCP connection path. Send the complete tool input before the result, including the result's `structuredContent` and View-facing `_meta`. Preserve the existing model output path and keep View-facing `_meta` out of model context.

After a successful call to a tool with a valid App declaration, the saved result prepares the App when visible, including after a restart. The App renders inline automatically when it declares no external origins. When it declares external origins, the result asks for confirmation before the App runs. Main binds the App to the original conversation, tool call, server identity, connection configuration and resource URI. Record the binding in host-owned tool-part metadata and retain the bounded input and result needed by the View. The binding comes from the actual invocation and catalog, including in native Agent runtimes where the displayed output may be a projection. Tool result JSON cannot declare an App or provide the binding. Previously stored results without this evidence retain their ordinary presentation.

Main resolves the referenced result, rechecks the current source and its conversation policy, and reads the declared UI via the original MCP server. Require the matching URI, the MCP Apps HTML MIME type and a bounded response before loading. The App slot exposes loading and failure states and keeps the ordinary tool result available. Opening or reopening loads the UI resource without repeating the original tool call.

### Renderer and view lifetime

Project the App reference from host-owned tool-part metadata. Mount one App slot per eligible call in the shared `MessagePartsRenderer` result area, keyed by message ID and the real tool call ID. The result area stays mounted across tool-group collapse and transition from streaming to completed history. `MessageMcpTool` continues to render the ordinary tool details. Page adapters supply the owning conversation and composer actions through the message-list provider. Read-only surfaces without the launch action render the ordinary result.

The chat renderer sends the conversation, message and call identifiers to main and receives an opaque, single-use attachment reference for a local guest shell. The result area shows confirmation when required, a loading state, and a retry action on failure. The guest moves and clips with the message row. Resize changes the reserved height and preserves the running instance. The message list keeps the row mounted while its App is open, including when it scrolls out of view. Switching conversations or unmounting the surface releases the guest and its pending work.

### Host and authorization

Use a sandboxed iframe with an opaque origin inside an isolated Electron host. Serve the UI with a restrictive CSP before executing its scripts. Permit only validated HTTPS network and asset origins declared by the App, show those origins before opening, and block nested frames, navigation, popups, downloads and browser device permissions. Keep the App separate from the conversation DOM, Cherry Studio storage, preload, Node and Mini App grants. Bind bridge traffic to the expected frame and open instance, with main-process operations restricted to that App and its owning window.

The current main window disables Electron's process sandbox and `webSecurity`. Use a dedicated inline `<webview>` guest with a non-persistent partition. Main's attachment gate validates and consumes the issued reference for the owning window, selects the packaged shell, and enforces sandboxing, context isolation and `webSecurity`. The guest shell hosts the View iframe and verifies `postMessage` against its live frame. A narrow, main-frame-only relay connects that shell to the main-owned `AppBridge`. The View receives only the standard JSON-RPC bridge. Main serves the resource to the guest separately from the chat renderer.

Validate `resourceDomains` for assets and `connectDomains` for direct network requests separately. Apply the declarations on the matched `resources/read` content item before the HTML executes. Claude Dice imports its View SDK from the declared `https://unpkg.com` asset origin. Allow the iframe to dispatch HTML form `submit` events so OpenAI Todo can handle the event and call an MCP tool. Enforce CSP `form-action 'none'` to block native form submissions.

Send the invocation's input and result after the App handshake, along with locale, size and theme. Register explicit `AppBridge` handlers for `tools/call` and supported resource listing and reads. Route them through the originating connection in `McpRuntimeService`, with the current conversation binding, server policy and relevant resource permissions checked for each request. A tool call requires App visibility, valid arguments and explicit consent for the exact tool and arguments through the host's tool approval path. Record the decision and outcome on the originating conversation. Recheck the source and policy after consent. This consent is independent of the model's auto-approval settings. Display and confirm external HTTPS links before opening them. Stage user-facing text in the initiating composer only after user confirmation. Advertise only the bridge capabilities that the host implements.

Keep the resource's URI, MIME type and reviewed network origins available to host UI before first render. The [MCP Security Inspector](https://github.com/CherryHQ/cherry-studio/issues/16128) can consume this information when it exists. The inspector's report and trust policy need their own implementation.

Close the bridge and cancel pending approvals or requests when the surface unmounts, the conversation changes, the owning window closes, or the source is revoked. Requests that may already have reached the server surface an uncertain outcome when appropriate and are never replayed by the App host.

### Presentation and additional capabilities

Report `inline` as the supported display mode. Bound the height of the View as it reports size changes and update host context when the container, theme or locale changes. Send standardized `hostContext.styles.variables` mapped from Cherry Studio's light and dark design tokens using CSS `light-dark()`, and honor resource `_meta.ui.prefersBorder` (defaulting to a bordered card container when omitted). Keep the result available when the View fails to initialize or needs a display mode or capability the host does not offer.

In a dark host, Chromium paints an opaque white canvas behind an `<iframe>` whose embedded page declares no `color-scheme` whenever the embedding `<iframe>` element has a `dark` used color scheme. The guest shell sets `:root { color-scheme: light dark }` with Cherry Studio's light/dark card or conversation surface background and sets `iframe { background: transparent; color-scheme: normal }` (matching LobeHub's wrapper pattern). Because `normal` resolves to `light`, an App that omits `color-scheme` (such as the GitHub MCP server's cards) matches the iframe's color scheme and renders with a transparent canvas over the host's dark surface, while an App that declares `color-scheme: dark` or `light dark` keeps a dark canvas and receives Cherry Studio's `hostContext.styles.variables`. The guest preload stays restricted to the shell frame (`nodeIntegrationInSubFrames: false`), and the App's HTML, `document.styleSheets`, and text colors remain untouched. Trade-off: an unstyled page with no `color-scheme`, no background, and default black text renders transparent over the dark shell surface.

Treat full screen and picture-in-picture as separate standard display capabilities. [Claude's side panel](https://claude.com/docs/connectors/building/mcp-apps/display-modes), [tools registered by the live View](https://claude.com/docs/connectors/building/mcp-apps/app-tools), global entry points, nested websites, sandbox origins tied to vendor domains, and downloads require separate product and permission decisions. Exposing tools registered by the View to the model would require a live registry and separate lifecycle. Defer `ui/update-model-context`, automatic turns and persistent App state.

### Delivery

1. Wire tool discovery and provenance in `McpCatalogService`, the Assistant adapter and the Agent MCP forwarding and projection paths. Verify visibility at discovery and invocation and test durable source binding. Advertise Apps support with the working host.
2. Add the shared desktop App slot, isolated Electron View and `AppBridge`. Verify resource validation, CSP, exact input and result delivery, sizing, teardown and reopening.
3. Connect App calls, links and drafts to the desktop approval flow and conversation records. Run the Todo and Dice samples unchanged in Electron. Verify consent, revocation and cancellation with a real MCP fixture, then check isolation in a packaged build.

## Alternatives considered

- Reuse the desktop Mini App runtime for the whole feature. MCP Apps are bound to a conversation tool result and use a separate protocol. Reuse suitable Electron isolation primitives while keeping installed Mini App grants out of this path.
- Render App HTML inside the chat document or route bridge calls through a generic MCP client. A separate host and explicit routing keep third-party code isolated and make conversation and source policy enforceable for each request.
- Use the existing Mobile WebView shell directly. Its interaction and permission decisions are a reference. Electron owns frame identity, request policy and native capability handling on desktop.
- Emulate the legacy ChatGPT widget runtime. [Pizzaz](https://github.com/openai/openai-apps-sdk-examples/tree/main/pizzaz_server_node) uses the `openai/outputTemplate` alias and `text/html+skybridge`. The host accepts standard declarations and the standard HTML MIME type. It does not inject `window.openai` or recognize OpenAI-only launch metadata.
- Declare `light dark` or inject a `<style>` tag into the App's HTML. Mutating third-party HTML can override runtime `<meta name="color-scheme">` tags, shift `document.styleSheets` indices, or flip default text on fixed white cards to white.
- Enable `nodeIntegrationInSubFrames: true` and scan the App DOM in a subframe preload to insert user CSS dynamically. Running preload logic inside untrusted third-party frames weakens the main-frame-only preload isolation boundary, incurs full-document style/layout scans, and cannot reliably model all CSS/SVG paint rules (`display: contents`, CSSOM stylesheet mutations, SVG paint servers, stacking contexts).

## Verification

- AC1 — `src/main/ai/mcp/mcpAppTool.ts`, `src/main/ai/mcp/McpRuntimeService.ts`, `src/main/ai/tools/adapters/aiSdk/mcp/mcpTools.ts`, and `src/main/ai/tools/adapters/aiSdk/mcp/__tests__/mcpTools.execute.test.ts` negotiate `io.modelcontextprotocol/ui` and enforce model vs. App-only tool visibility.
- AC2 — `src/main/ai/mcp/McpAppViewService.ts`, `src/main/ai/mcp/mcpAppLaunch.ts`, `src/main/utils/messageOutputProjection.ts`, `src/main/utils/__tests__/messageOutputProjection.test.ts`, and `src/renderer/components/chat/messages/tools/mcp/McpAppResultCards.tsx` project and mount inline App cards for Assistant topics and Agent sessions with restart reopening.
- AC3 — `src/main/ai/mcp/mcpAppResource.ts`, `src/main/ai/mcp/__tests__/mcpAppResource.test.ts`, and `src/main/ai/mcp/McpAppViewService.ts` reject invalid/missing UI HTML, forged launch bindings, or removed/disabled/reconfigured sources while keeping ordinary results visible.
- AC4 — `src/main/ai/mcp/McpAppViewService.ts`, `src/main/ai/mcp/mcpAppNetwork.ts`, `src/preload/mcpAppGuest.ts`, and `src/main/services/MainWindowService.ts` enforce non-persistent guest partition, sandboxed iframe, CSP (`connectDomains`, `resourceDomains`, `form-action 'none'`), and frame-bound bridge relay.
- AC5 — `src/main/ai/mcp/McpAppViewService.ts` and `src/main/ai/toolApproval/mcpApproval.ts` route approved same-server App tool calls through host approval, reject cross-server/model-only/revoked calls, and cancel pending actions on teardown.
- AC6 — `src/main/ai/mcp/McpAppViewService.ts` and `src/renderer/components/chat/messages/tools/mcp/McpAppResultCards.tsx` require host confirmation for external HTTPS links and composer draft messages.
- AC7 — `src/main/ai/mcp/McpRuntimeService.ts` and `src/main/ai/mcp/McpAppViewService.ts` share the same extension negotiation and App bridge path across stdio, Streamable HTTP, and SSE connections.
- AC8 — `src/main/ai/mcp/McpAppViewService.ts` and `src/main/ai/mcp/mcpAppNetwork.ts` support direct JSON-RPC bridge traffic and HTML form submit handling with CSP `form-action 'none'`.
- AC9 — `src/main/ai/mcp/mcpAppNetwork.ts`, `src/main/ai/mcp/mcpAppResource.ts`, and `src/main/ai/mcp/__tests__/mcpAppResource.test.ts` enforce `resourceDomains` asset allowlisting and ordinary-result fallback when blocked.
- AC10 — `src/renderer/components/chat/messages/blocks/MessagePartsRenderer.tsx` and `src/renderer/components/chat/messages/tools/mcp/McpAppResultCards.tsx` auto-render Apps without external origins, gate external-origin Apps behind confirmation, and keep open views mounted across collapse/resize/scroll.
- AC11 — `src/main/ai/mcp/mcpAppTool.ts`, `src/main/ai/mcp/mcpAppResource.ts`, and `src/preload/mcpAppGuest.ts` accept only standard MCP Apps declarations/HTML MIME types and never inject `window.openai`.
- Regression — `src/main/ai/mcp/__tests__/McpAppViewService.test.ts`, `src/main/ai/mcp/__tests__/mcpAppResource.test.ts`, and `src/renderer/components/chat/messages/tools/mcp/__tests__/McpAppResultCards.test.tsx`: catch missing live theme updates when app and OS themes differ, missing standard `hostContext.styles.variables`, broken `prefersBorder` propagation and container framing, shell `iframe` color-scheme regressions, or weakened subframe isolation (`nodeIntegrationInSubFrames`).

## Consequences

Current Assistant results retain more protocol data than some Agent projections. Verification must exercise the actual invocation and persisted part in each supported runtime, including after restart. App compatibility depends on the supported bridge capabilities and Electron CSP behavior. Use a real MCP fixture in development and a packaged Electron build to check the isolation boundary.
