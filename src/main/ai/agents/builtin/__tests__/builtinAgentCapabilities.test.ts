import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import { describe, expect, it } from 'vitest'

import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { AGENT_TYPES, type AgentType } from '@shared/data/api/schemas/agents'

import {
  hostToolsEnabled,
  resolveAgentCapabilities,
  resolveAgentMcpToolExposure,
  resolveAutomationAccess,
  resolveMountedMcpServers
} from '../builtinAgentCapabilities'
import { builtinMcpContext } from '../builtinMcpContext'

const agentOf = (type: AgentType, builtinRole?: string) =>
  ({ type, configuration: builtinRole ? { builtin_role: builtinRole } : {} }) as never

describe('resolveAgentCapabilities', () => {
  it('does not grant host tools to an unrecognized role', () => {
    const capabilities = resolveAgentCapabilities({ configuration: { builtin_role: 'assistantt' } as never })
    expect(capabilities.hostTools).toBeUndefined()
    expect(capabilities.allKnowledgeBases).toBe(false)
  })

  it('closes Cherry Support to its own bundle', () => {
    const capabilities = resolveAgentCapabilities({ configuration: { builtin_role: BUILTIN_AGENT_ROLE.SUPPORT } })
    expect(capabilities.environment).toBe('sealed')
  })

  it('withholds arbitrary Agent creation from Cherry Support', () => {
    const support = resolveAgentCapabilities({ configuration: { builtin_role: BUILTIN_AGENT_ROLE.SUPPORT } })
    const assistant = resolveAgentCapabilities({ configuration: { builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT } })

    expect(support.hostTools?.tools).not.toContain('create_agent')
    // Assistant declares no subset, so the server uses the default tool set.
    expect(assistant.hostTools?.tools).toBeUndefined()
  })
})

describe('render_ui exposure', () => {
  const offers = (agent: never, options: { channelLinked: boolean; genUiEnabled?: boolean }) =>
    resolveAgentMcpToolExposure(agent, options).allowsTool('gen-ui', 'render_ui')

  // Catches render_ui reaching people who read only text, a headless Doctor, or a user who switched it off.
  it.each(AGENT_TYPES)('offers render_ui only to unlinked sessions with the switch on, on %s', (type) => {
    expect(offers(agentOf(type), { channelLinked: false, genUiEnabled: true })).toBe(true)
    expect(offers(agentOf(type), { channelLinked: true, genUiEnabled: true })).toBe(false)
    expect(offers(agentOf(type), { channelLinked: false, genUiEnabled: false })).toBe(false)
    expect(offers(agentOf(type), { channelLinked: false })).toBe(false)
    expect(offers(agentOf(type, BUILTIN_AGENT_ROLE.DOCTOR), { channelLinked: false, genUiEnabled: true })).toBe(false)
  })
})

