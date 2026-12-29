import { describe, expect, it } from 'vitest'

import {
  AgentSubagentDelegationSchema,
  matchLocalSubagentToolName,
  normalizeSubagentDelegation,
  subagentDelegationEquals
} from '../agentSubagentDelegation'

describe('agentSubagentDelegation', () => {
  it('requires an explicit members array on AgentSubagentDelegationSchema instead of fabricating a default', () => {
    expect(AgentSubagentDelegationSchema.safeParse({}).success).toBe(false)
    expect(
      AgentSubagentDelegationSchema.safeParse({
        members: [{ agentId: 'agent-a', model: 'provider-1::gpt-5' }]
      }).success
    ).toBe(true)
  })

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

  it('matches cherry-subagents tool wire-name variants across runtimes', () => {
    expect(matchLocalSubagentToolName('mcp__cherry-subagents__agent_delegate')).toBe('agent_delegate')
    expect(matchLocalSubagentToolName('mcp__cherry_subagents__agent_list')).toBe('agent_list')
    expect(matchLocalSubagentToolName('mcp_cherry-subagents.delegation_cancel')).toBe('delegation_cancel')
    expect(matchLocalSubagentToolName('cherry-subagents:agent_delegate')).toBe('agent_delegate')
    expect(matchLocalSubagentToolName('cherry-subagents/agent_delegate')).toBe('agent_delegate')
    expect(matchLocalSubagentToolName('mcp__cherry-subagents__delegation_respond_approval')).toBe(
      'delegation_respond_approval'
    )
    expect(matchLocalSubagentToolName('mcp__cherry-subagents_0123456789ab__agent_list')).toBe('agent_list')
    expect(matchLocalSubagentToolName('mcp_cherry-subagents_0123456789ab_agent_list')).toBe('agent_list')
    expect(matchLocalSubagentToolName('agent_list')).toBeUndefined()
    expect(matchLocalSubagentToolName('mcp__other__agent_delegate')).toBeUndefined()
  })

  it('unwraps Antigravity lazy call_mcp_tool payloads only for cherry-subagents servers', () => {
    expect(
      matchLocalSubagentToolName('call_mcp_tool', {
        ServerName: 'cherry-subagents',
        ToolName: 'delegation_respond_approval'
      })
    ).toBe('delegation_respond_approval')
    expect(
      matchLocalSubagentToolName('call_mcp_tool', {
        ServerName: 'cherry-subagents_0123456789ab',
        ToolName: 'agent_delegate'
      })
    ).toBe('agent_delegate')
    expect(
      matchLocalSubagentToolName('call_mcp_tool', {
        serverName: 'cherry-subagents',
        toolName: 'agent_list'
      })
    ).toBe('agent_list')
    expect(
      matchLocalSubagentToolName('call_mcp_tool', {
        ServerName: 'other-server',
        ToolName: 'agent_list'
      })
    ).toBeUndefined()
    expect(matchLocalSubagentToolName('call_mcp_tool', { ServerName: 'cherry-subagents' })).toBeUndefined()
    expect(
      matchLocalSubagentToolName('other_wrapper', {
        ServerName: 'cherry-subagents',
        ToolName: 'agent_list'
      })
    ).toBeUndefined()
  })
})
