import { setupTestDatabase } from '@test-helpers/db'
import {
  assistantReply,
  callKeyOf,
  createTestBinding,
  MODEL,
  respondingModel,
  scriptedModel
} from '@test-helpers/piTestSupport'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { runtimeId } from '@cherrystudio/agent-runtime'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { modelService } from '@data/services/ModelService'
import { createPiInteractionPorts } from '@main/ai/toolApproval/piToolGate'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { initializeBuiltinPlugins } from '@main/services/plugins/builtinAgentPlugins'
import { builtinPluginState } from '@main/services/plugins/builtinPluginState'
import { MODEL_CAPABILITY, type Model } from '@shared/data/types/model'

import type { AgentRuntimeEvent } from '../types'
import { createPiBehaviorHost } from './piBehaviorHost'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    ApiGatewayService: { captureAgentSessionUsage: () => ({ headers: {}, release: () => {} }) }
  } as Parameters<typeof mockApplicationFactory>[0])
})

const root = runtimeId<'thread'>('root')
const child = { backendId: runtimeId<'backend'>('pi'), id: runtimeId<'thread'>('restored-child') }
const openRouterKey = 'router/router:sonnet'
const anthropicKey = 'anthropic/anthropic:sonnet'

describe('Pi behavior host model lookup', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    dbh.db
      .insert(userProviderTable)
      .values([
        { providerId: 'router', name: 'OpenRouter', isEnabled: true, orderKey: 'a0' },
        { providerId: 'anthropic', name: 'Anthropic', isEnabled: true, orderKey: 'a1' },
        { providerId: 'disabled', name: 'Disabled', isEnabled: false, orderKey: 'a2' }
      ])
      .run()
    dbh.db
      .insert(userModelTable)
      .values([
        {
          id: 'router::sonnet',
          providerId: 'router',
          modelId: 'sonnet',
          name: 'Claude Sonnet 4.5',
          orderKey: 'a0',
          capabilities: ['function-call'],
          supportsStreaming: true
        },
        {
          id: 'anthropic::sonnet',
          providerId: 'anthropic',
          modelId: 'sonnet',
          name: 'Claude Sonnet 4.5',
          orderKey: 'a0',
          capabilities: ['function-call'],
          supportsStreaming: true
        },
        {
          id: 'disabled::sonnet',
          providerId: 'disabled',
          modelId: 'sonnet',
          name: 'Claude Sonnet 4.5',
          orderKey: 'a0',
          capabilities: ['function-call'],
          supportsStreaming: true
        },
        {
          id: 'router::image',
          providerId: 'router',
          modelId: 'image',
          name: 'Image',
          orderKey: 'a1',
          capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
          supportsStreaming: false
        },
        {
          id: 'router::off',
          providerId: 'router',
          modelId: 'off',
          name: 'Disabled model',
          orderKey: 'a2',
          capabilities: ['function-call'],
          supportsStreaming: true,
          isEnabled: false
        },
        {
          id: 'router::text',
          providerId: 'router',
          modelId: 'text',
          name: 'Text only',
          orderKey: 'a3',
          capabilities: [],
          supportsStreaming: true
        }
      ])
      .run()
  })

  async function createHost() {
    const rootModel = modelService.list({ enabled: true }).find((model) => model.id === 'anthropic::sonnet')!
    const binding = await createTestBinding({ stream: scriptedModel([]).model })
    return createPiBehaviorHost({
      input: { sessionId: 'session', agentId: 'agent', modelId: rootModel.id },
      root: () => root,
      model: rootModel,
      binding,
      rootModelKey: anthropicKey,
      bindModel: async (model: Model) => ({
        ...binding,
        model: { ...binding.model, id: model.id, provider: model.providerId }
      }),
      approval: {
        sessionId: 'session',
        workspacePath: '/tmp',
        agentDataPath: '/tmp',
        additionalReadOnlyRoots: [],
        getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
        getPermissionMode: () => 'default',
        isDisabled: () => false
      },
      usageSessionId: async () => 'usage',
      toolCallIdentity: async () => ({ toolCallId: 'call' }),
      emit: () => {},
      observe: () => {}
    })
  }

  it('selects the provider-qualified model even when the parent uses another provider', async () => {
    const { host } = await createHost()
    const candidates = await host.models.find('OpenRouter Claude Sonnet 4.5', root)
    expect(candidates).toEqual([{ key: openRouterKey, provider: 'router', model: 'sonnet', exact: true }])
  })

  it('leaves duplicate bare names ambiguous for the decision owner', async () => {
    const { host } = await createHost()
    const candidates = await host.models.find('Claude Sonnet 4.5', root)
    expect(candidates).toHaveLength(2)
    expect(candidates).toEqual(
      expect.arrayContaining([
        { key: openRouterKey, provider: 'router', model: 'sonnet', exact: true },
        { key: anthropicKey, provider: 'anthropic', model: 'sonnet', exact: true }
      ])
    )
  })

  it('enumerates enabled compatible models and restores a child with no previous lookup', async () => {
    const { host } = await createHost()
    expect(await host.models.find('', root)).toEqual(
      expect.arrayContaining([
        { key: openRouterKey, provider: 'router', model: 'sonnet', exact: false },
        { key: anthropicKey, provider: 'anthropic', model: 'sonnet', exact: false },
        { key: 'router/router:text', provider: 'router', model: 'text', exact: false }
      ])
    )
    expect(await host.models.find('', root)).toHaveLength(3)
    const restored = await createHost()
    expect((await restored.configureChild({ thread: child, modelKey: openRouterKey })).model).toMatchObject({
      id: 'router::sonnet',
      provider: 'router'
    })
    expect(await restored.host.models.current(child.id)).toEqual({
      parentModelKey: openRouterKey,
      defaultChildModelKey: openRouterKey,
      supportsTools: true
    })
  })

  it('caches non-matching models while looking up another name', async () => {
    const { host, configureChild } = await createHost()
    await host.models.find('No such model', root)
    host.models.find = async () => {
      throw new Error('Catalog should already be cached')
    }
    expect((await configureChild({ thread: child, modelKey: openRouterKey })).model.id).toBe('router::sonnet')
  })
})

