import { describe, expect, it } from 'vitest'

import type { McpToolResponse } from '@renderer/types/mcpTool'

import { getResourceIdentityResult } from '../resourceIdentityResult'

const structuredOutput = {
  ok: true as const,
  kind: 'agent' as const,
  agentId: 'agent-1',
  name: 'Researcher',
  emoji: '🤖',
  description: 'Researches topics',
  summary: ['Model: provider::model'],
  highlights: ['provider::model']
}

const expected = {
  kind: 'agent' as const,
  id: 'agent-1',
  name: 'Researcher',
  emoji: '🤖',
  description: 'Researches topics',
  summary: ['Model: provider::model'],
  highlights: ['provider::model'],
  action: 'created' as const,
  self: false
}

function createAgentToolResponse(response: unknown): McpToolResponse {
  return {
    id: 'create-agent-1',
    toolCallId: 'create-agent-1',
    tool: {
      id: 'assistant__create_agent',
      name: 'create_agent',
      type: 'mcp',
      serverId: 'assistant',
      serverName: 'assistant',
      inputSchema: { type: 'object' }
    },
    arguments: {},
    status: 'done',
    response
  }
}

describe('create Agent result boundary', () => {
  it.each([
    structuredOutput,
    { structuredContent: structuredOutput },
    { data: structuredOutput },
    { details: structuredOutput },
    JSON.stringify(structuredOutput),
    [{ type: 'text', text: JSON.stringify(structuredOutput) }],
    {
      content: [
        { type: 'image', data: 'ignored' },
        { type: 'text', text: JSON.stringify(structuredOutput) }
      ]
    }
  ])('decodes supported transport envelopes into the result contract', (value) => {
    expect(getResourceIdentityResult(createAgentToolResponse(value))).toEqual(expected)
  })

  it('discards unrelated transport fields and decodes legacy create_agent payloads', () => {
    expect(
      getResourceIdentityResult(createAgentToolResponse({ ...structuredOutput, token: 'private-metadata' }))
    ).toEqual(expected)
    expect(
      getResourceIdentityResult(
        createAgentToolResponse({ ok: true, agentId: 'agent-older', name: 'Older', model: 'provider::model' })
      )
    ).toEqual({
      kind: 'agent',
      id: 'agent-older',
      name: 'Older',
      emoji: '',
      description: '',
      summary: [],
      action: 'created',
      self: false
    })
  })

  it.each([
    null,
    'invalid JSON',
    { ...structuredOutput, ok: false },
    { ...structuredOutput, agentId: 1 },
    { ok: true, agentId: 'agent-1' }
  ])('rejects malformed or incomplete results', (value) => {
    expect(getResourceIdentityResult(createAgentToolResponse(value))).toBeUndefined()
  })
})
