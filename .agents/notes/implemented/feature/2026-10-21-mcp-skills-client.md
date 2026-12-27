# Agent Note: MCP Skills client for Agent sessions

Status: implemented

English | [中文](2026-10-21-mcp-skills-client.zh.md)

## Problem

Cherry connects to MCP servers but cannot discover and read their Skills extension workflows. Copying remote files into local skill directories erases their origin and fetches attachments before they are needed. Treating a read as lasting activation adds session state and approval policy unrelated to fetching instructions.

This proposal consumes `io.modelcontextprotocol/skills` in Claude Code and Pi through the existing builtin skills server. Serving local skills to external clients, marketplace installation changes, and Assistant chat are outside scope.

## Decision

### Protocol boundary

Use the [stable upstream specification](https://github.com/modelcontextprotocol/ext-skills/blob/c1aa87e4c381c82b99aa37471d0eae4ab50f9985/specification/stable/skills.mdx), targeting protocol `2026-07-28`. Use the official SDK `SkillsClient` capability detection and direct lookup, plus core schemas and limits. Retain host pagination because the SDK's full-list helper silently returns partial results on repeated cursors. Legacy and non-advertising servers retain their ordinary behavior without extension calls.

Validate manifests, names, URI roots, resource containment and uniqueness, accepting the specified 512-file and 16-MiB boundaries. Preserve unknown frontmatter fields. Decline `resources: "dynamic"` with a visible explanation. Listing need not enumerate every skill: known URIs remain directly addressable.

### Ownership and user flow

The existing `McpRuntimeService` owns connections, cancellation, timeouts and configuration validation; `McpCatalogService` exposes metadata. The builtin skills server owns request-scoped loading and file verification. There is no separate Skill service, session activation map, version pin, verified-content cache, approval receipt, provenance record or retained-history scan. Session identity is only ordinary tool-call context for the existing MCP interaction host.

The composer lists metadata from active servers selected for the Agent and labels remote entries with server and URI. Identity is `(serverId, skillUri)`; local skills, duplicate names and identical URIs on different servers remain separate. Selection inserts a usage request without fetching files or installing anything.

Expose `list_mcp_skills`, `load_mcp_skill`, and `read_mcp_skill_file`. The initial prompt need not enumerate skills. Loading fetches the current manifest and verified `SKILL.md` together, including the complete file inventory. Supporting files are fetched only on demand. A file read accepts server, skill and resource URIs, fetches the current manifest, and needs no previous load. Repeated calls observe the current remote data rather than a session-held version.

### Integrity and ordinary tool policy

Fetch every file through its originating MCP connection, never through direct HTTP or filesystem access. Validate containment and manifest membership before requesting bytes. Require exactly the requested resource, matching byte length and SHA-256; entry-file YAML must equal all advertised frontmatter fields. Each call verifies against the manifest obtained by that call. No generic-resource interception or cross-call invalidation is needed.

Use the existing tool policies and approval cards. Listing retains read-only policy. Loading and file reads use the server-owned reading permission, defaulting to required approval with automatic pass in Full Access. Remote frontmatter cannot install hooks or grant permissions. Loading instructions does not change subsequent execution, cron, delegation, local-skill or cross-origin resource policies. Nested `SKILL.md` files are ordinary Markdown. No post-load approval rules or invalidation listeners are added to Claude Code or Pi.

This deliberately omits the extension's acting-window activation and special execution/cross-origin approval model. It provides dynamic, verified text and attachment retrieval through normal tools rather than full host-policy compliance. Historical tool results remain ordinary conversation history; a fresh read does not rewrite earlier model context. Concurrent calls can return different valid versions, and changes discovered by one call do not revoke another call's results or approvals.

### Server-owned reading permissions

MCP Server settings expose a permission level for each Skill URI: `auto`, `prompt`, or `disabled`. Missing entries default to `prompt`. Both loading and supporting-file reads follow that level through the existing runtime approval paths. Full Access skips prompts; explicit disablement remains effective. Disabled entries are omitted from normal discovery but remain manageable in the server settings catalog. Store only this user configuration on the MCP server, with no activation state or changes to later execution permissions.

### Delivery and verification

The user explicitly authorized removing the activation model and waived the Spec approval gate. Update this existing proposal rather than introducing another owner. Use the shared real MCP fixture for protocol and host tests; run explicit affected test files locally. Electron and live-provider acceptance remain distinct from unit, build and CI results.

## Alternatives considered

- Session activation with pinned manifests and verified-content caches: adds state, invalidation, cross-tool execution classification and approval receipts for what is intended as dynamic text retrieval. Remove it rather than moving the same machinery into another owner.
- Persist activation or reconstruct it from message history: adds storage and restart trust contracts; earlier tool results remain ordinary history.
- Download into local skill directories: breaks lazy retrieval and loses remote origin.
- Replace every host check with SDK helpers: reuse official queries and schemas, but retain fail-closed pagination and existing byte/frontmatter checks at the tool boundary. SDK reads fetch independently and do not verify an already obtained resource response.
- Add `resources/directory/read`: the complete static manifest already supplies the file inventory; no current product flow needs another directory API.

## Verification

- AC1 — `src/main/ai/mcp/connections/ClientMcpConnection.ts` and `src/main/ai/mcp/McpRuntimeService.ts` implement capability-gated paginated discovery and direct lookup while skipping extension calls on non-advertising servers; covered by `src/main/ai/mcp/connections/__tests__/McpSkillsWire.test.ts` and `src/main/ai/mcp/__tests__/McpRuntimeService.test.ts`.
- AC2 — `src/main/ai/mcp/servers/skills.ts` separates `list_mcp_skills`, `load_mcp_skill` (`SKILL.md` only), and on-demand `read_mcp_skill_file`; covered by `src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts`.
- AC3 — `src/main/ai/mcp/McpCatalogService.ts` and `src/main/ai/mcp/servers/skills.ts` key remote skills by `(serverId, skillUri)` independently from local skills and duplicate names; covered by `src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts`.
- AC4 — `src/main/ai/mcp/servers/skills.ts` and `src/main/ai/mcp/connections/ClientMcpConnection.ts` validate manifests, root containment, byte length, SHA-256 digests, frontmatter equality, 512-file / 16-MiB limits, and reject `resources: "dynamic"` with an explicit reason; covered by `src/main/ai/mcp/connections/__tests__/McpSkillsWire.test.ts` and `src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts`.
- AC5 — `src/main/ai/mcp/servers/skills.ts` and `src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts` route loading through ordinary tool approval without granting subsequent execution permissions.
- AC6 — `src/main/ai/mcp/servers/skills.ts` reads supporting files through the selected originating MCP connection and verifies the current manifest without requiring prior loading; covered by `src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts`.
- AC7 — `src/main/ai/mcp/servers/skills.ts` fetches fresh remote manifests/content per call with zero cross-call activation cache; covered by `src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts`.
- AC8 — Real MCP wire fixture discovery, loading, and lazy file reads are covered by `src/main/ai/mcp/connections/__tests__/McpSkillsWire.test.ts` and `src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts` (PR #22382).
- AC9 — `src/main/ai/mcp/McpCatalogService.ts` and `src/main/ai/mcp/McpRuntimeService.ts` preserve local skills and report unavailable remote origins separately from empty catalogs; covered by `src/main/ai/mcp/__tests__/McpRuntimeService.test.ts`.
- AC10 — `docs/dev/references/ai/mcp-skills-client.md` and this bilingual Agent Note document the request-scoped MCP Skills client contract and its boundaries.
- AC11 — Request-scoped implementation in `src/main/ai/mcp/servers/skills.ts` and `src/main/ai/mcp/McpRuntimeService.ts` keeps zero Skill-specific session activation cache, execution classifier, or generic-resource interceptor; verified in `src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts`.
- AC12 — `migrations/sqlite-drizzle/0042_agent_history_artifacts_and_mcp.sql`, `src/main/ai/mcp/servers/skills.ts`, and `src/main/ai/mcp/McpCatalogService.ts` persist per-URI `auto`/`prompt`/`disabled` skill permissions and filter disabled entries from discovery; covered by `src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts` and `src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts`.

## Consequences

Remote instructions are untrusted tool-result context. Ordinary tool policy remains the only execution approval boundary, and this scope does not implement the extension's special acting-window guarantees. Callers can mix versions across separate reads; a later read does not retract earlier instructions. Dynamic manifests and Assistant chat remain unsupported.