describe('Pi approval identity', () => {
  // Separate Durable stores number their conversations and tasks alike, so two chats can ask with the same CallRef.
  it('keeps approvals from two sessions with the same call apart', async () => {
    const call = { thread: runtimeId<'thread'>('1'), key: callKeyOf('1') }
    const requests: { sessionId: string; approvalId: string }[] = []
    const ask = (sessionId: string) =>
      createPiInteractionPorts({
        root: () => call.thread,
        approval: {
          sessionId,
          workspacePath: '/workspace',
          agentDataPath: '/agent',
          additionalReadOnlyRoots: [],
          getPermissionMode: () => 'default',
          getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
          isDisabled: () => false
        },
        toolCallIdentity: async () => ({ toolCallId: `${sessionId}-call` }),
        emit: (event: AgentRuntimeEvent) => {
          if (event.type === 'tool-approval-request') requests.push({ sessionId, approvalId: event.request.approvalId })
        }
      }).approvals.authorize(
        { ...call, tool: 'Bash', args: { command: 'ls' }, nested: false, signal: new AbortController().signal },
        async () => false,
        (ask) => ask()
      )

    const first = ask('s1')
    const second = ask('s2')
    await vi.waitFor(() => expect(requests).toHaveLength(2))
    expect(requests[0].approvalId).not.toBe(requests[1].approvalId)

    toolApprovalRegistry.dispatch(requests[1].approvalId, { approved: true })
    toolApprovalRegistry.dispatch(requests[0].approvalId, { approved: false })

    await expect(second).resolves.toMatchObject({ kind: 'granted' })
    await expect(first).resolves.toMatchObject({ kind: 'denied' })
  })

  // An edit and resend can start a fresh Durable store under the same session, which numbers its calls again.
  it('gives each registration its own approval ID within one session', async () => {
    const call = { thread: runtimeId<'thread'>('1'), key: callKeyOf('1') }
    const ids: string[] = []
    const ports = createPiInteractionPorts({
      root: () => call.thread,
      approval: {
        sessionId: 's1',
        workspacePath: '/workspace',
        agentDataPath: '/agent',
        additionalReadOnlyRoots: [],
        getPermissionMode: () => 'default',
        getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
        isDisabled: () => false
      },
      toolCallIdentity: async () => ({ toolCallId: 'call' }),
      emit: (event: AgentRuntimeEvent) => {
        if (event.type === 'tool-approval-request') ids.push(event.request.approvalId)
      }
    })
    const askOnce = async () => {
      const answer = ports.approvals.authorize(
        { ...call, tool: 'Bash', args: { command: 'ls' }, nested: false, signal: new AbortController().signal },
        async () => false,
        (ask) => ask()
      )
      await vi.waitFor(() => expect(toolApprovalRegistry.peek(ids.at(-1) ?? '')).toBeDefined())
      toolApprovalRegistry.dispatch(ids.at(-1)!, { approved: true })
      return answer
    }

    await askOnce()
    await askOnce()

    expect(ids).toHaveLength(2)
    expect(ids[0]).not.toBe(ids[1])
  })
})

