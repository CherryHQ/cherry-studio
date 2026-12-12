# Agent Note: Read-only MCP endpoint on the Unified Gateway

Status: proposed

English | [中文](2026-12-09-gateway-mcp-readonly.zh.md)

## Problem

An external MCP client, such as Codex running inside a VM or Claude Code, cannot reach Cherry Studio's own resources.

- The Unified Gateway only proxies MCP servers the user has already configured, at `POST /v1/mcps/:server_id/mcp` (`src/main/features/apiGateway/routes/mcp.ts:197-229`), and MCP traffic is loopback-only by policy (`docs/dev/references/api-gateway/README.md:290-294`). It exposes none of Cherry Studio's own resources.
- The main process has no notion of a current document. The Notes page keeps `notes.active_file_path` in the per-process `useCache` tier (`src/renderer/pages/notes/NotesPage.tsx:74`), the Work page file pane keeps `previewFileSelection` in React state (`src/renderer/pages/agents/components/AgentRightPane/AgentRightPane.tsx:659`), and File Preview keeps `path` as a route search parameter (`src/renderer/routes/app/file-preview.tsx:6-14`). None of these reach main, so there is nothing truthful to expose. The closest main-side state, the edit leases of `FileEditService`, carries no focus, no recency and no surface, and preview-only files never create a lease (`src/main/services/file/FileEditService.ts:29-38, 63-96`).
- Settings show Base URLs for the model protocols only; there is no listening-address row and no MCP configuration (`src/renderer/components/ApiGatewayPanel.tsx:134-172, 305-560`).
- The shared API-key guard answers a wrong key with 403 on every `/v1` route (`src/main/features/apiGateway/middleware/auth.ts:40-50`), while the contract for this endpoint is 401.

## Proposal

*Route.* One MCP Streamable HTTP route on the existing Unified Gateway: same host and port, same gateway API-key authentication (Bearer and `x-api-key`, inherited from the `/v1` group guard at `src/main/features/apiGateway/app.ts:41-63`), loopback (`127.0.0.1`) by default, and reachable over the LAN only after the existing "Share on local network" opt-in (`feature.api_gateway.lan_http_enabled`). There is no second listener and no separate service. The route mounts on the public surface only; the internal surface that serves Cherry-launched agents does not get it (`src/main/features/apiGateway/middleware/auth.ts:17-18`). The recommended path is `/v1/mcp`, which inherits the `/v1` guard; the final path is a decision for the reviewer.

*Transport.* `@modelcontextprotocol/server@2.4.0` is already installed. Its `createMcpHandler(factory, { legacy: 'stateless' })` serves 2025-era and 2026-07-28 clients from one factory and answers GET and DELETE with 405. The factory registers exactly two tools, each with `annotations: { readOnlyHint: true }`. There is no session store, no subscriptions and no `listChanged`.

*Authentication.* A request with a missing or invalid gateway token gets HTTP 401 and runs no tool. The new path stays out of the keyless model-request exemption, so loopback calls also need the key (`src/main/features/apiGateway/lanGuard.ts:23-48`). The change is one branch in `authorizeApiRequest` scoped to the new MCP path: that path answers a key mismatch with 401, while every existing `/v1` and `/v1beta` route keeps its documented 403 (`src/main/features/apiGateway/middleware/auth.ts:49-50`, `docs/dev/references/api-gateway/README.md:630-633`); the internal-surface and credential-scope 403 responses stay as they are. The loopback-only `Origin` validation of the proxy route is reused against DNS rebinding (`src/main/features/apiGateway/routes/mcp.ts:250-281`).

*LAN policy.* The new path joins the LAN-admitted predicate only. `/v1/mcps/*`, which can run arbitrary configured tools, stays loopback-only (`src/main/features/apiGateway/lanGuard.ts:64-66`).

*Errors and discovery.* The gateway error handler emits the JSON-RPC envelope for the new path as it does for the proxy, for example `-32700` on a malformed body (`src/main/features/apiGateway/errors.ts:570-585`). The endpoint joins `GET /` and the OpenAPI documents (`src/main/features/apiGateway/app.ts:176-195`, `src/main/features/apiGateway/openapiDocs.ts:62-99`), with description keys in the main i18n catalog.

