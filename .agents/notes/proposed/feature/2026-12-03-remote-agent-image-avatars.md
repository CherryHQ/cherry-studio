# Agent Note: Image avatars for remote Agents

Status: proposed

English | [中文](2026-12-03-remote-agent-image-avatars.zh.md)

## Problem

In [#25274](https://github.com/CherryHQ/cherry-studio/issues/25274), a custom Agent image set on Desktop is absent from Mobile's remote Agent list and conversation headers. Desktop owns the managed avatar slot and normalizes uploaded images to 128 × 128 WebP. The [remote catalog](../../../../packages/remote-protocol/src/agent/methods.ts) currently carries the text avatar. Mobile's avatar component can display an image URI when its caller supplies one.

## Proposal

### Negotiation and catalog

Desktop advertises `connection.hello.agentAvatarVersion: 1` using the [existing versioned feature pattern](../../../../packages/remote-protocol/README.md#connection-addresses). Mobile requests an optional `avatarVersion: 1` on `agent.agents.list` only after seeing the matching advertisement. Requests without the option receive the existing catalog shape. This keeps older peers compatible with the strict list request schema and leaves connection protocol negotiation and pairing grants as they are.

For the opted-in page, a visible Agent with an eligible current managed avatar has an optional descriptor containing an opaque revision, `image/webp`, and byte length. Derive the revision from the Agent's current avatar binding and committed content hash, so it changes when managed bytes change even if the file entry ID stays the same. Do not return a file entry ID, storage path, or URL. The list performs metadata work only for the returned page and keeps existing page and record bounds. An absent descriptor in an opted-in refresh clears the corresponding Mobile image. Both catalog forms preserve the emoji fallback but replace path- or URI-valued stored `configuration.avatar` with the existing `🤖` default; never serialize that value or use it as a read target. With the same opt-in, a request may specify one `agentId` and omit the cursor, so a directly opened conversation can revalidate its Agent without scanning every catalog page.

### Authorized read and limits

Add `agent.avatars.read({ agentId, revision })` to the Agent read methods. The desktop uses the current Agent avatar slot and existing managed-file access. The request cannot name a local file. Require the current Agent capability grant and active catalog visibility, and recheck the grant, the full catalog visibility predicate (including soft deletion), and the current binding and content revision after the asynchronous read, before returning the result to the transport. The transport rechecks the grant before writing. The avatar result represents the slot and bytes as of that post-read check. An Agent no longer visible in the catalog or a superseded revision returns `NOT_FOUND`; it does not keep a former file alive or insert a new reference into the Files database.

Return one base64 WebP response, with the matching revision, and cap the decoded payload at 24,576 bytes. The 32,768-character encoding fits under the existing 65,536-byte record limit with its envelope. Enforce the cap while reading, and verify the file is the normalized 128 × 128 WebP before returning it. For an unreadable, invalid, or oversized file, return an unavailable result via the existing `NOT_FOUND` error contract. Avatars are best-effort thumbnails and can fall back without interrupting the catalog or conversation.

Send each avatar read and each opted-in catalog request, including single-Agent revalidation, as a standalone JSON-RPC request. Refuse a batch containing either before executing any entries, using one compact invalid-request response, so image or descriptor replies cannot overflow an aggregated record. Keep these requests under the normal request-rate limit. Allow at most two avatar reads in flight per connection and use a two-second read deadline. Excess requests use `RATE_LIMITED`; Mobile can defer them to the next refresh. Catalog and message loading never await avatar bytes.

### Mobile display and refresh

The remote Agent list, picker, and conversation header use the same avatar state keyed by paired Desktop identity, current grant, Agent ID, and revision. Fetch only visible images and deduplicate concurrent requests. Keep at most 4 MiB of decoded avatars in memory for the connection. Clear the cache at disconnect or known grant loss, and ignore any response that no longer matches the active connection and catalog revision. Do not use the local avatar component's disk cache for these images.

While loading, or when a read or decode fails, show the catalog emoji and then the Agent name initial if no emoji is available. A catalog refresh or reconnect picks up Desktop image replacements, changes back to emoji, and removal. Open chat headers refresh their Agent descriptor with the same catalog state. This version uses refresh and reconnect, with no push event.

## Alternatives considered

- Inline image bytes in catalog pages. This makes catalog latency and record size depend on the number of visible avatars.
- Expose a managed file URL or reuse session attachment reads. Avatars belong to Agent catalog entries and can exist before a session; a dedicated read keeps their authority bounded to the current slot.
- Use a chunk protocol. One read fits the existing content budget; avatars above the cap fall back. The proposed size and latency bounds can be evaluated on representative uploads before shipping.

## Acceptance criteria

- AC1 — Old Mobile can list Agents from new Desktop and new Mobile can use old Desktop with its existing fallback. Only the negotiated version sends the opt-in and avatar read, and neither catalog form exposes a local path, file ID, or image bytes. Fixtures for both forms include path- and file-URI-valued stored avatars and receive the safe emoji default (verification: protocol compatibility fixtures and Desktop/Mobile pairing; owner: Desktop and Mobile implementers)
- AC2 — An authorized Agent client reads a matching current WebP within the record budget. A device with configuration-only access, a revoked grant, an inactive Agent, or a stale revision receives no image. Replacing or removing an avatar, changing its managed bytes under the same file entry ID, or soft-deleting the Agent before the post-read check produces no obsolete or unauthorized bytes (verification: desktop remote handler tests; owner: Desktop implementer)
- AC3 — Unreadable, invalid, oversized, timed-out, and excess reads are bounded. A batch containing an avatar read or opted-in catalog request is rejected before any entry executes, within the record budget. A large mixed batch of opted-in pages that would exceed the aggregate budget leaves the connection usable for the next catalog or message request. The list and chat remain usable, and unrelated remote requests still complete while avatars load (verification: desktop integration and Mobile rendering tests; owner: Desktop and Mobile implementers)
- AC4 — On actual pairing, a custom Desktop avatar appears in the Mobile remote Agent list and chat header after refresh or reconnect, including when the Agent is outside the first catalog page. Image replacement, managed byte changes under the same file entry ID, and emoji restoration update both surfaces. Read or decode failure uses the emoji or name initial, and disconnect clears connection-owned images (verification: paired Desktop and Mobile app replay; owner: Mobile implementer)

## Risks

The existing encoder fixes dimensions but does not establish a 24 KiB upper bound for all uploaded images. Validate representative WebP sizes during implementation and record how often the cap causes fallback. A release needs the shared protocol package and both consumer implementations. Passing the desktop contract tests does not establish Mobile rendering.