describe('Pi MCP consent lifecycle', () => {
  setupTestDatabase()
  const id = 'builtin.knowledge'
  const tool = 'mcp__knowledge__kb_manage'
  const target = { name: 'kb_manage', serverId: 'knowledge', serverName: 'knowledge' }
  const call = {
    thread: root,
    key: callKeyOf('parent-task'),
    tool,
    args: { id: 'one' },
    nested: true,
    parentToolCallId: 'outer'
  }
  function ports(onRequest: () => void) {
    initializeBuiltinPlugins([id])
    return createPiInteractionPorts({
      root: () => root,
      approval: {
        sessionId: 's1',
        workspacePath: '/workspace',
        agentDataPath: '/agent',
        additionalReadOnlyRoots: [],
        getPermissionMode: () => 'default',
        getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
        isDisabled: () => false,
        mcp: new Map([[tool, target]]),
        mountedServers: new Set([target.serverId])
      },
      toolCallIdentity: async () => ({ toolCallId: 'inner' }),
      emit(event) {
        if (event.type !== 'tool-approval-request') return
        onRequest()
        toolApprovalRegistry.dispatch(event.request.approvalId, { approved: true })
      }
    }).approvals
  }

  it('revokes a pending call when a built-in plugin is disabled and enabled again', async () => {
    const gate = ports(() => {
      builtinPluginState.update(id, { kind: 'plugin', enabled: false })
      builtinPluginState.update(id, { kind: 'plugin', enabled: true })
    })
    const result = await gate.authorize(
      { ...call, signal: new AbortController().signal },
      async () => false,
      (ask) => ask()
    )
    expect(result.kind).toBe('block')
  })

  it('rejects a restored answer for a different input or parent under the same task key', async () => {
    const card = vi.fn()
    const gate = ports(card)
    let memo: string | undefined
    const remember: Parameters<typeof gate.authorize>[2] = async (produce) => {
      memo ??= JSON.stringify(await produce())
      return JSON.parse(memo)
    }
    const run = (invocation: typeof call) =>
      gate.authorize({ ...invocation, signal: new AbortController().signal }, async () => false, remember)
    expect((await run(call)).kind).toBe('granted')
    expect((await run(call)).kind).toBe('granted')
    expect((await run({ ...call, args: { id: 'two' } })).kind).toBe('block')
    expect((await run({ ...call, parentToolCallId: 'other' })).kind).toBe('block')
    expect((await run({ ...call, nested: false })).kind).toBe('block')
    expect(card).toHaveBeenCalledTimes(1)
  })
})