*Settings.* The panel shows the effective listening address and port, the endpoint URL (local, plus the LAN origin while sharing is on) and a copy-paste configuration for at least one external MCP client; Codex is the recommended first client, and its snippet key names still need checking against a real installation. The key is masked on screen, and the copy payload carries the real key, as the existing [LAN note](../../implemented/feature/2026-11-20-gateway-agent-connections.md) already requires.

*Tool `get_current_document`.* Returns the document the user most recently brought to the foreground in Notes, the Work page file pane or File Preview, while that surface still has it open. Fields: `id` (`path:<absolute path>`), `path`, `format` (the lower-case extension, or `text`), `source` (the publishing surface) and `content` (the saved on-disk text; unsaved draft text is not included). When nothing is open it returns `{ document: null, reason: 'no_document_open' }`, not an error. For a non-text, oversized or missing file it returns the metadata with `content: null` and `contentUnavailableReason` of `encoding`, `size` or `missing`. The read goes through the existing `readEditSnapshot`, which enforces a regular file and the 8 MiB edit cap (`src/main/services/file/utils/editSnapshot.ts:9-50`).

*Current-document source.* A new Shared Cache key, `ui.active_document`, holds `{ path, source, updatedAt }` or `null`; the Shared Cache is the documented tier for cross-window renderer-owned UI state that main can read. The three surfaces publish it through one renderer hook that writes only while `useIsActiveTab()` is true, republishes when its tab becomes active again or when its own window regains native focus (`window.addEventListener('focus')`), and clears the key on unmount only if the key still holds its own value. `useIsActiveTab()` is window-local (`src/renderer/hooks/tab/useCurrentTab.ts:37`), so two windows each keep their own active tab and a focus change between them changes no tab state; without the focus republish the key would keep the last writer's document while another window is in front. Main reads the key and checks that the file still exists. This increment adds no IPC route, no database schema, no migration and no lifecycle service.

*Tool `list_agents`.* Returns the agents shown on the Work page with `id`, `name`, `description`, `type`, `model` and `modelName`, plus `total`. It is an allowlist projection: `instructions`, `configuration`, `mcps` and similar fields are never returned. The Work-page visibility predicate, which hides local agents whose runtime is disabled or whose preset is unknown, moves to `src/shared/` so the page and the tool cannot drift. `agentService.listAgents()` already excludes trashed agents and the Doctor agent (`src/main/data/services/AgentService.ts:788-805`).

*Out of scope.* Writing documents back; conflict detection or version and hash negotiation; unsaved drafts; the skills and settings file browser; chat attachments; opening the `/v1/mcps/*` proxy or knowledge bases to the LAN; exposing the new route on the internal surface; new token management.

## Alternatives considered

- Widening the 403 → 401 guard change to every `/v1` route: rejected, because the 403 is a documented contract pinned by five auth tests and no existing route needs 401; the new path carries its own branch instead.
- A separate MCP listener or port: rejected by the binding human scope decision; the endpoint lives on the existing gateway.
- Reusing the legacy-only one-shot proxy transport (`WebStandardStreamableHTTPServerTransport`, `src/main/features/apiGateway/routes/mcp.ts:437-454`): it serves 2025-era clients only, so modern clients would need a second branch (`mcp.ts:360-362`).
- Registering a builtin MCP server and reaching it through `/v1/mcps/:id/mcp`: it needs a database-seeded `mcp_server` row and the runtime and catalog machinery, collides with user server names in `findByIdOrName` (`mcp.ts:98-102`), and inherits the proxy's loopback-only LAN policy.
- Treating existing file-edit leases as the current document: untruthful, because a lease carries no focus, no preview and no surface.
- No current-document tool at all: out of scope; the human decision includes it.
- An IpcApi command with a main-process holder that clears when its window is destroyed: exact across window close, but it adds a schema route, a handler and a service. It is the fallback if the bounded staleness below is not acceptable.
- Main asking the renderer for the document on each call: it needs a new main-to-renderer request path and leaves the tool hanging when the window is busy or closed.

