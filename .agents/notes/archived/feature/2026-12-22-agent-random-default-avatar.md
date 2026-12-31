# Agent Note: Random and ID-derived default Agent avatars

Status: implemented

English | [中文](2026-12-22-agent-random-default-avatar.zh.md)

## Problem

The create wizard gave every new Agent the same untouched default avatar, `cherry-ip:sprout` (the red sprout), so the Agent list showed identical icons. The `create_agent` tool gave Agents without a valid emoji `✨`. Many existing Agents are already stored with the default sprout.

## Decision

New Agents start with a random Cherry IP outfit and color. `pickRandomCherryIpAvatar()` in `@cherrystudio/cherry-avatar` picks from every outfit and color pairing except the default sprout/cherry pairing, so a random avatar never looks like an untouched default. The create wizard picks once per open and keeps the value in state, so re-renders keep the preview. The `create_agent` tool picks while planning, so an approved plan and its execution store the same avatar.

Existing Agents keep their stored data. `getAgentAvatarFromConfiguration(configuration, avatarSrc, agentId)` shows `deriveCherryIpAvatar(agentId)` when the stored avatar is empty or exactly `cherry-ip:sprout` and the Agent has no `builtin_role`. The derived avatar is a stable hash of the ID over the same outfit and color tables. Uploaded images and every other avatar render unchanged. Every surface that renders a known Agent passes its ID, including list and session icons, sidebar shortcuts, archive, profile pane, edit picker, composer chip, chat, selectors, library, history, selection windows, prompt settings, notifications and subagent rows.

The fallback writes nothing. A derived avatar is stored only after the user picks an avatar.

## Alternatives considered

- Rewriting stored `cherry-ip:sprout` rows to random avatars would write user data without telling deliberate choices apart either.
- A render-time random fallback would change between renders and between surfaces.
- Deriving only in the Agent list would leave the header chip, profile pane and messages on the red sprout for the same Agent.

## Consequences

- A user who deliberately picked the default red sprout also sees a derived avatar, because the stored tag `cherry-ip:sprout` has no color suffix and matches the untouched default. Sprout with any other color, and every other avatar, stays as chosen. The built-in Cherry Assistant keeps its sprout.
- On surfaces that pass an ID, an empty avatar now shows the derived avatar instead of `🤖`. Callers without an ID, such as snapshots of deleted Agents, keep `🤖`.
- Work tab icons (`AgentPage` and `useAgentTabIconChangeSync`) still read the stored avatar; the sync contract removes the icon for a cleared avatar. `create_agent` tool cards for existing Agents also show the stored avatar.
- `DEFAULT_AGENT_CREATE_AVATAR` (`✨`) remains only as the tool-card display fallback.

## Verification

- Regression — `packages/cherry-avatar/src/__tests__/cherryAvatar.test.ts`: random picks cover every pairing except sprout/cherry; derivation is stable per seed and spreads across all outfits and colors for random and sequential UUIDs.
- Regression — `src/renderer/utils/__tests__/agent.test.ts` and `resourceEntityIcon.test.tsx`: empty and untouched default avatars show the ID-derived avatar; custom, image, built-in and ID-less cases are unchanged.
- Regression — `ResourceCreateWizard.test.tsx`: one random avatar per open survives re-renders and changes on reopen; `agentConfigTools.integration.test.ts`: `create_agent` stores a random Cherry IP avatar.
- Regression — `AgentAvatarSync.test.tsx`: profile pane, task list and chat box show the same derived avatar and follow later picks.
- Limitation — Electron was not launched; rendering in the running app was not verified.
