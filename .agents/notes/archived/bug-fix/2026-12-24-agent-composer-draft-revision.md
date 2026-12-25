# Agent Note: Keep newer agent drafts across stale composer unmounts

Status: implemented

English | [中文](2026-12-24-agent-composer-draft-revision.zh.md)

## Problem

Work and Scheduled tasks can mount the same agent session in two tabs of one renderer window. Both composers read and write the renderer-memory `agent.composer_draft.session_<id>` entry. A stale composer retaining draft A could write A over another tab’s newer draft B during unmount (#29900). Ordinary persistence also depended on command and knowledge-base callback identities. Refreshing session data could therefore save A again before unmount, advance its revision, and defeat the unmount guard. Switching the agent from that stale tab could then restore A over B (#29999). React Activity also reconnects passive effects when an inactive tab becomes visible. Reconnection reran ordinary persistence even with unchanged dependencies and reset the old composer’s revision to the latest one.

## Decision

Track a monotonic revision for each agent draft cache key on every write. Each composer records the revision it last observed or wrote. Ordinary persistence reads current serialization through an Effect Event and reacts to draft text, tokens, files, knowledge-base selection, and restoration state. Changes to command or knowledge-base callback identities alone do not trigger writes. Each effect setup compares its input identities with the previous setup, so Activity reconnection without a draft change skips persistence. The composer observes the current cache revision only on its first mount and after its own writes, retaining its old revision across Activity suspension. Explicit clearing stays unconditional. The final unmount flush calls `writeAgentDraftCacheIfCurrent`, which writes only while the cache still has the composer's expected revision. If another composer has written since, the stale composer skips its final write. A later local edit in any still-mounted composer writes normally and takes ownership.

## Alternatives considered

- Compare serialized drafts before the final write: this requires deep comparison of attachments and tokens, and identical content still advances ownership. Comparing the existing effect inputs by identity also avoids traversing full token payloads when a tab resumes.
- Always skip the final unmount write: edits made after the last reactive persistence are lost, including managed-sync token changes that the composer's shadow state never sees.
- Keep one draft cache per tab: this breaks the intentional same-session draft contract, so reopening the session from another tab loses the draft.

## Consequences

A local edit can take ownership of the shared draft. Refreshing session data, closing a stale tab, or switching its agent preserves a newer draft saved in another tab. Revisions live in renderer memory alongside the renderer-memory draft cache and are not shared across windows. Existing cross-window handoff continues to serialize and append drafts explicitly.

## Verification

- Regression — `AgentComposer.test.tsx` uses separate real tool providers for two composers sharing one session. After the first retains A and the second saves B, refreshing the first preserves B immediately, then closing it or switching its agent still restores B. Both branches fail on the original implementation with `draft A` at the distinguishing cache or editor assertion.
- Local editing — the stale composer can deliberately save C, and the other composer can continue editing afterward. A fault that makes ordinary writes conditional on the old revision fails the `draft C` cache assertion.
- Activity — a real `KeepAliveActivity` suspends the old composer while another saves B, then resumes it before close, agent switch, or an edit to C. The pre-repair candidate writes A over B on resume. Removing only the first-mount revision guard fails the final cache assertion after closing the resumed tab.
- Electron — open the same empty Work task in two tabs, extend “Organize materials before Friday” with “, including budget and contacts” in the second, return to the first, and switch its agent. The pre-repair candidate loses the suffix. The repaired candidate retains it.
- `pnpm test:renderer` over `agentDraftCache.test.ts`, `AgentComposer.test.tsx`, and `useComposerKnowledgeBaseScope.test.tsx` covers the callback and Activity paths. The earlier 231-test run lacked Activity suspension and did not establish the live tab behavior.
