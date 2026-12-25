# Agent Note: Avoid blocking Agent context on slow GitHub status lookups

Status: implemented

English | [中文](2026-12-25-github-agent-context-cache.zh.md)

## Problem

`collectAgentPluginContext` waits at most 1500 ms for all `agent.context.provide` handlers. The GitHub plugin provider called `adapter.getWorkspaceStatus(workspacePath)` synchronously on every prompt build. On this machine that lookup ran `gh auth status` (~1.22 s) and `gh pr view ... --json ...` (~1.40 s) sequentially, exceeding the 1500 ms budget before the provider could return. The adapter's workspace-status cache was also only 5 s (`AUTH_CACHE_TTL_MS` 15 s), while Agent turns happen several seconds apart, so the lookup frequently started cold. Every Agent turn therefore logged `Agent context from plugin "builtin.github" timed out` and returned `null`, leaving the active PR summary out of the prompt.

## Decision

Make the GitHub Agent context provider cache-first and stale-while-revalidate:

- Cache the normalized `AgentContextItem` per workspace and settings identity (`githubHost` and `ghExecutablePath`) for 60 s fresh and up to 10 minutes stale.
- Return a fresh cached item immediately. For a stale item, return it immediately and start one deduplicated background refresh; a first uncached lookup waits at most 400 ms for a fast local result, then returns `null` while the refresh continues asynchronously.
- Background refreshes use their own 30 s timeout and do not inherit the per-call hook signal, so an aborted prompt build cannot cancel the cache update.
- Raise the adapter's workspace-status and auth cache TTLs to 30 s to reduce repeated `gh` calls while the provider refresh runs.

## Alternatives considered

- Raise `PLUGIN_CONTEXT_TIMEOUT_MS`: still blocks every Agent turn on `gh` latency and can time out on slower networks.
- Only increase the adapter TTL: a cold first lookup still exceeds 1500 ms and is discarded by the hook timeout.
- Add per-plugin timeouts: delays prompt construction without avoiding the repeated network work.
- Disable GitHub context injection: removes the feature instead of fixing its latency.

## Consequences

A brand-new workspace may omit the PR summary on its first turn while the background refresh finishes; subsequent turns use the cached value. While refreshes fail, a previously loaded PR summary can remain up to the 10-minute stale window. Cache entries are scoped to the provider instance and settings identity, so changing host or `gh` executable does not reuse stale data.

## Verification

- Regression — `agentContext.test.ts`: a slow first lookup returns `null` within the short budget, then the next turn receives the cached PR summary without another `getWorkspaceStatus` call.
- Regression — `agentContext.test.ts`: a stale item is returned immediately while one background refresh runs, and the refreshed item is served afterward.
- Regression — `agentContext.test.ts`: disabled `agentInjectContext` skips the lookup entirely.
- Regression — `githubAdapter.test.ts`: existing PR context, auth cache and workspace status behavior remains green.
