import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import { describe, expect, it } from 'vitest'

import {
  APP_HOST_TOOL_NAMES,
  HOST_FILE_TOOL_NAMES,
  WORKSPACE_HOST_TOOL_NAMES
} from '@main/ai/toolApproval/assistantToolNames'
import { BUILTIN_AGENT_ROLE, type BuiltinAgentRole } from '@shared/ai/builtinAgent'
import type { LocalAgentRuntime } from '@shared/ai/localAgent'
import { AGENT_TYPES, type AgentType } from '@shared/data/api/schemas/agents'

import {
  hostToolsEnabled,
  resolveAgentCapabilities,
  resolveAgentMcpToolExposure,
  resolveAutomationAccess,
  resolveMountedMcpServers
} from '../builtinAgentCapabilities'
import { builtinMcpContext } from '../builtinMcpContext'

const codexRuntime = {
  runtimeId: 'preset:codex',
  providerId: 'provider-codex',
  presetId: 'codex',
  enabled: true,
  args: [],
  env: {}
} satisfies LocalAgentRuntime

const agentOf = (type: AgentType, builtinRole?: BuiltinAgentRole) => ({
  id: 'agent',
  name: 'Test agent',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  orderKey: 'a0',
  model: null,
  modelName: null,
  type,
  configuration: builtinRole ? { builtin_role: builtinRole } : {},
  localRuntime: type === 'local' ? codexRuntime : undefined
})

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
  const offers = (agent: ReturnType<typeof agentOf>, options: { channelLinked: boolean; genUiEnabled?: boolean }) =>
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

  // Catches a channel gaining the host file tools or the Agent tools that come with the desktop surface.
  it.each(['claude-code', 'pi-durable'] as const)(
    'gives a channel-linked Cherry Assistant the app tools of Support and nothing else from the host on %s',
    (type) => {
      const offered = (role: BuiltinAgentRole, channelLinked: boolean) => {
        const { allowsTool } = resolveAgentMcpToolExposure(agentOf(type, role), { channelLinked })
        return {
          app: APP_HOST_TOOL_NAMES.filter((tool) => allowsTool('app', tool)),
          files: HOST_FILE_TOOL_NAMES.filter((tool) => allowsTool('files', tool)),
          agents: [...WORKSPACE_HOST_TOOL_NAMES, 'agent_create', 'assistant_create', 'config_update'].filter((tool) =>
            allowsTool('workspace', tool)
          )
        }
      }

      const channel = offered(BUILTIN_AGENT_ROLE.ASSISTANT, true)
      expect(channel.app).toEqual(offered(BUILTIN_AGENT_ROLE.SUPPORT, true).app)
      expect(channel.app).toHaveLength(5)
      expect(channel).toMatchObject({ files: [], agents: [] })
      // The desktop surface keeps what the channel leaves out.
      expect(offered(BUILTIN_AGENT_ROLE.ASSISTANT, false)).toEqual({
        app: channel.app,
        files: [...HOST_FILE_TOOL_NAMES],
        agents: [...WORKSPACE_HOST_TOOL_NAMES]
      })
      expect(offered(BUILTIN_AGENT_ROLE.SUPPORT, true).files).toEqual([...HOST_FILE_TOOL_NAMES])
    }
  )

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

describe('Redaction tools', () => {
  it.each(['pi-durable', 'claude-code'] as const)(
    'limits ordinary %s sessions to the redaction subset of app',
    (type) => {
      const agent = agentOf(type)
      const local = { sourceChannel: null, channels: [], allowAnyOwnedChannel: false }
      const context = builtinMcpContext(agent, [], local)
      expect(context.toolsByServer.get('app')).toEqual(
        new Set(['redaction_status', 'redaction_overview', 'redaction_update'])
      )
      expect(
        builtinMcpContext(agentOf(type, BUILTIN_AGENT_ROLE.ASSISTANT), [], local).allowsTool('app', 'redaction_update')
      ).toBe(true)
      expect(resolveAgentMcpToolExposure(agent, { channelLinked: true }).allowsTool('app', 'redaction_status')).toBe(
        false
      )
      expect(
        builtinMcpContext(agentOf(type, BUILTIN_AGENT_ROLE.DOCTOR), [], local).allowsTool('app', 'redaction_update')
      ).toBe(false)
      expect(
        builtinMcpContext({ type, disabledTools: ['mcp__app__redaction_update'] } as never, [], local).allowsTool(
          'app',
          'redaction_update'
        )
      ).toBe(false)
    }
  )
})

describe('Agent browser mounting', () => {
  it('allows both browser and computer control on a supportsSessionMcp local agent and honors per-group opt-out', () => {
    const agent = agentOf('local')
    const options = { channelLinked: false, computerUseEnabled: true }
    expect(resolveMountedMcpServers(agent, options).has('automation')).toBe(true)
    expect(resolveAutomationAccess(agent, { ...options, browserEnabled: true })).toEqual({
      browser: true,
      computer: true
    })
    expect(
      resolveAutomationAccess({ ...agent, disabledTools: ['mcp__computer'] }, { ...options, browserEnabled: true })
    ).toEqual({
      browser: true,
      computer: false
    })
  })

  it.each([
    ['missing binding', undefined],
    ['no session MCP support', { ...codexRuntime, presetId: 'openclaw' }]
  ] as const)('keeps automation unmounted for a local Agent with %s', (_, localRuntime) => {
    const mounted = resolveMountedMcpServers(
      { type: 'local', configuration: {}, localRuntime },
      { channelLinked: false, browserEnabled: true, computerUseEnabled: true }
    )
    expect(mounted.has('automation')).toBe(false)
  })

  it.each(AGENT_TYPES)('honors the built-in browser opt-out on %s', (type) => {
    expect(
      resolveMountedMcpServers(
        { ...agentOf(type), disabledTools: ['mcp__browser'] },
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
