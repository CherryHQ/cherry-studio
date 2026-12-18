import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { describe, expect, it } from 'vitest'

import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { AGENT_TYPES, type AgentType } from '@shared/data/api/schemas/agents'

import {
  hostToolsEnabled,
  resolveAgentCapabilities,
  resolveAgentMcpToolExposure,
  resolveMountedMcpServers
} from '../builtinAgentCapabilities'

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
    resolveAgentMcpToolExposure(agent, options).allowsTool('cherry-tools', 'render_ui')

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
  it('disables diagnosis and files independently of navigation on the shared assistant server', () => {
    const options = { channelLinked: false }
    const support = agentOf('pi-durable', BUILTIN_AGENT_ROLE.SUPPORT)
    const doctor = agentOf('pi-durable', BUILTIN_AGENT_ROLE.DOCTOR)
    expect(resolveMountedMcpServers(doctor, options).has('doctor')).toBe(true)
    expect(resolveMountedMcpServers(support, options).has('assistant-files')).toBe(true)
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.plugins.disabled_ids', [
      'builtin.assistant-files',
      'builtin.cherry-doctor'
    ])
    try {
      const exposure = resolveAgentMcpToolExposure(support, options)
      expect(exposure.allowsTool('assistant', 'navigate')).toBe(true)
      expect(exposure.allowsTool('assistant', 'diagnose')).toBe(false)
      expect(resolveMountedMcpServers(support, options).has('assistant-files')).toBe(false)
      expect(resolveMountedMcpServers(doctor, options).has('doctor')).toBe(false)
    } finally {
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.plugins.disabled_ids', [])
    }
  })

  it.each(AGENT_TYPES)('keeps host tools off channel-linked Cherry Assistant sessions on %s', (type) => {
    expect(hostToolsEnabled(agentOf(type, BUILTIN_AGENT_ROLE.ASSISTANT), { channelLinked: false })).toBe(true)
    expect(hostToolsEnabled(agentOf(type, BUILTIN_AGENT_ROLE.ASSISTANT), { channelLinked: true })).toBe(false)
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

describe('Agent memory mounting', () => {
  it('unmounts dedicated servers without losing the shared skill transport', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.plugins.disabled_ids', [
      'builtin.memory',
      'builtin.skill-manager',
      'builtin.mcp-manager'
    ])
    try {
      const mounted = resolveMountedMcpServers(agentOf('pi-durable'), { channelLinked: false })
      expect(mounted.has('agent-memory')).toBe(false)
      expect(mounted.has('mcp-manager')).toBe(false)
      expect(mounted.has('skills')).toBe(true)
    } finally {
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.plugins.disabled_ids', [])
    }
  })
  it.each(AGENT_TYPES)('mounts memory by default on %s', (type) => {
    expect(resolveMountedMcpServers(agentOf(type), { channelLinked: false }).has('agent-memory')).toBe(true)
  })

  it.each([
    'mcp__agent-memory__memory',
    'mcp__agent_memory__memory',
    'mcp__agent-memory',
    'mcp__agent_memory',
    'mcp__agent-memory__*',
    'mcp__agent_memory__*',
    'mcp__*'
  ])('unmounts memory when disabled by %s on every runtime', (rule) => {
    for (const type of AGENT_TYPES) {
      const mounted = resolveMountedMcpServers(
        { type, configuration: {}, disabledTools: [rule] },
        { channelLinked: false }
      )
      expect(mounted.has('agent-memory')).toBe(false)
    }
  })

  it.each(AGENT_TYPES)('keeps memory mounted when an unrelated tool is disabled on %s', (type) => {
    expect(
      resolveMountedMcpServers(
        { type, configuration: {}, disabledTools: ['mcp__cherry-tools__notify'] },
        { channelLinked: false }
      ).has('agent-memory')
    ).toBe(true)
  })
})