describe('hostToolsEnabled', () => {
  it('disables diagnosis and files independently of navigation on the shared app server', () => {
    const options = { channelLinked: false }
    const support = agentOf('pi-durable', BUILTIN_AGENT_ROLE.SUPPORT)
    const doctor = agentOf('pi-durable', BUILTIN_AGENT_ROLE.DOCTOR)
    expect(resolveMountedMcpServers(doctor, options).has('app')).toBe(true)
    expect(resolveMountedMcpServers(support, options).has('files')).toBe(true)
    mockBuiltinPlugins(['builtin.files'])
    try {
      const exposure = resolveAgentMcpToolExposure(support, options)
      expect(exposure.allowsTool('app', 'navigate')).toBe(true)
      expect(exposure.allowsTool('app', 'diagnose')).toBe(true)
      expect(resolveMountedMcpServers(support, options).has('files')).toBe(false)
      expect(resolveMountedMcpServers(doctor, options).has('app')).toBe(true)
    } finally {
      mockBuiltinPlugins([])
    }
    mockBuiltinPlugins(['builtin.app'])
    try {
      const exposure = resolveAgentMcpToolExposure(support, options)
      expect(exposure.allowsTool('app', 'navigate')).toBe(false)
      expect(exposure.allowsTool('app', 'diagnose')).toBe(false)
      expect(resolveMountedMcpServers(doctor, options).has('app')).toBe(false)
    } finally {
      mockBuiltinPlugins([])
    }
  })

  it.each(AGENT_TYPES)('keeps host tools off channel-linked Cherry Assistant sessions on %s', (type) => {
    expect(hostToolsEnabled(agentOf(type, BUILTIN_AGENT_ROLE.ASSISTANT), { channelLinked: false })).toBe(true)
    expect(hostToolsEnabled(agentOf(type, BUILTIN_AGENT_ROLE.ASSISTANT), { channelLinked: true })).toBe(false)
  })

  it('offers local Pi coordinators the same general capabilities as Cherry Assistant', () => {
    const agent = agentOf('pi-durable', BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT)
    const assistant = agentOf('pi-durable', BUILTIN_AGENT_ROLE.ASSISTANT)
    const local = { channelLinked: false, genUiEnabled: true, browserEnabled: true, computerUseEnabled: true }
    expect(resolveMountedMcpServers(agent, local)).toEqual(resolveMountedMcpServers(assistant, local))
    const exposure = resolveAgentMcpToolExposure(agent, local)
    expect(exposure.hostTools).toEqual(resolveAgentMcpToolExposure(assistant, local).hostTools)
    expect(exposure.allowsTool('workspace', 'create_agent')).toBe(true)
    expect(exposure.allowsTool('app', 'apply_setting')).toBe(true)
    expect(exposure.selfConfigEnabled).toBe(false)
    expect(exposure.resourceCreateEnabled).toBe(false)
    expect(exposure.genUiEnabled).toBe(true)
    expect(resolveAgentCapabilities(agent)).toMatchObject({ environment: 'open', allKnowledgeBases: true })
    expect(resolveAgentCapabilities(agent).hostTools?.files).toBeUndefined()
  })

  it('keeps host tools off channel-linked Personal Assistant sessions and non-Pi runtimes', () => {
    const agent = agentOf('pi-durable', BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT)
    const linked = { channelLinked: true, genUiEnabled: true, browserEnabled: true, computerUseEnabled: true }
    const assistant = agentOf('pi-durable', BUILTIN_AGENT_ROLE.ASSISTANT)
    expect(resolveMountedMcpServers(agent, linked)).toEqual(resolveMountedMcpServers(assistant, linked))
    expect(hostToolsEnabled(agent, { channelLinked: true })).toBe(false)
    expect(resolveAgentMcpToolExposure(agent, linked).genUiEnabled).toBe(false)
    for (const type of AGENT_TYPES.filter((type) => type !== 'pi-durable')) {
      expect(hostToolsEnabled(agentOf(type, BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT), { channelLinked: false })).toBe(
        false
      )
    }
  })

  it('honors disabled user switches and tool opt-outs for Personal Assistant', () => {
    const agent = {
      type: 'pi-durable' as const,
      configuration: { builtin_role: BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT },
      disabledTools: ['mcp__browser', 'mcp__agent-memory']
    }
    const local = { channelLinked: false, genUiEnabled: false, browserEnabled: true, computerUseEnabled: true }
    const enabled = resolveAutomationAccess(agent, local)
    expect(enabled).toEqual({ browser: false, computer: true })
    const disabled = { ...local, computerUseEnabled: false }
    expect(resolveMountedMcpServers(agent, disabled)).not.toContain('automation')
    expect(resolveMountedMcpServers(agent, local)).not.toContain('agent-memory')
    expect(resolveAgentMcpToolExposure(agent, local).genUiEnabled).toBe(false)
    expect(resolveAutomationAccess({ ...agent, disabledTools: ['mcp__computer'] }, local)).toEqual({
      browser: true,
      computer: false
    })
  })

  it('keeps Cherry Support host tools on Claude Code and Pi Durable, including channel-linked sessions', () => {
    for (const channelLinked of [false, true]) {
      expect(hostToolsEnabled(agentOf('claude-code', BUILTIN_AGENT_ROLE.SUPPORT), { channelLinked })).toBe(true)
      expect(hostToolsEnabled(agentOf('pi-durable', BUILTIN_AGENT_ROLE.SUPPORT), { channelLinked })).toBe(true)
      expect(hostToolsEnabled(agentOf('local', BUILTIN_AGENT_ROLE.SUPPORT), { channelLinked })).toBe(false)
    }
  })

  it.each(AGENT_TYPES)('never grants host tools to an ordinary Agent on %s', (type) => {
    expect(hostToolsEnabled(agentOf(type), { channelLinked: false })).toBe(false)
    expect(hostToolsEnabled(agentOf(type), { channelLinked: true })).toBe(false)
  })
})