## Acceptance criteria

- AC1 — The MCP endpoint answers on the gateway's existing host and port, and Settings shows the effective listening address, the port and the endpoint URL, locally and on the LAN while sharing is on. (verification: Electron + renderer, owner: renderer implementer)
- AC2 — A request to the MCP endpoint with a missing or invalid gateway token receives HTTP 401 on a real socket, and no tool executes; an existing `/v1` route with an invalid token still answers its documented 403. (verification: unit + Electron, owner: gateway implementer)
- AC3 — The gateway listens on `127.0.0.1` by default; the MCP route is reachable over the LAN only after "Share on local network" is turned on, and `/v1/mcps/*` stays loopback-only. (verification: unit, owner: gateway implementer)
- AC4 — `get_current_document` returns the identifier, absolute path, format and saved content of the current document, returns a "no document open" result instead of an error when nothing is open, and follows a native focus change between two windows that each keep a different document open without a tab change in either. (verification: unit + Electron, owner: gateway implementer)
- AC5 — `list_agents` lists the Work-page agents with at least `id` and `name`, and returns no prompt, configuration or credential field. (verification: unit, owner: gateway implementer)
- AC6 — Settings provide a copy-paste configuration for at least one external MCP client that uses the endpoint URL and the gateway token, with the token masked on screen and the real key present only in the copied text. (verification: renderer + Electron, owner: renderer implementer)
- AC7 — The Spec and the PR declare document write-back and conflict detection out of scope, and this increment ships no such tool. (verification: docs gate, owner: Spec author)

## Risks

- Document content becomes reachable over plain HTTP on the LAN. Mitigation: opt-in only, the key is always required, the panel keeps the existing warning string "HTTP does not encrypt your API key" (`src/renderer/i18n/locales/en-us.json:737`), and the LAN description (`en-us.json:736`) changes to say that sharing includes MCP. Because the existing switch is described only as access to the Unified Gateway, users who already enabled LAN model sharing get the document and agent tools reachable over the LAN, still key-protected, after upgrading.
- DNS rebinding from a browser. Mitigation: the loopback-only `Origin` validation the proxy route already applies (`src/main/features/apiGateway/routes/mcp.ts:250-281`). Native and LAN clients send no `Origin` and are unaffected.
- A stale "current document" when a detached window closes without running React cleanup: its value stays in the Shared Cache until another surface publishes, and main cannot tell that the window has gone. Mitigation: `useIsActiveTab` gating, owner-checked clearing, an existence check in main, and an honest tool description; the IpcApi holder above is the more exact alternative.
- Secrets leaking through `list_agents`, because agent rows may contain prompts, paths or credentials. Mitigation: the allowlist projection, and a test asserts that no other keys are present.
- The keyless loopback exemption accidentally covering the new path, which would expose document content without a key. Mitigation: a separate LAN predicate, and an explicit "loopback, no key gives 401" test on a real socket.
- The shared public-surface guard answers a wrong key with 403 today (`src/main/features/apiGateway/middleware/auth.ts:49-50`), a contract documented at `docs/dev/references/api-gateway/README.md:630-633` and pinned by five auth tests. This endpoint must answer 401 while every existing `/v1` and `/v1beta` route keeps 403. Mitigation: the guard change is scoped to the new path, and AC2 pins both statuses.
- Focus moving between two windows that each keep a different document open: the per-window tab state changes nothing, so without a focus republish the key keeps the last writer's document while another window is in front. Mitigation: the native focus republish in the current-document source and the two-window check in AC4.
- A regression in the `/v1/mcps` proxy from the shared edits (the `forbiddenOrigin` export and the error-dialect regular expression). Mitigation: the whole proxy test suite stays green, and the regular expression is extended, not replaced.
- The key appearing in screenshots or snippets. Mitigation: the mask on screen, with the real key only in the copy payload, as AC6 requires.
