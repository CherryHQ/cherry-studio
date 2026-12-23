import { describe, expect, it } from 'vitest'

import { resolveAgentMcpToolExposure } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { buildAgentConfigInstructions } from '@main/services/plugins/builtin/workspace/agentConfigInstructions'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'

function configInstructions(
  agent: Parameters<typeof resolveAgentMcpToolExposure>[0],
  { channelLinked = false, blocked = [] }: { channelLinked?: boolean; blocked?: string[] } = {}
) {
  const { allowsTool } = resolveAgentMcpToolExposure(agent, { channelLinked })
  return buildAgentConfigInstructions((server, tool) => {
    const id = `${server}/${tool}`
    return allowsTool(server, tool) && !blocked.includes(id) ? `<${id}>` : undefined
  }, agent.type === 'pi-durable')
}

describe('Agent configuration instructions', () => {
  it('sends a user-created Agent to its own create and settings tools, in the runtime call form', () => {
    const prompt = configInstructions({ type: 'pi-durable', configuration: {} })

    expect(prompt).toContain('<workspace/agent_create>')
    expect(prompt).toContain('<workspace/assistant_create>')
    expect(prompt).toContain('<workspace/config_update>')
    expect(prompt).toContain('<workspace/agent_avatar>')
    expect(prompt).not.toContain('For another Agent')
  })

  // With the settings named only in prose, Kimi K2.6 guessed reply_language, permission_mode and system_prompt.
  it.each([
    ['a user-created Agent', {}, 'workspace/agent_create', 'workspace/assistant_create', 'workspace/config_update'],
    [
      'Cherry Assistant',
      { builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT },
      'workspace/create_agent',
      'workspace/create_assistant',
      'workspace/update_agent'
    ]
  ])('spells out the real argument names for %s', (_name, configuration, createAgent, createAssistant, update) => {
    const prompt = configInstructions({ type: 'pi-durable', configuration }) ?? ''
    const argsOf = (tool: string) =>
      prompt.match(new RegExp(`<${tool}>[^\`]*\`\\{ ([^}]*) \\}\``))?.[1].split(', ') ?? []

    expect(argsOf(createAgent)).toEqual(
      expect.arrayContaining(['name', 'instructions', 'permissionMode?', 'language?'])
    )
    expect(argsOf(createAssistant)).toEqual(expect.arrayContaining(['name', 'prompt', 'emoji?']))
    expect(argsOf(createAssistant)).not.toContain('instructions')
    expect(argsOf(update)).toEqual(expect.arrayContaining(['permissionMode?', 'language?', 'instructions?']))
    expect(prompt).not.toContain('cherryApprovalExecution')
  })

  it('leaves recurring work to the independent Schedules instructions', () => {
    expect(configInstructions({ type: 'claude-code', configuration: {} })).not.toContain('cron')
  })

  // Catches guidance naming a tool the Agent disabled, which the runtime refuses when the model calls it.
  it.each([
    ['agent_avatar', 'workspace/agent_avatar', ['<workspace/config_update>']],
    ['config_update', 'workspace/config_update', ['<workspace/agent_create>', '<workspace/assistant_create>']],
    ['agent_create', 'workspace/agent_create', ['<workspace/assistant_create>', '<workspace/config_update>']]
  ])('leaves out a disabled %s and keeps the tools still available', (_tool, disabled, kept) => {
    const prompt = configInstructions({ type: 'pi-durable', configuration: {} }, { blocked: [disabled] }) ?? ''

    expect(prompt).not.toContain(`<${disabled}>`)
    for (const tool of kept) expect(prompt).toContain(tool)
  })

  it('gives no guidance when every create and settings tool is disabled', () => {
    expect(
      configInstructions(
        { type: 'pi-durable', configuration: {} },
        {
          blocked: [
            'workspace/agent_avatar',
            'workspace/agent_create',
            'workspace/assistant_create',
            'workspace/config_update'
          ]
        }
      )
    ).toBeUndefined()
  })

  it('points Cherry Assistant at its host create and update tools', () => {
    const prompt = configInstructions({
      type: 'claude-code',
      configuration: { builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT }
    })

    expect(prompt).toContain('<workspace/create_agent>')
    expect(prompt).toContain('<workspace/create_assistant>')
    expect(prompt).toContain('<workspace/update_agent>')
    expect(prompt).not.toContain('config_update')
  })

  it('keeps the available host create tool and omits update when agent lookup is blocked', () => {
    const prompt = configInstructions(
      { type: 'claude-code', configuration: { builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT } },
      { blocked: ['workspace/create_agent', 'workspace/agent_list'] }
    )
    expect(prompt).not.toContain('permissionMode?')
    expect(prompt).toContain('<workspace/create_assistant>')
    expect(prompt).not.toContain('<workspace/create_agent>')
    expect(prompt).not.toContain('<workspace/update_agent>')
  })

  // A channel-linked Cherry Assistant session leaves the workspace host create tools unmounted.
  it('names no tools a channel-linked Cherry Assistant session does not mount', () => {
    expect(
      configInstructions(
        { type: 'claude-code', configuration: { builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT } },
        { channelLinked: true }
      )
    ).toBeUndefined()
  })

  it.each([BUILTIN_AGENT_ROLE.SUPPORT, BUILTIN_AGENT_ROLE.DOCTOR])(
    'adds no create guidance for the built-in %s Agent, which mounts no create tools',
    (role) => {
      expect(configInstructions({ type: 'claude-code', configuration: { builtin_role: role } })).toBeUndefined()
    }
  )
})