describe('Pi goal verifier output budget', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    dbh.db
      .insert(userProviderTable)
      .values([{ providerId: 'anthropic', name: 'Anthropic', isEnabled: true, orderKey: 'a0' }])
      .run()
    dbh.db
      .insert(userModelTable)
      .values([
        {
          id: 'anthropic::sonnet',
          providerId: 'anthropic',
          modelId: 'sonnet',
          name: 'Claude Sonnet 4.5',
          orderKey: 'a0',
          capabilities: ['function-call'],
          supportsStreaming: true
        }
      ])
      .run()
  })

  async function createVerifierHost(script: ReturnType<typeof respondingModel>, options: { maxTokens?: number } = {}) {
    const rootModel = modelService.list({ enabled: true }).find((model) => model.id === 'anthropic::sonnet')!
    const baseBinding = await createTestBinding({ stream: script.model })
    const binding = {
      ...baseBinding,
      model: { ...baseBinding.model, maxTokens: options.maxTokens ?? MODEL.maxTokens }
    }
    const { host } = createPiBehaviorHost({
      input: { sessionId: 'session', agentId: 'agent', modelId: rootModel.id },
      root: () => root,
      model: rootModel,
      binding,
      rootModelKey: anthropicKey,
      approval: {
        sessionId: 'session',
        workspacePath: '/tmp',
        agentDataPath: '/tmp',
        additionalReadOnlyRoots: [],
        getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
        getPermissionMode: () => 'default',
        isDisabled: () => false
      },
      usageSessionId: async () => 'usage',
      toolCallIdentity: async () => ({ toolCallId: 'call' }),
      emit: () => {},
      observe: () => {}
    })
    return { host, script }
  }

  function verifyWith(host: Awaited<ReturnType<typeof createVerifierHost>>['host']) {
    return host.verifier.verify(
      { thread: root, objective: 'Ship the change', claim: { evidence: 'tests passed' }, context: [] },
      new AbortController().signal
    )
  }

  async function verifierMaxTokens(maxTokens: number) {
    const script = respondingModel(() => assistantReply('{"verdict":"met","reason":"all checks passed"}'))
    const { host } = await createVerifierHost(script, { maxTokens })
    expect(await verifyWith(host)).toEqual({ verdict: 'met', reason: 'all checks passed' })
    return script.calls[0].maxTokens
  }

  it('leaves room beyond 4,096 tokens for reasoning before the verdict', async () => {
    expect(await verifierMaxTokens(0)).toBe(60_000)
  })

  it('caps the verifier budget to the model output limit when it is smaller', async () => {
    expect(await verifierMaxTokens(16_384)).toBe(16_384)
  })

  it('caps the verifier budget at 60,000 when the model allows more', async () => {
    expect(await verifierMaxTokens(393_216)).toBe(60_000)
  })

  it('finds the verdict after an earlier non-JSON brace span', async () => {
    const script = respondingModel(() =>
      assistantReply('Preamble {not json} and then {"verdict":"not_met","reason":"missing evidence"}')
    )
    const { host } = await createVerifierHost(script)
    expect(await verifyWith(host)).toEqual({ verdict: 'not_met', reason: 'missing evidence' })
  })

  it('parses a verdict wrapped in a markdown fence and prose', async () => {
    const script = respondingModel(() =>
      assistantReply('Here is my verdict:\n```json\n{"verdict":"met","reason":"tests passed"}\n```')
    )
    const { host } = await createVerifierHost(script)
    expect(await verifyWith(host)).toEqual({ verdict: 'met', reason: 'tests passed' })
  })

  it('reads a verdict from the thinking block when the text block is empty', async () => {
    const script = respondingModel(() =>
      assistantReply([
        { type: 'thinking', thinking: 'Checks passed: {"verdict":"met","reason":"all good"}' },
        { type: 'text', text: '' }
      ])
    )
    const { host } = await createVerifierHost(script)
    expect(await verifyWith(host)).toEqual({ verdict: 'met', reason: 'all good' })
  })

  it('takes the last verdict when the reply corrects an earlier one', async () => {
    const script = respondingModel(() =>
      assistantReply(
        'Initially {"verdict":"met","reason":"tests passed"}. Correction: {"verdict":"not_met","reason":"integration tests failed"}'
      )
    )
    const { host } = await createVerifierHost(script)
    expect(await verifyWith(host)).toEqual({ verdict: 'not_met', reason: 'integration tests failed' })
  })

  it('does not let a thinking-block verdict override an explicit rejection in the text', async () => {
    const script = scriptedModel([
      assistantReply([
        {
          type: 'thinking',
          thinking: 'I considered {"verdict":"met","reason":"checks passed"}, but an integration test is missing.'
        },
        { type: 'text', text: 'The objective is not met because the integration test is missing.' }
      ]),
      assistantReply('{"verdict":"not_met","reason":"integration test missing"}')
    ])
    const { host } = await createVerifierHost(script)
    expect(await verifyWith(host)).toEqual({ verdict: 'not_met', reason: 'integration test missing' })
    expect(script.calls).toHaveLength(2)
  })

  it('retries once when the reply has no JSON and returns the retry verdict', async () => {
    const script = scriptedModel([
      assistantReply('prologue with no braces at all'),
      assistantReply('{"verdict":"met","reason":"checked"}')
    ])
    const { host } = await createVerifierHost(script)
    expect(await verifyWith(host)).toEqual({ verdict: 'met', reason: 'checked' })
    expect(script.calls).toHaveLength(2)
    const retryRequest = JSON.stringify(script.calls[1].messages)
    expect(retryRequest).toContain('[previous reply was not valid JSON]')
    expect(retryRequest).toContain('prologue with no braces at all')
  })

  it('fails with the reply excerpt when both attempts have no JSON', async () => {
    const script = scriptedModel([assistantReply('first non-json'), assistantReply('second non-json')])
    const { host } = await createVerifierHost(script)
    await expect(verifyWith(host)).rejects.toThrow(/not a JSON verdict/i)
    expect(script.calls).toHaveLength(2)
  })

  it('keeps the usage capture alive across the retry call', async () => {
    let captureAlive = true
    let releaseCalls = 0
    const spy = vi.spyOn(application.get('ApiGatewayService'), 'captureAgentSessionUsage').mockReturnValue({
      headers: { 'x-capture': '1' },
      release: () => {
        releaseCalls++
        captureAlive = false
      }
    })
    const aliveAtCall: boolean[] = []
    const script = respondingModel(() => {
      aliveAtCall.push(captureAlive)
      return aliveAtCall.length === 1
        ? assistantReply('prologue with no braces')
        : assistantReply('{"verdict":"met","reason":"checked"}')
    })
    const { host } = await createVerifierHost(script)
    expect(await verifyWith(host)).toEqual({ verdict: 'met', reason: 'checked' })
    expect(aliveAtCall).toEqual([true, true])
    expect(releaseCalls).toBe(1)
    expect(script.calls[1].headers).toEqual({ 'x-capture': '1' })
    spy.mockRestore()
  })

  it('truncates a long conversation context to the most recent tail', async () => {
    const script = respondingModel(() => assistantReply('{"verdict":"met","reason":"ok"}'))
    const { host } = await createVerifierHost(script)
    const context = [{ role: 'user' as const, content: `${'a'.repeat(100_000)}${'b'.repeat(700_000)}` }]
    const verdict = await host.verifier.verify(
      { thread: root, objective: 'Ship the change', claim: { evidence: 'tests passed' }, context },
      new AbortController().signal
    )
    expect(verdict).toEqual({ verdict: 'met', reason: 'ok' })
    const sent = JSON.stringify(script.calls[0].messages)
    expect(sent).toContain('Ship the change')
    expect(sent.length).toBeLessThan(510_000)
    expect(sent).toContain('b'.repeat(1_000))
    expect(sent).not.toContain('a'.repeat(1_000))
  })
})
