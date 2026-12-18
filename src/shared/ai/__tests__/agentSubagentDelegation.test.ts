import { describe, expect, it } from 'vitest'

import {
  buildSubagentRosterPrompt,
  matchLocalSubagentToolName,
  normalizeSubagentDelegation,
  subagentDelegationEquals
} from '../agentSubagentDelegation'

describe('agentSubagentDelegation', () => {
  it('normalizes members by deduplicating, dropping self, trimming roles, and cleaning orphaned defaults', () => {
    expect(normalizeSubagentDelegation(undefined)).toBeUndefined()
    expect(normalizeSubagentDelegation({ members: [] })).toBeUndefined()
    expect(
      normalizeSubagentDelegation(
        {
          members: [
            { agentId: 'self-agent', role: 'ignore me' },
            {
              agentId: 'agent-a',
              role: '  code review  ',
              localModel: { kind: 'native', modelId: 'm1' },
              reasoningEffort: 'high'
            },
            { agentId: 'agent-a', role: 'duplicate' },
            { agentId: 'agent-b', role: '   ', localModel: { kind: 'native-default' }, reasoningEffort: 'default' }
          ],
          defaultAgentId: 'self-agent'
        },
        'self-agent'
      )
    ).toEqual({
      members: [
        {
          agentId: 'agent-a',
          role: 'code review',
          localModel: { kind: 'native', modelId: 'm1' },
          reasoningEffort: 'high'
        },
        { agentId: 'agent-b' }
      ]
    })
  })

  it('retains a valid defaultAgentId after normalization', () => {
    expect(
      normalizeSubagentDelegation({
        members: [{ agentId: 'agent-a' }, { agentId: 'agent-b', role: 'research' }],
        defaultAgentId: 'agent-b'
      })
    ).toEqual({
      members: [{ agentId: 'agent-a' }, { agentId: 'agent-b', role: 'research' }],
      defaultAgentId: 'agent-b'
    })
  })

  it('compares configurations canonically', () => {
    expect(subagentDelegationEquals(undefined, { members: [] })).toBe(true)
    expect(
      subagentDelegationEquals(
        { members: [{ agentId: 'a', role: '  review  ' }], defaultAgentId: 'missing' },
        { members: [{ agentId: 'a', role: 'review' }] }
      )
    ).toBe(true)
    expect(
      subagentDelegationEquals(
        { members: [{ agentId: 'a', localModel: { kind: 'cherry', modelId: 'p::m' }, reasoningEffort: 'high' }] },
        { members: [{ agentId: 'a', localModel: { kind: 'cherry', modelId: 'p::m' }, reasoningEffort: 'low' }] }
      )
    ).toBe(false)
    expect(
      subagentDelegationEquals({ members: [{ agentId: 'a' }], defaultAgentId: 'a' }, { members: [{ agentId: 'a' }] })
    ).toBe(false)
  })

  it('formats a runtime-agnostic prompt roster', () => {
    expect(buildSubagentRosterPrompt([])).toBe('')
    const prompt = buildSubagentRosterPrompt([
      { id: 'sub-1', name: 'Worker One', type: 'local', role: 'implementation', isDefault: true },
      { id: 'sub-2', name: 'Worker Two', type: 'pi-durable', isDefault: false }
    ])
    expect(prompt).toContain('target_agent_id: "sub-1", local, default')
    expect(prompt).toContain('— implementation')
    expect(prompt).toContain('target_agent_id: "sub-2", pi-durable')
    expect(prompt).toContain('ALWAYS prefer calling `agent_delegate`')
    expect(prompt).toContain('`agent_delegate`')
    expect(prompt).toContain('Never expose internal plumbing')
  })

  it('matches cherry-subagents tool wire-name variants across runtimes', () => {
    expect(matchLocalSubagentToolName('mcp__cherry-subagents__agent_delegate')).toBe('agent_delegate')
    expect(matchLocalSubagentToolName('mcp__cherry_subagents__agent_list')).toBe('agent_list')
    expect(matchLocalSubagentToolName('mcp_cherry-subagents.delegation_cancel')).toBe('delegation_cancel')
    expect(matchLocalSubagentToolName('cherry-subagents:agent_delegate')).toBe('agent_delegate')
    expect(matchLocalSubagentToolName('cherry-subagents/agent_delegate')).toBe('agent_delegate')
    expect(matchLocalSubagentToolName('mcp__cherry-subagents__delegation_respond_approval')).toBe(
      'delegation_respond_approval'
    )
    expect(matchLocalSubagentToolName('mcp__other__agent_delegate')).toBeUndefined()
  })
})
