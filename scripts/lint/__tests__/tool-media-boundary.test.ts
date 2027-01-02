import { expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

function toolMediaErrors(files: Record<string, string>) {
  return lintSources(files, { denyWarnings: true }).diagnostics.filter((d) => d.code.startsWith('tool-media('))
}

it('rejects raw agent-session message writes outside the service and writer', () => {
  const write = 'export function probe(messages: { saveMessage(input: unknown): void }) { messages.saveMessage({}) }\n'
  const errors = toolMediaErrors({
    'src/main/ai/agentSession/probe.ts': write,
    'src/main/ai/agentSession/persistence/AgentSessionMessageWriter.ts': write,
    'src/main/data/services/AgentSessionMessageService.ts': write
  })

  expect(errors.map((d) => [d.filename, d.code, d.line])).toEqual([
    ['src/main/ai/agentSession/probe.ts', 'tool-media(no-raw-message-write)', 1]
  ])
})

it('rejects PersistedMessageParts casts outside the writer', () => {
  const cast = 'export const parts = [] as unknown as PersistedMessageParts\n'
  const errors = toolMediaErrors({
    'src/main/ai/agentSession/probe.ts': cast,
    'src/main/ai/agentSession/persistence/AgentSessionMessageWriter.ts': cast
  })

  expect(errors.map((d) => [d.filename, d.code, d.line])).toEqual([
    ['src/main/ai/agentSession/probe.ts', 'tool-media(no-persisted-parts-cast)', 1]
  ])
})

it('rejects raw SQL against agent-session message tables outside data services', () => {
  const query = 'export const rows = sql`SELECT 1 FROM agent_session_message WHERE id = 1`\n'
  const errors = toolMediaErrors({
    'src/main/ai/agentSession/probe.ts': query,
    'src/main/data/services/Probe.ts': query
  })

  expect(errors.map((d) => [d.filename, d.code, d.line])).toEqual([
    ['src/main/ai/agentSession/probe.ts', 'tool-media(no-raw-message-table-sql)', 1]
  ])
})
