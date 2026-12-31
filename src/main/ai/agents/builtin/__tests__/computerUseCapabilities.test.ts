import { describe, expect, it } from 'vitest'

import { AGENT_TYPES } from '@shared/data/api/schemas/agents'

import { resolveMountedMcpServers } from '../builtinAgentCapabilities'

describe('desktop control mounting', () => {
  it.each(AGENT_TYPES)('restricts desktop control to enabled interactive built-in runtimes (%s)', (type) => {
    const agent = { type, configuration: {}, disabledTools: [] }
    expect(resolveMountedMcpServers(agent, { channelLinked: false }).has('automation')).toBe(false)
    expect(resolveMountedMcpServers(agent, { channelLinked: false, computerUseEnabled: true }).has('automation')).toBe(
      type !== 'local'
    )
    expect(resolveMountedMcpServers(agent, { channelLinked: true, computerUseEnabled: true }).has('automation')).toBe(
      false
    )
    expect(
      resolveMountedMcpServers(
        { ...agent, disabledTools: ['mcp__computer'] },
        { channelLinked: false, computerUseEnabled: true }
      ).has('automation')
    ).toBe(false)
    expect(
      resolveMountedMcpServers(
        { ...agent, configuration: { builtin_role: 'support' } },
        { channelLinked: false, computerUseEnabled: true }
      ).has('automation')
    ).toBe(false)
  })
})