describe('Agent browser mounting', () => {
  it.each(AGENT_TYPES)('honors the built-in browser opt-out on %s', (type) => {
    expect(
      resolveMountedMcpServers(
        { type, configuration: {}, disabledTools: ['mcp__browser'] },
        {
          channelLinked: false,
          browserEnabled: true
        }
      ).has('automation')
    ).toBe(false)
  })
  it.each(AGENT_TYPES)('requires enabled control and an interactive open environment on %s', (type) => {
    expect(
      resolveMountedMcpServers(agentOf(type), { channelLinked: false, browserEnabled: true }).has('automation')
    ).toBe(true)
    expect(resolveMountedMcpServers(agentOf(type), { channelLinked: false }).has('automation')).toBe(false)
    expect(
      resolveMountedMcpServers(agentOf(type), { channelLinked: true, browserEnabled: true }).has('automation')
    ).toBe(false)
    expect(
      resolveMountedMcpServers(agentOf(type, BUILTIN_AGENT_ROLE.SUPPORT), {
        channelLinked: false,
        browserEnabled: true
      }).has('automation')
    ).toBe(false)
  })
})

describe('Agent memory exposure', () => {
  it('unmounts dedicated servers independently of extensions', () => {
    mockBuiltinPlugins(['builtin.workspace', 'builtin.schedules'])
    try {
      const mounted = resolveMountedMcpServers(agentOf('pi-durable'), { channelLinked: false })
      expect(mounted.has('workspace')).toBe(false)
      expect(mounted.has('schedules')).toBe(false)
      expect(mounted.has('extensions')).toBe(true)
    } finally {
      mockBuiltinPlugins([])
    }
  })
  it.each(AGENT_TYPES)('allows memory by default on %s', (type) => {
    expect(resolveAgentMcpToolExposure(agentOf(type), { channelLinked: false }).allowsTool('workspace', 'memory')).toBe(
      true
    )
  })

  it.each([
    'mcp__workspace__memory',
    'mcp__workspace',
    'mcp__workspace__*',
    'mcp__agent-memory__memory',
    'mcp__agent_memory__memory',
    'mcp__agent-memory',
    'mcp__agent_memory',
    'mcp__agent-memory__*',
    'mcp__agent_memory__*',
    'mcp__*'
  ])('disables memory when disabled by %s on every runtime', (rule) => {
    for (const type of AGENT_TYPES) {
      expect(
        builtinMcpContext({ type, configuration: {}, disabledTools: [rule] } as never, [], {
          sourceChannel: null,
          channels: [],
          allowAnyOwnedChannel: false
        }).allowsTool('workspace', 'memory')
      ).toBe(false)
    }
  })

  it.each(AGENT_TYPES)('keeps memory allowed when an unrelated tool is disabled on %s', (type) => {
    expect(
      builtinMcpContext(
        { type, configuration: {}, disabledTools: ['mcp__schedules__notify', 'mcp__cherry-tools__notify'] } as never,
        [],
        { sourceChannel: null, channels: [], allowAnyOwnedChannel: false }
      ).allowsTool('workspace', 'memory')
    ).toBe(true)
  })
})
