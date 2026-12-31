import { describe, expect, it } from 'vitest'

import { type AgentCreateValues, buildCreateAgentCommand } from '../agentCreateCommand'
import type { AgentCreateSettings } from '../agentForm'
import { AGENT_RUNTIME_CAPABILITIES } from '../agentRuntimeCapabilities'

const values: AgentCreateValues = {
  agentType: 'claude-code',
  permissionMode: 'auto',
  avatar: '🤖',
  name: 'Researcher',
  modelId: 'provider::model',
  description: 'Investigates a topic',
  prompt: 'Use cited sources',
  knowledgeBaseIds: ['kb-1'],
  skillIds: ['skill-1']
}

const defaultSettings: AgentCreateSettings = {
  languageMode: 'inherit',
  languageCustom: '',
  envVarsText: ''
}

describe('buildCreateAgentCommand', () => {
  it.each(['claude-code', 'pi-durable'] as const)(
    'sends auto-selected MCP servers to a %s agent only when its runtime supports MCP',
    (agentType) => {
      const command = buildCreateAgentCommand({ ...values, agentType, mcpServerIds: ['mcp-1'] })

      if (AGENT_RUNTIME_CAPABILITIES[agentType].mcp) expect(command.mcps).toEqual(['mcp-1'])
      else expect(command).not.toHaveProperty('mcps')
    }
  )

  it('carries image bytes in the Agent creation command, preserving its emoji fallback', () => {
    const avatarImage = new Uint8Array([1, 2, 3])
    expect(buildCreateAgentCommand({ ...values, avatarImage })).toMatchObject({
      avatarImage,
      configuration: { avatar: values.avatar }
    })
  })

  it('maps every agent-specific field', () => {
    expect(buildCreateAgentCommand(values)).toEqual({
      type: 'claude-code',
      name: 'Researcher',
      model: 'provider::model',
      planModel: 'provider::model',
      smallModel: 'provider::model',
      description: 'Investigates a topic',
      instructions: 'Use cited sources',
      knowledgeBaseIds: ['kb-1'],
      skillIds: ['skill-1'],
      configuration: {
        avatar: '🤖',
        permission_mode: 'auto'
      }
    })
  })

  it('sends switched-off tools and the advanced settings under the configuration keys the edit dialog saves', () => {
    const command = buildCreateAgentCommand({
      ...values,
      agentType: 'pi-durable',
      disabledTools: ['write', 'bash'],
      agentSettings: {
        languageMode: 'custom',
        languageCustom: '日本語',
        envVarsText: 'API_KEY=secret\n\nQUERY=a=b'
      }
    })

    expect(command.disabledTools).toEqual(['write', 'bash'])
    expect(command.configuration).toEqual({
      avatar: '🤖',
      permission_mode: 'auto',
      language: '日本語',
      env_vars: { API_KEY: 'secret', QUERY: 'a=b' }
    })
  })

  it('stores "no language constraint" as null, unlike following the global language', () => {
    const command = buildCreateAgentCommand({
      ...values,
      agentSettings: { ...defaultSettings, languageMode: 'off' }
    })

    expect(command.configuration).toHaveProperty('language', null)
  })

  it('leaves the configuration and tools untouched when every advanced setting is at its default', () => {
    const command = buildCreateAgentCommand({ ...values, disabledTools: [], agentSettings: defaultSettings })

    expect(command.configuration).toEqual({ avatar: '🤖', permission_mode: 'auto' })
    expect(command).not.toHaveProperty('disabledTools')
  })

  it('uses pi-durable runtime defaults and omits unsupported model tiers', () => {
    expect(buildCreateAgentCommand({ ...values, agentType: 'pi-durable', permissionMode: 'acceptEdits' })).toEqual({
      type: 'pi-durable',
      name: 'Researcher',
      model: 'provider::model',
      description: 'Investigates a topic',
      instructions: 'Use cited sources',
      knowledgeBaseIds: ['kb-1'],
      skillIds: ['skill-1'],
      configuration: { avatar: '🤖', permission_mode: 'acceptEdits' }
    })
  })

  it('builds a custom local-runtime agent command without a synthetic Cherry permission_mode and strips unsupported channel permission modes', () => {
    const command = buildCreateAgentCommand({
      ...values,
      agentType: 'local',
      modelId: null,
      mcpServerIds: ['mcp-1'],
      disabledTools: ['mcp__web-search__web_search'],
      agentSettings: {
        languageMode: 'custom',
        languageCustom: 'English',
        envVarsText: 'FOO=bar'
      },
      channels: [
        {
          type: 'telegram',
          name: 'Telegram',
          isActive: true,
          permissionMode: 'acceptEdits',
          config: { bot_token: 'secret' }
        }
      ],
      localRuntime: { providerId: 'prov-codex', presetId: 'codex', enabled: true }
    })

    expect(command).toEqual({
      type: 'local',
      name: 'Researcher',
      model: null,
      localRuntime: { providerId: 'prov-codex', presetId: 'codex', enabled: true },
      description: 'Investigates a topic',
      instructions: 'Use cited sources',
      knowledgeBaseIds: ['kb-1'],
      skillIds: ['skill-1'],
      mcps: ['mcp-1'],
      disabledTools: ['mcp__web-search__web_search'],
      channels: [
        {
          type: 'telegram',
          name: 'Telegram',
          isActive: true,
          permissionMode: null,
          config: { bot_token: 'secret' }
        }
      ],
      configuration: {
        avatar: '🤖',
        local_profile: true,
        language: 'English',
        env_vars: { FOO: 'bar' }
      }
    })
  })

  it.each(['antigravity-acp', 'codex', 'claude', 'opencode', 'deepseek-harness'] as const)(
    'persists bypassPermissions for supported custom local preset %s',
    (presetId) => {
      const command = buildCreateAgentCommand({
        ...values,
        agentType: 'local',
        modelId: null,
        permissionMode: 'bypassPermissions',
        localRuntime: { providerId: `prov-${presetId}`, presetId, enabled: true }
      })

      expect(command.configuration).toMatchObject({
        local_profile: true,
        permission_mode: 'bypassPermissions'
      })
    }
  )

  it.each(['cursor', 'kiro', 'hermes', 'openclaw', undefined] as const)(
    'omits permission_mode when custom local preset %s does not support Full Access default',
    (presetId) => {
      const command = buildCreateAgentCommand({
        ...values,
        agentType: 'local',
        modelId: null,
        permissionMode: 'bypassPermissions',
        localRuntime: { providerId: `prov-${presetId ?? 'custom'}`, ...(presetId ? { presetId } : {}), enabled: true }
      })

      expect(command.configuration).not.toHaveProperty('permission_mode')
      expect(command.configuration).toMatchObject({ local_profile: true })
    }
  )
})
