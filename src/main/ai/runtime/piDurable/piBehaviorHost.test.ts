import { setupTestDatabase } from '@test-helpers/db'
import {
  assistantReply,
  callKeyOf,
  createTestBinding,
  respondingModel,
  scriptedModel
} from '@test-helpers/piTestSupport'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'
import type { DurableThreadHost } from '@cherrystudio/agent-runtime-pi-durable'

type VerifierContext = Parameters<DurableThreadHost['verifier']['verify']>[0]['context']

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    ApiGatewayService: { captureAgentSessionUsage: () => ({ headers: {}, release: () => {} }) }
  } as Parameters<typeof mockApplicationFactory>[0])
})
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

  it('resolves copied gateway IDs to the original binding keys across providers sharing a model ID', async () => {
    const { host, configureChild } = await createHost()
    const matches = await host.models.find('router:sonnet', root)
    expect(matches).toEqual([{ key: openRouterKey, provider: 'router', model: 'sonnet', exact: true }])
    expect((await configureChild({ thread: child, modelKey: matches[0].key })).model.id).toBe('router::sonnet')
    expect(await host.models.find('anthropic:sonnet', root)).toEqual([
      { key: anthropicKey, provider: 'anthropic', model: 'sonnet', exact: true }
    ])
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

describe('Pi goal verifier budget', () => {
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

  async function createVerifierHost(
    responder: Parameters<typeof respondingModel>[0],
    modelOverrides?: { contextWindow?: number; maxTokens?: number }
  ) {
    const rootModel = modelService.list({ enabled: true }).find((model) => model.id === 'anthropic::sonnet')!
    const script = respondingModel(responder)
    const baseBinding = await createTestBinding({ stream: script.model })
    const binding = {
      ...baseBinding,
      model: {
        ...baseBinding.model,
        contextWindow: modelOverrides?.contextWindow ?? baseBinding.model.contextWindow,
        maxTokens: modelOverrides?.maxTokens ?? baseBinding.model.maxTokens
      }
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

  async function verifierMaxTokens(maxTokens: number) {
    const { host, script } = await createVerifierHost(
      () => assistantReply('{"verdict":"met","reason":"all checks passed"}'),
      { maxTokens }
    )
    const verdict = await host.verifier.verify(
      { thread: root, objective: 'Ship the change', claim: { evidence: 'tests passed' }, context: [] },
      new AbortController().signal
    )
    expect(verdict).toEqual({ verdict: 'met', reason: 'all checks passed' })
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

  // Catches unbounded serialization of thread context, base64 images, and thinking signatures exceeding the model window (#29185).
  it('bounds verifier payload to the model context window while preserving summary and recent evidence', async () => {
    const { host, script } = await createVerifierHost(
      () => assistantReply('{"verdict":"met","reason":"deliverable verified"}'),
      { contextWindow: 10_000, maxTokens: 4_096 }
    )
    const hugeBase64 = 'A'.repeat(60_000)
    const hugeSignature = 'S'.repeat(40_000)
    const oversizedContext = [
      { role: 'user', content: 'Compaction summary: completed phases 1-3.' },
      ...Array.from({ length: 12 }, (_, index) => ({
        role: 'toolResult',
        toolName: 'bash',
        isError: false,
        content: [{ type: 'text', text: `older output ${index}: ${'x'.repeat(12_000)}` }]
      })),
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'internal chain of thought', thinkingSignature: hugeSignature },
          { type: 'text', text: 'Final check ran all tests.' }
        ],
        usage: { input: 999_999, output: 1_000, totalTokens: 1_000_999 }
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Screenshot attached' },
          { type: 'image', data: hugeBase64, mimeType: 'image/png' }
        ]
      },
      {
        role: 'toolResult',
        toolName: 'bash',
        isError: false,
        content: [{ type: 'text', text: 'FINAL_DELIVERABLE_OK: 42/42 tests passed' }]
      }
    ] as unknown as VerifierContext

    const verdict = await host.verifier.verify(
      {
        thread: root,
        objective: 'Ship the feature and pass all tests',
        claim: { evidence: 'All 42 tests passed in final run.' },
        context: oversizedContext
      },
      new AbortController().signal
    )

    expect(verdict).toEqual({ verdict: 'met', reason: 'deliverable verified' })
    expect(script.calls).toHaveLength(1)
    const userMessage = script.calls[0].messages.find((entry) => entry.role === 'user')
    const sent = String(userMessage?.content ?? '')
    // A 10k-token context window cannot accept >20k chars safely; payload must be bounded well below raw ~240k chars.
    expect(sent.length).toBeLessThanOrEqual(16_000)
    expect(sent).not.toContain(hugeBase64.slice(0, 100))
    expect(sent).not.toContain(hugeSignature.slice(0, 100))
    expect(sent).not.toContain('internal chain of thought')
    expect(sent).toContain('Compaction summary: completed phases 1-3.')
    expect(sent).toContain('FINAL_DELIVERABLE_OK: 42/42 tests passed')
    expect(sent).toContain('[image]')
  })

  // Catches providers whose effective window is smaller than declared contextWindow still failing verification with 400 Prompt is too long (#29185).
  it('shrinks verifier context and retries on context-length overflow, without retrying other errors', async () => {
    const observedLengths: number[] = []
    const { host } = await createVerifierHost(
      (call) => {
        const userMessage = call.messages.find((entry) => entry.role === 'user')
        const len = String(userMessage?.content ?? '').length
        observedLengths.push(len)
        if (len > 3_500) {
          return {
            ...assistantReply('', 'error'),
            errorMessage:
              '400: {"type":"error","error":{"type":"invalid_request_error","message":"Prompt is too long: 1977046 tokens > 1048576 maximum."}}'
          }
        }
        return assistantReply('{"verdict":"met","reason":"verified after shrink"}')
      },
      { contextWindow: 1_048_576, maxTokens: 4_096 }
    )

    const longContext = Array.from({ length: 15 }, (_, index) => ({
      role: 'user' as const,
      content: `turn ${index}: ${'z'.repeat(1_500)}`
    }))

    const verdict = await host.verifier.verify(
      {
        thread: root,
        objective: 'Complete migration',
        claim: { evidence: 'Migration finished and verified.' },
        context: longContext
      },
      new AbortController().signal
    )

    expect(verdict).toEqual({ verdict: 'met', reason: 'verified after shrink' })
    expect(observedLengths.length).toBeGreaterThan(1)
    expect(observedLengths.at(-1)!).toBeLessThanOrEqual(3_500)
    expect(observedLengths.at(-1)!).toBeLessThan(observedLengths[0])

    // Non-overflow provider error must fail immediately without extra retries.
    const failing = await createVerifierHost(() => ({
      ...assistantReply('', 'error'),
      errorMessage: '503 Service Unavailable'
    }))
    await expect(
      failing.host.verifier.verify(
        { thread: root, objective: 'Complete migration', claim: { evidence: 'Done' }, context: longContext },
        new AbortController().signal
      )
    ).rejects.toThrow('503 Service Unavailable')
    expect(failing.script.calls).toHaveLength(1)
  })

  // Preserves complete 4000-char objective on 8192-token window without middle truncation (PR #29605 finding 1).
  it('preserves the complete objective on small context windows without truncating deliverables', async () => {
    const { host, script } = await createVerifierHost(
      () => assistantReply('{"verdict":"not_met","reason":"missing"}'),
      {
        contextWindow: 8_192,
        maxTokens: 2_048
      }
    )
    const marker = 'MANDATORY_DELIVERABLE_AT_2300'
    const objective = `${'a'.repeat(2_300)}${marker}${'b'.repeat(4_000 - 2_300 - marker.length)}`
    expect(objective.length).toBe(4_000)

    await host.verifier.verify(
      {
        thread: root,
        objective,
        claim: { evidence: 'Completed all deliverables.' },
        context: Array.from({ length: 10 }, (_, i) => ({
          role: 'user' as const,
          content: `turn ${i}: ${'x'.repeat(2_000)}`
        }))
      },
      new AbortController().signal
    )

    const sent = String(script.calls[0].messages.find((entry) => entry.role === 'user')?.content ?? '')
    const parsed = JSON.parse(sent) as { objective: string }
    expect(parsed.objective).toBe(objective)
    expect(sent.length).toBeLessThanOrEqual(8_448)
  })

  // Enforces budget against serialized JSON length when objective and claim contain heavily escaped quotes (PR #29605 finding 2).
  it('enforces the character budget against serialized objective and claim with JSON escaping', async () => {
    const { host, script } = await createVerifierHost(() => assistantReply('{"verdict":"met","reason":"ok"}'), {
      contextWindow: 4_096,
      maxTokens: 1_024
    })
    const objective = JSON.stringify(Array.from({ length: 383 }, () => 'a'))
    const evidence = JSON.stringify(Array.from({ length: 335 }, () => 'a'))
    const context = Array.from({ length: 5 }, (_, i) => ({
      role: 'user' as const,
      content: `msg ${i}: ${'y'.repeat(400)}`
    }))

    await host.verifier.verify({ thread: root, objective, claim: { evidence }, context }, new AbortController().signal)

    const sent = String(script.calls[0].messages.find((entry) => entry.role === 'user')?.content ?? '')
    const parsed = JSON.parse(sent) as { objective: string; omittedMessages?: number }
    expect(parsed.objective).toBe(objective)
    expect(sent.length).toBeLessThanOrEqual(3_840)
  })

  // Never resends an unchanged payload when overflow happens below the initial retry floor (PR #29605 finding 3).
  it('never resends an unchanged request when overflow occurs on a compact payload below 1500 chars', async () => {
    const sentPayloads: string[] = []
    const { host } = await createVerifierHost(
      (call) => {
        const body = String(call.messages.find((entry) => entry.role === 'user')?.content ?? '')
        sentPayloads.push(body)
        if (body.length > 350) {
          return { ...assistantReply('', 'error'), errorMessage: '400 Prompt is too long' }
        }
        return assistantReply('{"verdict":"met","reason":"verified compact"}')
      },
      { contextWindow: 10_000, maxTokens: 1_024 }
    )

    const verdict = await host.verifier.verify(
      {
        thread: root,
        objective: 'Ship patch',
        claim: { evidence: 'Tests pass' },
        context: [{ role: 'user', content: 'c'.repeat(800) }]
      },
      new AbortController().signal
    )

    expect(verdict).toEqual({ verdict: 'met', reason: 'verified compact' })
    expect(sentPayloads.length).toBeGreaterThan(1)
    for (let i = 1; i < sentPayloads.length; i++) {
      expect(sentPayloads[i].length).toBeLessThan(sentPayloads[i - 1].length)
    }
  })

  it('rejects an impossible serialized budget without discarding evidence or sending an oversized payload (#29605)', async () => {
    let calls = 0
    const { host } = await createVerifierHost(
      () => {
        calls += 1
        return assistantReply('{"verdict":"met","reason":"should not run"}')
      },
      {
        contextWindow: 4_096,
        maxTokens: 1_024
      }
    )
    const objective = 'g'.repeat(4_000)
    const context = Array.from({ length: 4 }, (_, i) => ({
      role: 'user' as const,
      content: `msg ${i}`
    }))

    await expect(
      host.verifier.verify(
        { thread: root, objective, claim: { evidence: 'All deliverables verified' }, context },
        new AbortController().signal
      )
    ).rejects.toThrow(/exceeds model context budget/)
    expect(calls).toBe(0)
  })

  it('rejects instead of silently slicing short evidence to a meaning-reversing prefix without a truncation marker (#29605)', async () => {
    let calls = 0
    const { host } = await createVerifierHost(
      () => {
        calls += 1
        return assistantReply('{"verdict":"met","reason":"should not run"}')
      },
      {
        contextWindow: 4_096,
        maxTokens: 1_024
      }
    )
    const objective = 'g'.repeat(3_755)
    const context = Array.from({ length: 4 }, (_, i) => ({
      role: 'user' as const,
      content: `msg ${i}`
    }))

    await expect(
      host.verifier.verify(
        { thread: root, objective, claim: { evidence: 'Tests passed: 0 out of 42' }, context },
        new AbortController().signal
      )
    ).rejects.toThrow(/exceeds model context budget/)
    expect(calls).toBe(0)
  })

  function verifyWith(host: Awaited<ReturnType<typeof createVerifierHost>>['host']) {
    return host.verifier.verify(
      { thread: root, objective: 'Ship the change', claim: { evidence: 'tests passed' }, context: [] },
      new AbortController().signal
    )
  }

  it('finds the verdict after an earlier non-JSON brace span', async () => {
    const { host } = await createVerifierHost(() =>
      assistantReply('Preamble {not json} and then {"verdict":"not_met","reason":"missing evidence"}')
    )
    expect(await verifyWith(host)).toEqual({ verdict: 'not_met', reason: 'missing evidence' })
  })

  it('parses a verdict wrapped in a markdown fence and prose', async () => {
    const { host } = await createVerifierHost(() =>
      assistantReply('Here is my verdict:\n```json\n{"verdict":"met","reason":"tests passed"}\n```')
    )
    expect(await verifyWith(host)).toEqual({ verdict: 'met', reason: 'tests passed' })
  })

  it('does not read a verdict from the thinking block alone; it retries for a text verdict', async () => {
    const { host, script } = await createVerifierHost((_call, index) =>
      index === 1
        ? assistantReply([
            { type: 'thinking', thinking: 'Checks passed: {"verdict":"met","reason":"all good"}' },
            { type: 'text', text: '' }
          ])
        : assistantReply('{"verdict":"met","reason":"all good"}')
    )
    expect(await verifyWith(host)).toEqual({ verdict: 'met', reason: 'all good' })
    expect(script.calls).toHaveLength(2)
  })

  it('treats disagreeing verdict objects as no verdict and retries', async () => {
    const { host, script } = await createVerifierHost((_call, index) =>
      index === 1
        ? assistantReply(
            '{"verdict":"not_met","reason":"Integration tests failed."} The unsupported claim was {"verdict":"met","reason":"All tests passed."}'
          )
        : assistantReply('{"verdict":"not_met","reason":"integration tests failed"}')
    )
    expect(await verifyWith(host)).toEqual({ verdict: 'not_met', reason: 'integration tests failed' })
    expect(script.calls).toHaveLength(2)
  })

  it('treats a scan cut short by the start budget as no verdict and retries', async () => {
    const { host, script } = await createVerifierHost((_call, index) =>
      index === 1
        ? assistantReply(
            '{"verdict":"met","reason":"Passed"}' +
              ' {}'.repeat(63) +
              ' Correction: {"verdict":"not_met","reason":"Failed"}'
          )
        : assistantReply('{"verdict":"not_met","reason":"failed"}')
    )
    expect(await verifyWith(host)).toEqual({ verdict: 'not_met', reason: 'failed' })
    expect(script.calls).toHaveLength(2)
  })

  it('does not let a thinking-block verdict override an explicit rejection in the text', async () => {
    const { host, script } = await createVerifierHost((_call, index) =>
      index === 1
        ? assistantReply([
            {
              type: 'thinking',
              thinking: 'I considered {"verdict":"met","reason":"checks passed"}, but an integration test is missing.'
            },
            { type: 'text', text: 'The objective is not met because the integration test is missing.' }
          ])
        : assistantReply('{"verdict":"not_met","reason":"integration test missing"}')
    )
    expect(await verifyWith(host)).toEqual({ verdict: 'not_met', reason: 'integration test missing' })
    expect(script.calls).toHaveLength(2)
  })

  it('retries once when the reply has no JSON and returns the retry verdict', async () => {
    const { host, script } = await createVerifierHost((_call, index) =>
      index === 1
        ? assistantReply('prologue with no braces at all')
        : assistantReply('{"verdict":"met","reason":"checked"}')
    )
    expect(await verifyWith(host)).toEqual({ verdict: 'met', reason: 'checked' })
    expect(script.calls).toHaveLength(2)
    const retryRequest = JSON.stringify(script.calls[1].messages)
    expect(retryRequest).toContain('[previous reply was not valid JSON]')
    expect(retryRequest).toContain('prologue with no braces at all')
  })

  it('fails with the reply excerpt when both attempts have no JSON', async () => {
    const { host, script } = await createVerifierHost((_call, index) =>
      index === 1 ? assistantReply('first non-json') : assistantReply('second non-json')
    )
    await expect(verifyWith(host)).rejects.toThrow(/not a JSON verdict/i)
    expect(script.calls).toHaveLength(2)
  })
})
