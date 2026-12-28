import { describe, expect, it } from 'vitest'

import {
  AGENT_INSTRUCTIONS_MAX_BYTES,
  agentAuthorizationSchema,
  agentDetailSchema,
  agentMethods,
  controlMethods,
  modelOptionSchema,
  sessionSchema
} from '../src/agent'
import { connectionMethods } from '../src/index'

const time = '2026-12-28T00:00:00.000Z'

describe('Agent controls public contract', () => {
  it('advertises optional positive integer agentControlsVersion in connection.hello', () => {
    const hello = connectionMethods(agentAuthorizationSchema)['connection.hello'].result
    const legacy = { protocolVersion: 1, limits: {}, heartbeatMs: 20_000 }
    expect(hello.parse(legacy)).not.toHaveProperty('agentControlsVersion')
    expect(hello.parse({ ...legacy, agentControlsVersion: 1 }).agentControlsVersion).toBe(1)
    for (const agentControlsVersion of [0, -1, 1.5, '1']) {
      expect(hello.safeParse({ ...legacy, agentControlsVersion }).success).toBe(false)
    }
  })

  it('registers all 6 idempotent control RPCs without command receipts', () => {
    const expected = [
      'agent.agents.get',
      'agent.agents.updateControls',
      'agent.sessions.setModel',
      'agent.sessions.setEffort',
      'agent.sessions.setConfigOption',
      'agent.sessions.prepareControls'
    ] as const
    expect(Object.keys(controlMethods).sort()).toEqual([...expected].sort())
    for (const name of expected) {
      expect(agentMethods[name].kind).toBe('query')
    }
  })

  it('validates agent.agents.get and bounds agentDetailSchema instructions to 16 KiB UTF-8', () => {
    const getParams = agentMethods['agent.agents.get'].params
    expect(getParams.parse({ agentId: 'a1' })).toEqual({ agentId: 'a1' })
    expect(getParams.parse({ agentId: 'a1', sessionId: 's1' })).toEqual({ agentId: 'a1', sessionId: 's1' })
    expect(getParams.safeParse({ agentId: 'a1', includeSecrets: true }).success).toBe(false)

    const baseDetail = {
      agentId: 'a1',
      agentType: 'claude-code',
      name: 'Assistant',
      model: {
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',
        source: 'cherry',
        iconModelId: 'claude-sonnet-4-6',
        providerIconHint: 'anthropic'
      },
      modelDefaultKind: 'explicit',
      permission: {
        status: 'available',
        currentMode: 'auto',
        currentValue: 'auto',
        application: 'session',
        options: [{ mode: 'auto', value: 'auto', name: 'Auto' }]
      },
      reasoningEffort: 'high',
      serviceTier: 'standard',
      mcps: [{ id: 'mcp-1', name: 'Filesystem', enabled: true }],
      skills: [{ id: 'skill-1', name: 'Git', enabled: true }],
      knowledgeBases: [{ id: 'kb-1', name: 'Docs', enabled: true }],
      updatedAt: time
    }

    expect(agentDetailSchema.safeParse(baseDetail).success).toBe(true)
    expect(
      agentDetailSchema.safeParse({ ...baseDetail, instructions: 'a'.repeat(AGENT_INSTRUCTIONS_MAX_BYTES) }).success
    ).toBe(true)
    expect(
      agentDetailSchema.safeParse({ ...baseDetail, instructions: 'a'.repeat(AGENT_INSTRUCTIONS_MAX_BYTES + 1) }).success
    ).toBe(false)
    // 3-byte UTF-8 characters: 5462 * 3 = 16386 > 16384 even though UTF-16 length < 16384.
    expect(agentDetailSchema.safeParse({ ...baseDetail, instructions: '你'.repeat(5462) }).success).toBe(false)
    expect(agentDetailSchema.safeParse({ ...baseDetail, instructions: '你'.repeat(5461) }).success).toBe(true)
    // Extensible for forward compatibility.
    expect(agentDetailSchema.safeParse({ ...baseDetail, futureField: true }).success).toBe(true)
  })

  it('validates agent.agents.updateControls requires at least one control field and rejects unknown keys', () => {
    const params = agentMethods['agent.agents.updateControls'].params
    expect(params.safeParse({ agentId: 'a1' }).success).toBe(false)
    expect(params.safeParse({ agentId: 'a1', sessionId: 's1' }).success).toBe(false)
    expect(params.safeParse({ agentId: 'a1', model: null }).success).toBe(true)
    expect(
      params.safeParse({
        agentId: 'a1',
        permissionMode: 'bypassPermissions',
        confirmedFullAccess: true
      }).success
    ).toBe(true)
    expect(
      params.safeParse({
        agentId: 'a1',
        reasoningEffort: 'high',
        reasoningValidationModel: { providerId: 'openai', modelId: 'gpt-5' },
        serviceTier: 'fast'
      }).success
    ).toBe(true)
    expect(params.safeParse({ agentId: 'a1', permissionMode: 'invalid' }).success).toBe(false)
    expect(params.safeParse({ agentId: 'a1', model: null, env: { SECRET: '1' } }).success).toBe(false)
  })

  it('validates session control RPCs and optional effort on agent.sessions.create', () => {
    expect(agentMethods['agent.sessions.setModel'].params.safeParse({ sessionId: 's1', model: null }).success).toBe(
      true
    )
    expect(
      agentMethods['agent.sessions.setModel'].params.safeParse({
        sessionId: 's1',
        model: { providerId: 'openai', modelId: 'gpt-5' }
      }).success
    ).toBe(true)
    expect(
      agentMethods['agent.sessions.setEffort'].params.safeParse({
        sessionId: 's1',
        controlId: 'claude-effort',
        value: 'high',
        modelId: 'sonnet'
      }).success
    ).toBe(true)
    expect(
      agentMethods['agent.sessions.setConfigOption'].params.safeParse({
        sessionId: 's1',
        configId: 'allow_all',
        value: true,
        confirmedRisk: true
      }).success
    ).toBe(true)
    expect(
      agentMethods['agent.sessions.setConfigOption'].params.safeParse({
        sessionId: 's1',
        configId: 'mode',
        value: 'yolo',
        confirmedRisk: false
      }).success
    ).toBe(true)
    expect(agentMethods['agent.sessions.prepareControls'].params.safeParse({ sessionId: 's1' }).success).toBe(true)

    const createParams = agentMethods['agent.sessions.create'].params
    expect(
      createParams.safeParse({
        commandId: 'cmd-1',
        agentId: 'a1',
        workspace: { kind: 'system' },
        effort: { controlId: 'codex-effort', value: 'high', modelId: 'gpt-5.3-codex' }
      }).success
    ).toBe(true)
    expect(
      createParams.safeParse({
        commandId: 'cmd-2',
        agentId: 'a1',
        workspaceId: 'w1',
        effort: { value: 'medium' }
      }).success
    ).toBe(true)
    expect(
      createParams.safeParse({
        commandId: 'cmd-3',
        agentId: 'a1',
        workspace: { kind: 'system' },
        effort: { value: '' }
      }).success
    ).toBe(false)
  })

  it('preserves v0/v1 compatibility for agent list, model options, and session controls', () => {
    const legacyAgent = { agentId: 'a1', name: 'Agent' }
    expect(agentMethods['agent.agents.list'].result.safeParse({ items: [legacyAgent], nextCursor: null }).success).toBe(
      true
    )
    expect(
      agentMethods['agent.agents.list'].result.safeParse({
        items: [
          {
            ...legacyAgent,
            agentType: 'local',
            presetId: 'codex',
            modelDefaultKind: 'native-default',
            permissionMode: 'default',
            model: null
          }
        ],
        nextCursor: null
      }).success
    ).toBe(true)

    const legacyModel = { providerId: 'openai', modelId: 'gpt-5', name: 'GPT-5', providerName: 'OpenAI' }
    expect(modelOptionSchema.safeParse(legacyModel).success).toBe(true)
    expect(
      modelOptionSchema.safeParse({
        ...legacyModel,
        source: 'cherry',
        iconModelId: 'gpt-5',
        providerIconHint: 'openai',
        effort: { options: [{ value: 'high', name: 'High' }], defaultValue: 'medium' },
        serviceTier: { default: 'standard', options: ['standard', 'fast'] },
        capabilities: ['reasoning', 'function-call']
      }).success
    ).toBe(true)

    const legacySession = {
      sessionId: 's1',
      agentId: 'a1',
      workspaceId: 'w1',
      title: 'Chat',
      updatedAt: time,
      historyRevision: '1'
    }
    expect(sessionSchema.safeParse(legacySession).success).toBe(true)
    expect(
      sessionSchema.safeParse({
        ...legacySession,
        controls: {
          model: { providerId: 'openai', modelId: 'gpt-5', name: 'GPT-5', source: 'cherry' },
          modelOverride: true,
          permissionMode: 'auto',
          reasoningEffort: 'high',
          serviceTier: 'fast',
          localState: 'connected',
          effort: {
            controlId: 'claude-effort',
            currentValue: 'high',
            application: 'session',
            options: [{ value: 'high', name: 'High' }]
          },
          configOptions: [
            {
              configId: 'allow_all',
              name: 'Allow All',
              type: 'boolean',
              currentValue: false,
              confirmationValue: true
            }
          ]
        }
      }).success
    ).toBe(true)
  })
})
