import { expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

function readinessErrors(files: Record<string, string>) {
  return lintSources(files, { denyWarnings: true }).diagnostics.filter((d) => d.code.startsWith('session-readiness('))
}

it('rejects deprecated busy shorthand methods outside AgentSessionRuntimeService', () => {
  const probe = `export function check(runtime: { isSessionBusy(id: string): boolean; isSessionBusyForArchive(id: string): boolean }) {
  return runtime.isSessionBusy('s1') || runtime.isSessionBusyForArchive('s1')
}\n`
  const errors = readinessErrors({
    'src/main/ai/agents/probe.ts': probe,
    'src/main/ai/agentSession/AgentSessionRuntimeService.ts': probe
  })

  expect(errors.map((d) => [d.filename, d.code, d.line])).toEqual([
    ['src/main/ai/agents/probe.ts', 'session-readiness(no-deprecated-busy-shorthand)', 2],
    ['src/main/ai/agents/probe.ts', 'session-readiness(no-deprecated-busy-shorthand)', 2]
  ])
})

it('rejects ad-hoc busy primitive calls outside their owning modules', () => {
  const probe = `export function check(
  isAgentSessionRuntimeBusy: (s: unknown) => boolean,
  hasAgentSessionRuntimeBackgroundWork: (s: unknown) => boolean,
  toolApprovalRegistry: { hasSession(id: string): boolean },
  queue: { hasQueuedItemsForSession(id: string): boolean }
) {
  return (
    isAgentSessionRuntimeBusy({}) ||
    hasAgentSessionRuntimeBackgroundWork({}) ||
    toolApprovalRegistry.hasSession('s1') ||
    queue.hasQueuedItemsForSession('agent-session:s1')
  )
}\n`
  const errors = readinessErrors({
    'src/main/ai/agents/probe.ts': probe,
    'src/main/ai/agentSession/AgentSessionRuntimeService.ts': probe
  })

  expect(errors.map((d) => [d.filename, d.code, d.line])).toEqual([
    ['src/main/ai/agents/probe.ts', 'session-readiness(no-ad-hoc-busy-primitives)', 8],
    ['src/main/ai/agents/probe.ts', 'session-readiness(no-ad-hoc-busy-primitives)', 9],
    ['src/main/ai/agents/probe.ts', 'session-readiness(no-ad-hoc-busy-primitives)', 10],
    ['src/main/ai/agents/probe.ts', 'session-readiness(no-ad-hoc-busy-primitives)', 11]
  ])
})

it('rejects raw AGENT_SESSION_READINESS_CACHE_KEY access in renderer outside useAgentSessionReadiness', () => {
  const probe = `import { AGENT_SESSION_READINESS_CACHE_KEY } from '@shared/ai/agentSessionReadiness'
export const key = AGENT_SESSION_READINESS_CACHE_KEY('s1')\n`
  const errors = readinessErrors({
    'src/renderer/pages/agents/probe.ts': probe,
    'src/renderer/hooks/agent/useAgentSessionReadiness.ts': probe
  })

  expect(errors.map((d) => [d.filename, d.code, d.line])).toEqual([
    ['src/renderer/pages/agents/probe.ts', 'session-readiness(no-raw-readiness-cache)', 1],
    ['src/renderer/pages/agents/probe.ts', 'session-readiness(no-raw-readiness-cache)', 2]
  ])
})
