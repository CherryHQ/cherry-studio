import { PassThrough } from 'node:stream'

import { describe, expect, it, vi } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'
import {
  acpPermissionChoice,
  connectAcpStdio,
  type AcpDesktopEvents,
  type AcpSessionNotification
} from '@cherrystudio/agent-runtime-acp/v1'
import {
  createGrokAcpAdapter,
  GrokSubagentBridge,
  readGrokAccount,
  readGrokModelCatalog,
  readGrokSubscriptionUsage
} from '@cherrystudio/agent-runtime-grok-acp'
import { grokCli } from '@cherrystudio/agent-runtime-grok-acp/cli'
import { getAcpNativePlanModes } from '@main/ai/runtime/acp/acpPermissionPolicy'

type InitResponse = Parameters<typeof readGrokAccount>[1]
type AcpLaunchArg = Parameters<typeof readGrokAccount>[2]

function makeLaunch(env: Record<string, string> = {}): AcpLaunchArg {
  return {
    args: ['agent', 'stdio'],
    env
  }
}

function makeInit(authMethods: InitResponse['authMethods'], meta?: InitResponse['_meta']): InitResponse {
  return {
    protocolVersion: 1,
    authMethods,
    ...(meta !== undefined && { _meta: meta })
  }
}

function makeRpcError(code: number, message = 'RPC error') {
  return Object.assign(new Error(message), { code })
}

describe('grokCli preset metadata and permission modes', () => {
  it('declares Grok 2.x auth env vars, external auth methods, browser autoOpenUrl, and native modes', () => {
    expect(grokCli.externalCredentialMethods).toEqual(['cached_token', 'xai.api_key', 'grok.com'])
    expect(grokCli.credentialEnvironment).toEqual(
      expect.arrayContaining(['XAI_API_KEY', 'GROK_API_KEY', 'CURSOR_API_KEY', 'CURSOR_AUTH_TOKEN'])
    )
    expect(grokCli.cliLogin.find((option) => option.id === 'grok-browser')).toMatchObject({
      args: ['login', '--oauth'],
      autoOpenUrl: true
    })

    const defaultChoice = acpPermissionChoice({ value: 'default', name: 'Agent' }, 'mode', grokCli.permissionMode)
    const planChoice = acpPermissionChoice({ value: 'plan', name: 'Plan' }, 'mode', grokCli.permissionMode)
    const askChoice = acpPermissionChoice({ value: 'ask', name: 'Ask' }, 'mode', grokCli.permissionMode)

    expect(defaultChoice.permissionMode).toBe('default')
    expect(planChoice.permissionMode).toBe('plan')
    expect(askChoice).toMatchObject({ workflowOnly: true, restrictHost: true })
    expect(
      getAcpNativePlanModes({
        id: 'mode',
        application: 'session',
        currentValue: 'default',
        options: [defaultChoice, planChoice, askChoice]
      })
    ).toEqual({ configId: 'mode', plan: 'plan', work: 'default' })
  })
})

describe('readGrokAccount', () => {
  it('reports signed-out when Grok 2.x only advertises grok.com', async () => {
    const request = vi.fn()
    await expect(
      readGrokAccount(
        { request },
        makeInit([{ id: 'grok.com', name: 'Cursor', description: 'Sign in with Cursor' }]),
        makeLaunch()
      )
    ).resolves.toEqual({ status: 'signed-out' })
    expect(request).not.toHaveBeenCalled()
  })

  it('reads cached_token and preserves _meta.email when present', async () => {
    const request = vi.fn().mockResolvedValue({ _meta: { email: 'user@example.com' } })
    await expect(
      readGrokAccount(
        { request },
        makeInit([
          { id: 'cached_token', name: 'cached_token', description: 'Cached token' },
          { id: 'grok.com', name: 'Cursor', description: 'Sign in with Cursor' }
        ]),
        makeLaunch()
      )
    ).resolves.toEqual({ status: 'signed-in', account: { email: 'user@example.com' } })
    expect(request).toHaveBeenCalledWith('authenticate', { methodId: 'cached_token' })
  })

  it('supports CURSOR_AUTH_TOKEN with cached_token', async () => {
    const request = vi.fn().mockResolvedValue({ _meta: { email: null } })
    await expect(
      readGrokAccount(
        { request },
        makeInit([{ id: 'cached_token', name: 'cached_token', description: 'Cached token' }]),
        makeLaunch({ CURSOR_AUTH_TOKEN: 'test-session-token' })
      )
    ).resolves.toEqual({ status: 'signed-in' })
  })

  it('returns signed-out when cached_token returns -32000', async () => {
    const request = vi.fn().mockRejectedValue(makeRpcError(-32000, 'Authentication required'))
    await expect(
      readGrokAccount(
        { request },
        makeInit([{ id: 'cached_token', name: 'cached_token', description: 'Cached token' }]),
        makeLaunch()
      )
    ).resolves.toEqual({ status: 'signed-out' })
  })

  it('prefers ACP initialize auth state over env vars, and falls back to env when neither cached_token nor xai.api_key is active', async () => {
    const signedInRequest = vi.fn().mockResolvedValue({ _meta: { email: 'user@example.com' } })
    // Even if XAI_API_KEY is present in env, Grok 1.x / ACP defaultAuthMethodId: cached_token prioritizes the cached login.
    await expect(
      readGrokAccount(
        { request: signedInRequest },
        makeInit(
          [
            { id: 'xai.api_key', name: 'xai.api_key', description: 'API key' },
            { id: 'cached_token', name: 'cached_token', description: 'Cached token' },
            { id: 'grok.com', name: 'Cursor', description: 'Sign in with Cursor' }
          ],
          { defaultAuthMethodId: 'cached_token' }
        ),
        makeLaunch({ XAI_API_KEY: 'xai-dummy' })
      )
    ).resolves.toEqual({ status: 'signed-in', account: { email: 'user@example.com' } })
    expect(signedInRequest).toHaveBeenCalledWith('authenticate', { methodId: 'cached_token' })

    // When ACP selects xai.api_key as defaultAuthMethodId (even if cached_token is also listed), report unknown without probing cached_token.
    const apiKeyRequest = vi.fn()
    await expect(
      readGrokAccount(
        { request: apiKeyRequest },
        makeInit(
          [
            { id: 'xai.api_key', name: 'xai.api_key', description: 'API key' },
            { id: 'cached_token', name: 'cached_token', description: 'Cached token' }
          ],
          { defaultAuthMethodId: 'xai.api_key' }
        ),
        makeLaunch()
      )
    ).resolves.toEqual({ status: 'unknown' })
    await expect(
      readGrokAccount(
        { request: apiKeyRequest },
        makeInit([{ id: 'xai.api_key', name: 'xai.api_key', description: 'API key' }]),
        makeLaunch()
      )
    ).resolves.toEqual({ status: 'unknown' })
    // Legacy/fallback env check only applies when ACP exposes neither cached_token nor xai.api_key.
    await expect(
      readGrokAccount(
        { request: apiKeyRequest },
        makeInit([{ id: 'grok.com', name: 'Cursor', description: 'Sign in with Cursor' }]),
        makeLaunch({ CURSOR_API_KEY: 'key_dummy' })
      )
    ).resolves.toEqual({ status: 'unknown' })
    expect(apiKeyRequest).not.toHaveBeenCalled()
  })
})

describe('readGrokModelCatalog', () => {
  it('returns undefined when Grok 2.x only advertises grok.com so session/new surfaces auth failure', async () => {
    const request = vi.fn()
    await expect(
      readGrokModelCatalog(
        { request },
        makeInit([{ id: 'grok.com', name: 'Cursor', description: 'Sign in with Cursor' }])
      )
    ).resolves.toBeUndefined()
    expect(request).not.toHaveBeenCalled()
  })

  it('authenticates with xai.api_key before reading _x.ai/models/list on Grok 2.x', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        result: {
          currentModelId: 'grok-4.6',
          availableModels: [
            {
              modelId: 'grok-4.6',
              name: 'Grok 4.6',
              _meta: {
                supportsReasoningEffort: true,
                reasoningEfforts: [
                  { id: 'high', value: 'high', label: 'High Effort', default: true },
                  { id: 'low', value: 'low', label: 'Low Effort', default: false }
                ]
              }
            }
          ]
        }
      })

    const catalog = await readGrokModelCatalog(
      { request },
      makeInit(
        [
          { id: 'xai.api_key', name: 'xai.api_key', description: 'API key' },
          { id: 'grok.com', name: 'Cursor', description: 'Sign in with Cursor' }
        ],
        { defaultAuthMethodId: 'xai.api_key' }
      )
    )

    expect(request).toHaveBeenNthCalledWith(1, 'authenticate', { methodId: 'xai.api_key' })
    expect(request).toHaveBeenNthCalledWith(2, '_x.ai/models/list', {})
    expect(catalog).toMatchObject({
      activeModel: { id: 'grok-4.6' },
      models: [
        {
          id: 'grok-4.6',
          name: 'Grok 4.6',
          effort: {
            defaultValue: 'high',
            options: [
              { value: 'high', name: 'High Effort' },
              { value: 'low', name: 'Low Effort' }
            ]
          }
        }
      ]
    })
  })

  it('authenticates with cached_token when present and supports legacy fallback without initialize response', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        currentModelId: 'grok-4.7',
        availableModels: [{ modelId: 'grok-4.7', name: 'Grok 4.7' }]
      })
      .mockResolvedValueOnce({
        currentModelId: 'grok-4.7',
        availableModels: [{ modelId: 'grok-4.7', name: 'Grok 4.7' }]
      })

    await expect(
      readGrokModelCatalog({ request }, makeInit([{ id: 'cached_token', name: 'cached_token', description: 'Cached' }]))
    ).resolves.toMatchObject({ activeModel: { id: 'grok-4.7' } })
    expect(request).toHaveBeenNthCalledWith(1, 'authenticate', { methodId: 'cached_token' })

    await expect(readGrokModelCatalog({ request })).resolves.toMatchObject({ activeModel: { id: 'grok-4.7' } })
    expect(request).toHaveBeenNthCalledWith(3, '_x.ai/models/list', {})
  })
})

describe('readGrokSubscriptionUsage', () => {
  it('reads Grok 2.x _x.ai/account/usage planUsage with weekly window and pay-as-you-go limit', async () => {
    const resetsAtMs = Date.UTC(2026, 11, 14)
    const request = vi.fn(async (method: string) => {
      if (method === 'authenticate') return {}
      if (method === '_x.ai/account/usage') {
        return {
          kind: 'planUsage',
          period: 'weekly',
          usedPercent: 35,
          resetsAtMs,
          payAsYouGo: { kind: 'limited', usedCents: 250, limitCents: 1000 }
        }
      }
      throw new Error(`Unexpected method: ${method}`)
    })

    await expect(
      readGrokSubscriptionUsage(
        { request },
        makeInit([{ id: 'cached_token', name: 'cached_token', description: 'Cached' }]),
        { env: {} }
      )
    ).resolves.toMatchObject({
      status: 'available',
      windows: [
        {
          id: 'included',
          label: 'Grok',
          groupLabel: 'Grok',
          usedRatio: 0.35,
          durationMinutes: 10080,
          resetsAt: resetsAtMs
        },
        { id: 'on-demand', label: 'Grok Pay-as-you-go', usedRatio: 0.25, resetsAt: resetsAtMs }
      ]
    })
  })

  it('returns unsupported for Grok 2.x non-plan account usage kinds, ACP xai.api_key default, and legacy env fallback', async () => {
    for (const kind of ['modelEndpoint', 'apiKey', 'managedByTeam', 'selfMetered', 'noBillingData']) {
      const request = vi.fn().mockResolvedValue({ kind })
      await expect(readGrokSubscriptionUsage({ request }, makeInit([]), { env: {} })).resolves.toEqual({
        status: 'unsupported'
      })
    }

    // Even when CURSOR_API_KEY / XAI_API_KEY is in env, ACP-prioritized cached_token still reads _x.ai/account/usage.
    const prioritizedPlan = vi.fn(async (method: string) => {
      if (method === 'authenticate') return {}
      if (method === '_x.ai/account/usage') return { kind: 'planUsage', period: 'weekly', usedPercent: 20 }
      throw new Error(`Unexpected method: ${method}`)
    })
    await expect(
      readGrokSubscriptionUsage(
        { request: prioritizedPlan },
        makeInit([{ id: 'cached_token', name: 'cached_token', description: 'Cached' }], {
          defaultAuthMethodId: 'cached_token'
        }),
        { env: { CURSOR_API_KEY: 'key_dummy' } }
      )
    ).resolves.toMatchObject({ status: 'available', windows: [{ usedRatio: 0.2 }] })

    // When ACP defaultAuthMethodId is xai.api_key, return unsupported without requesting usage or billing.
    const apiKeyOnly = vi.fn()
    await expect(
      readGrokSubscriptionUsage(
        { request: apiKeyOnly },
        makeInit([{ id: 'xai.api_key', name: 'xai.api_key', description: 'API key' }], {
          defaultAuthMethodId: 'xai.api_key'
        }),
        { env: {} }
      )
    ).resolves.toEqual({ status: 'unsupported' })
    expect(apiKeyOnly).not.toHaveBeenCalled()

    // On Grok 1.x fallback (-32601 on _x.ai/account/usage) without cached_token default, endpoint env skips _x.ai/billing.
    const legacyWithEnv = vi.fn().mockRejectedValue(makeRpcError(-32601, 'Method not found'))
    await expect(
      readGrokSubscriptionUsage({ request: legacyWithEnv }, makeInit([]), { env: { CURSOR_API_KEY: 'key_dummy' } })
    ).resolves.toEqual({ status: 'unsupported' })
    expect(legacyWithEnv).toHaveBeenCalledTimes(1)
  })

  it('maps Grok 2.x -32000 from _x.ai/account/usage to signed-out', async () => {
    const request = vi.fn().mockRejectedValue(makeRpcError(-32000, 'Authentication required'))
    await expect(readGrokSubscriptionUsage({ request }, makeInit([]), { env: {} })).resolves.toEqual({
      status: 'signed-out'
    })
  })

  it('falls back to legacy _x.ai/billing when _x.ai/account/usage returns -32601', async () => {
    const end = '2026-12-15T00:00:00.000Z'
    const request = vi.fn(async (method: string) => {
      if (method === '_x.ai/account/usage') throw makeRpcError(-32601, 'Method not found')
      if (method === '_x.ai/billing') {
        return {
          config: {
            creditUsagePercent: 42,
            onDemandUsed: { val: 5 },
            onDemandCap: { val: 20 },
            currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end }
          }
        }
      }
      throw new Error(`Unexpected method: ${method}`)
    })

    await expect(readGrokSubscriptionUsage({ request }, makeInit([]), { env: {} })).resolves.toMatchObject({
      status: 'available',
      windows: [
        {
          id: 'included',
          label: 'Grok',
          groupLabel: 'Grok',
          usedRatio: 0.42,
          durationMinutes: 10080,
          resetsAt: Date.parse(end)
        },
        { id: 'on-demand', label: 'Grok Pay-as-you-go', usedRatio: 0.25, resetsAt: Date.parse(end) }
      ]
    })
  })
})

describe('GrokSubagentBridge', () => {
  it('links parallel subagents deterministically via _meta.taskCallId, emits progress usage, and maps finish states', () => {
    const bridge = new GrokSubagentBridge()
    const emitted: AcpSessionNotification[] = []
    bridge.attachEmitter((notification) => emitted.push(notification))

    // Two parallel Task calls with identical descriptions
    bridge.observeUpdate(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_task_1',
        title: 'spawn_subagent',
        rawInput: { description: 'Inspect module', subagent_type: 'explore', prompt: 'Task 1 prompt' },
        _meta: { 'x.ai/tool': { name: 'spawn_subagent', kind: 'task' } }
      },
      'parent-1'
    )
    bridge.observeUpdate(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_task_2',
        title: 'spawn_subagent',
        rawInput: { description: 'Inspect module', subagent_type: 'explore', prompt: 'Task 2 prompt' },
        _meta: { 'x.ai/tool': { name: 'spawn_subagent', kind: 'task' } }
      },
      'parent-1'
    )

    bridge.handleNotification(
      'parent-1',
      {
        sessionUpdate: 'subagent_spawned',
        subagent_id: 'child-1',
        parent_session_id: 'parent-1',
        child_session_id: 'child-1',
        subagent_type: 'explore',
        description: 'Inspect module',
        model: 'grok-4.6'
      },
      { 'x.ai/subagentModelName': 'Grok 4.6' }
    )
    bridge.handleNotification('parent-1', {
      sessionUpdate: 'subagent_spawned',
      subagent_id: 'child-2',
      parent_session_id: 'parent-1',
      child_session_id: 'child-2',
      subagent_type: 'explore',
      description: 'Inspect module',
      model: 'grok-4.6'
    })

    // Not unambiguously linkable before _meta.taskCallId arrives because both parent calls share identical descriptions.
    expect(emitted.filter((n) => n.update.sessionUpdate === 'tool_call_update')).toHaveLength(0)

    // Child 2 starts first with _meta.taskCallId pointing to call_task_2
    bridge.observeUpdate(
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'Task 2 prompt' },
        _meta: { taskCallId: 'call_task_2' }
      },
      'child-2'
    )
    bridge.observeUpdate(
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'Task 1 prompt' },
        _meta: { taskCallId: 'call_task_1' }
      },
      'child-1'
    )

    expect(emitted).toContainEqual({
      sessionId: 'parent-1',
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'child-1',
        title: 'Inspect module',
        description: 'explore · Grok 4.6',
        state: { state: 'running' },
        capabilities: { cancel: {} }
      }
    })
    expect(emitted).toContainEqual({
      sessionId: 'parent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_task_2',
        content: [{ type: 'session', sessionId: 'child-2' }]
      }
    })
    expect(emitted).toContainEqual({
      sessionId: 'parent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_task_1',
        content: [{ type: 'session', sessionId: 'child-1' }]
      }
    })
    expect(emitted).toContainEqual(
      expect.objectContaining({
        sessionId: 'parent-1',
        update: expect.objectContaining({
          sessionUpdate: 'session_message',
          senderSessionId: 'parent-1',
          recipientSessionId: 'child-2',
          content: [{ type: 'text', text: 'Task 2 prompt' }]
        })
      })
    )

    // Progress updates token count on child without confusing context capacity with consumed tokens
    bridge.handleNotification('parent-1', {
      sessionUpdate: 'subagent_progress',
      subagent_id: 'child-1',
      child_session_id: 'child-1',
      context_window_tokens: 1234,
      tokens_used: 567
    })
    expect(emitted).toContainEqual({
      sessionId: 'child-1',
      update: { sessionUpdate: 'usage_update', used: 567, size: 1234 }
    })

    // Progress carrying only context_window_tokens does not report capacity as consumed tokens
    const countBeforeCapacityOnly = emitted.length
    bridge.handleNotification('parent-1', {
      sessionUpdate: 'subagent_progress',
      subagent_id: 'child-1',
      child_session_id: 'child-1',
      context_window_tokens: 64000
    })
    expect(emitted.slice(countBeforeCapacityOnly)).toEqual([])

    // Streamed assistant text prevents duplicate fallback output on finish and preserves known capacity
    bridge.observeUpdate(
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Streamed report' } },
      'child-1'
    )
    bridge.handleNotification('parent-1', {
      sessionUpdate: 'subagent_finished',
      subagent_id: 'child-1',
      child_session_id: 'child-1',
      status: 'completed',
      tokens_used: 2000,
      output: 'Streamed report'
    })
    expect(emitted).toContainEqual({
      sessionId: 'child-1',
      update: { sessionUpdate: 'usage_update', used: 2000, size: 64000 }
    })
    expect(
      emitted.filter((n) => n.sessionId === 'child-1' && n.update.sessionUpdate === 'agent_message_chunk')
    ).toEqual([])
    expect(emitted).toContainEqual({
      sessionId: 'parent-1',
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'child-1',
        title: 'Inspect module',
        description: 'explore · Grok 4.6',
        state: { state: 'idle', stopReason: 'end_turn' }
      }
    })

    // Child-2 had no streamed assistant text -> emits fallback output, maps error/cancelled, and leaves unknown capacity as 0
    bridge.handleNotification('parent-1', {
      sessionUpdate: 'subagent_finished',
      subagent_id: 'child-2',
      child_session_id: 'child-2',
      status: 'failed',
      tokens_used: 321,
      output: 'Failure summary'
    })
    expect(emitted).toContainEqual({
      sessionId: 'child-2',
      update: { sessionUpdate: 'usage_update', used: 321, size: 0 }
    })
    expect(emitted).toContainEqual({
      sessionId: 'child-2',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Failure summary' } }
    })
    expect(emitted).toContainEqual({
      sessionId: 'parent-1',
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'child-2',
        title: 'Inspect module',
        description: 'explore · grok-4.6',
        state: { state: 'idle', stopReason: 'refusal' }
      }
    })

    // Replayed notifications are ignored
    const countBeforeReplay = emitted.length
    bridge.handleNotification(
      'parent-1',
      {
        sessionUpdate: 'subagent_spawned',
        subagent_id: 'child-replay',
        child_session_id: 'child-replay',
        description: 'Replayed'
      },
      { isReplay: true }
    )
    expect(emitted).toHaveLength(countBeforeReplay)
  })

  it('cancels running subagents through _x.ai/subagent/cancel', async () => {
    const bridge = new GrokSubagentBridge()
    bridge.handleNotification('parent-1', {
      sessionUpdate: 'subagent_spawned',
      subagent_id: 'sub-rpc-id',
      child_session_id: 'child-session-id',
      parent_session_id: 'parent-1',
      description: 'Inspect'
    })
    const request = vi.fn().mockResolvedValue({ result: { subagentId: 'sub-rpc-id', cancelled: true } })
    await expect(bridge.cancelSubagent({ request }, 'child-session-id')).resolves.toBe(true)
    expect(request).toHaveBeenCalledWith('_x.ai/subagent/cancel', { subagentId: 'sub-rpc-id' })
  })

  it('routes Grok 2.0.9 subagent lifecycle and child session/update streams end-to-end over connectAcpStdio', async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const emit = (...frames: object[]) =>
      stdout.write(frames.map((frame) => JSON.stringify({ jsonrpc: '2.0', ...frame })).join('\n') + '\n')

    const requests: Array<{ id: string | number; method: string; params: unknown }> = []
    const promptSeen = Promise.withResolvers<string | number>()
    stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split('\n')) {
        if (!line) continue
        const frame = JSON.parse(line) as { id?: string | number; method?: string; params?: unknown }
        if (frame.id == null || !frame.method) continue
        requests.push({ id: frame.id, method: frame.method, params: frame.params })
        if (frame.method === 'initialize') emit({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } })
        if (frame.method === 'session/new') emit({ id: frame.id, result: { sessionId: 'grok-parent' } })
        if (frame.method === 'session/prompt') promptSeen.resolve(frame.id)
        if (frame.method === '_x.ai/subagent/cancel') {
          emit({ id: frame.id, result: { result: { subagentId: 'grok-child-1', cancelled: true } } })
        }
      }
    })

    const subagentUpdates: Array<{ sessionId: string; update: unknown }> = []
    const subagents: Array<{ parentSessionId: string; update: unknown }> = []
    const tools: Array<{ id: string; patch: Record<string, unknown> }> = []
    const sessionMessages: Array<{ sessionId: string; update: unknown }> = []

    const events: AcpDesktopEvents = {
      opened() {},
      nativeTurn: () => true,
      content() {},
      tool(id, patch) {
        tools.push({ id, patch })
      },
      plan() {},
      title() {},
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction() {},
      subagent(update, parentSessionId) {
        subagents.push({ parentSessionId, update })
      },
      subagentUpdate(sessionId, update) {
        subagentUpdates.push({ sessionId, update })
      },
      sessionMessage(update, sessionId) {
        sessionMessages.push({ sessionId, update })
      }
    }

    const client = connectAcpStdio(stdin, stdout, {
      clientInfo: { name: 'cherry-studio', version: '2.0.0' },
      backendId: runtimeId<'backend'>('grok-build'),
      closeAndJoin: async () => {
        stdin.destroy()
        stdout.destroy()
      },
      report: (error) => {
        throw error instanceof Error ? error : new Error(String(error))
      },
      callbacks: {},
      events,
      harness: createGrokAcpAdapter({
        ask: async () => ({ outcome: 'cancelled' }),
        reviewPlan: async () => ({ approved: false })
      })
    })

    try {
      const agent = await client.initialize()
      const handle = await agent.create({ cwd: '/repo', mcpServers: [] }, async () => {})
      const turnPromise = handle.acp.runPrompt({
        inputId: runtimeId<'input'>('turn-1'),
        content: [{ type: 'text', text: 'Inspect via subagent' }]
      })
      const promptId = await promptSeen.promise

      emit(
        {
          method: 'session/update',
          params: {
            sessionId: 'grok-parent',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call_task_e2e',
              title: 'spawn_subagent',
              rawInput: { prompt: 'Check README', description: 'Inspect README', subagent_type: 'explore' },
              _meta: { 'x.ai/tool': { version: 1, name: 'spawn_subagent', kind: 'task' } }
            }
          }
        },
        {
          method: '_x.ai/session_notification',
          params: {
            sessionId: 'grok-parent',
            update: {
              sessionUpdate: 'subagent_spawned',
              subagent_id: 'grok-child-1',
              parent_session_id: 'grok-parent',
              child_session_id: 'grok-child-1',
              subagent_type: 'explore',
              description: 'Inspect README',
              model: 'grok-4.6'
            },
            _meta: { 'x.ai/subagentModelName': 'Grok 4.6' }
          }
        },
        {
          method: 'session/update',
          params: {
            sessionId: 'grok-child-1',
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'Check README' },
              _meta: { taskCallId: 'call_task_e2e', messageId: 'msg-1' }
            }
          }
        },
        {
          method: 'session/update',
          params: {
            sessionId: 'grok-child-1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'child_read_1',
              kind: 'read',
              title: 'read_file'
            }
          }
        },
        {
          method: 'session/update',
          params: {
            sessionId: 'grok-child-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Found README details.' }
            }
          }
        }
      )

      await vi.waitFor(() => {
        expect(
          subagents.some((entry) => (entry.update as { state?: { state?: string } }).state?.state === 'running')
        ).toBe(true)
        expect(subagentUpdates.some((entry) => entry.sessionId === 'grok-child-1')).toBe(true)
      })

      expect(tools).toContainEqual({
        id: 'call_task_e2e',
        patch: {
          content: [{ type: 'session', sessionId: 'grok-child-1' }]
        }
      })
      expect(sessionMessages).toContainEqual(
        expect.objectContaining({
          sessionId: 'grok-parent',
          update: expect.objectContaining({
            sessionUpdate: 'session_message',
            recipientSessionId: 'grok-child-1'
          })
        })
      )
      expect(subagentUpdates).toContainEqual({
        sessionId: 'grok-child-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Found README details.' }
        }
      })

      await expect(handle.acp.cancelSubagent('grok-child-1')).resolves.toBe(true)
      expect(requests.some((req) => req.method === '_x.ai/subagent/cancel')).toBe(true)

      emit(
        {
          method: '_x.ai/session_notification',
          params: {
            sessionId: 'grok-parent',
            update: {
              sessionUpdate: 'subagent_finished',
              subagent_id: 'grok-child-1',
              child_session_id: 'grok-child-1',
              status: 'completed',
              tokens_used: 42
            }
          }
        },
        { id: promptId, result: { stopReason: 'end_turn' } }
      )
      await turnPromise

      expect(subagents).toContainEqual({
        parentSessionId: 'grok-parent',
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: 'grok-child-1',
          title: 'Inspect README',
          description: 'explore · Grok 4.6',
          state: { state: 'idle', stopReason: 'end_turn' }
        }
      })
    } finally {
      client.close()
    }
  })

  it('tracks Grok background shells and monitors across task notifications, receipts, and kills', async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const emit = (...frames: object[]) =>
      stdout.write(frames.map((frame) => JSON.stringify({ jsonrpc: '2.0', ...frame })).join('\n') + '\n')
    const prompts: Array<string | number> = []
    stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split('\n')) {
        if (!line) continue
        const frame = JSON.parse(line) as { id?: string | number; method?: string }
        if (frame.method === 'initialize' && frame.id != null) {
          emit({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } })
        } else if (frame.method === 'session/new' && frame.id != null) {
          emit({ id: frame.id, result: { sessionId: 'grok-bg' } })
        } else if (frame.method === 'session/prompt' && frame.id != null) {
          prompts.push(frame.id)
        }
      }
    })

    const taskSnapshots: Array<
      ReadonlyArray<{ id: string; type: string; description: string; toolCallId?: string; outputFile?: string }>
    > = []
    const client = connectAcpStdio(stdin, stdout, {
      clientInfo: { name: 'cherry-studio', version: '2.0.0' },
      backendId: runtimeId<'backend'>('grok-build'),
      closeAndJoin: async () => {
        stdin.destroy()
        stdout.destroy()
      },
      report: (error) => {
        throw error instanceof Error ? error : new Error(String(error))
      },
      callbacks: {},
      events: {
        opened() {},
        nativeTurn: () => true,
        backgroundTasks: (tasks) => {
          taskSnapshots.push(tasks)
        },
        content() {},
        tool() {},
        plan() {},
        title() {},
        notice() {},
        usage() {},
        commands() {},
        options() {},
        compaction() {}
      },
      harness: createGrokAcpAdapter({
        ask: async () => ({ outcome: 'cancelled' }),
        reviewPlan: async () => ({ approved: false })
      })
    })

    try {
      const agent = await client.initialize()
      const handle = await agent.create({ cwd: '/repo', mcpServers: [] }, async () => {})
      const turnPromise = handle.acp.runPrompt({
        inputId: runtimeId<'input'>('t-bg'),
        content: [{ type: 'text', text: 'Run background jobs' }]
      })
      await vi.waitFor(() => expect(prompts).toHaveLength(1))

      emit(
        {
          method: 'x.ai/task_backgrounded',
          params: { sessionId: 'grok-bg', task_id: 'replay-ignored', command: 'old', _meta: { isReplay: true } }
        },
        {
          method: 'session/update',
          params: {
            sessionId: 'grok-bg',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'call_bg_1',
              name: 'bash',
              title: 'Run server',
              status: 'completed',
              rawInput: { command: 'npm run dev' },
              rawOutput: { type: 'BackgroundTaskStarted', task_id: 'shell-1' }
            }
          }
        },
        {
          method: 'x.ai/task_backgrounded',
          params: { sessionId: 'grok-bg', task_id: 'mon-1', description: 'Tail logs' }
        },
        { id: prompts[0], result: { stopReason: 'end_turn' } }
      )
      await turnPromise

      expect(taskSnapshots.at(-1)).toEqual([
        { id: 'shell-1', type: 'local_bash', description: 'npm run dev', toolCallId: 'call_bg_1' },
        { id: 'mon-1', type: 'local_bash', description: 'Tail logs' }
      ])

      emit({
        method: '_x.ai/task_completed',
        params: { sessionId: 'grok-bg', task_id: 'shell-1' }
      })
      await vi.waitFor(() =>
        expect(taskSnapshots.at(-1)).toEqual([{ id: 'mon-1', type: 'local_bash', description: 'Tail logs' }])
      )

      emit(
        {
          method: 'session/update',
          params: {
            sessionId: 'grok-bg',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call_kill_1',
              title: 'kill_command_or_subagent',
              status: 'in_progress',
              rawInput: { task_id: 'mon-1' },
              _meta: { 'x.ai/tool': { name: 'kill_command_or_subagent' } }
            }
          }
        },
        {
          method: 'session/update',
          params: {
            sessionId: 'grok-bg',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'call_kill_1',
              status: 'completed'
            }
          }
        }
      )
      await vi.waitFor(() => expect(taskSnapshots.at(-1)).toEqual([]))
    } finally {
      await client.shutdown()
    }
  })

  it('tracks Grok 2.x nested _x.ai/task_backgrounded / _x.ai/task_completed payloads and correlates queue/changed + turn_completed native turns', async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const emit = (...frames: object[]) =>
      stdout.write(frames.map((frame) => JSON.stringify({ jsonrpc: '2.0', ...frame })).join('\n') + '\n')
    const prompts: Array<string | number> = []
    stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split('\n')) {
        if (!line) continue
        const frame = JSON.parse(line) as { id?: string | number; method?: string }
        if (frame.method === 'initialize' && frame.id != null) {
          emit({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } })
        } else if (frame.method === 'session/new' && frame.id != null) {
          emit({ id: frame.id, result: { sessionId: 'grok-v2' } })
        } else if (frame.method === 'session/prompt' && frame.id != null) {
          prompts.push(frame.id)
        }
      }
    })

    const taskSnapshots: Array<
      ReadonlyArray<{ id: string; type: string; description: string; toolCallId?: string; outputFile?: string }>
    > = []
    const nativeTurns: Array<{ state: string; id: string; usage?: unknown }> = []
    const client = connectAcpStdio(stdin, stdout, {
      clientInfo: { name: 'cherry-studio', version: '2.0.0' },
      backendId: runtimeId<'backend'>('grok-build'),
      closeAndJoin: async () => {
        stdin.destroy()
        stdout.destroy()
      },
      report: (error) => {
        throw error instanceof Error ? error : new Error(String(error))
      },
      callbacks: {},
      events: {
        opened() {},
        nativeTurn: (event) => {
          nativeTurns.push({
            state: event.state,
            id: event.id,
            ...('usage' in event && event.usage ? { usage: event.usage } : {})
          })
          return true
        },
        backgroundTasks: (tasks) => {
          taskSnapshots.push(tasks)
        },
        content() {},
        tool() {},
        plan() {},
        title() {},
        notice() {},
        usage() {},
        commands() {},
        options() {},
        compaction() {}
      },
      harness: createGrokAcpAdapter({
        ask: async () => ({ outcome: 'cancelled' }),
        reviewPlan: async () => ({ approved: false })
      })
    })

    try {
      const agent = await client.initialize()
      const handle = await agent.create({ cwd: '/repo', mcpServers: [] }, async () => {})
      const p1 = handle.acp.runPrompt({
        inputId: runtimeId<'input'>('t-v2'),
        content: [{ type: 'text', text: 'Run sleep' }]
      })
      await vi.waitFor(() => expect(prompts).toHaveLength(1))

      emit(
        {
          method: '_x.ai/task_backgrounded',
          params: {
            sessionId: 'grok-v2',
            update: {
              sessionUpdate: 'task_backgrounded',
              tool_call_id: 'call-1',
              task_id: 'call-1',
              command: 'sleep 6 && echo OK',
              output_file: '/tmp/grok/terminals/19973.txt',
              description: 'Background sleep'
            }
          }
        },
        { id: prompts[0], result: { stopReason: 'end_turn' } }
      )
      await p1
      expect(taskSnapshots.at(-1)).toEqual([
        {
          id: 'call-1',
          type: 'local_bash',
          description: 'Background sleep',
          toolCallId: 'call-1',
          outputFile: '/tmp/grok/terminals/19973.txt'
        }
      ])

      emit(
        {
          method: '_x.ai/task_completed',
          params: {
            sessionId: 'grok-v2',
            update: {
              sessionUpdate: 'task_completed',
              task_snapshot: {
                task_id: 'call-1',
                command: 'sleep 6 && echo OK',
                description: 'Background sleep',
                completed: true
              },
              will_wake: true
            }
          }
        },
        {
          method: '_x.ai/queue/changed',
          params: {
            sessionId: 'grok-v2',
            entries: [],
            runningPromptId: 'remote-turn-uuid-1',
            runningKind: 'prompt'
          }
        }
      )
      await vi.waitFor(() => {
        expect(taskSnapshots.at(-1)).toEqual([])
        expect(nativeTurns).toEqual([{ state: 'started', id: 'remote-turn-uuid-1' }])
      })

      emit(
        {
          method: '_x.ai/session_notification',
          params: {
            sessionId: 'grok-v2',
            update: {
              sessionUpdate: 'turn_completed',
              prompt_id: 'task-completed-call-1#uuid-1',
              stop_reason: 'end_turn',
              usage: { inputTokens: 100, outputTokens: 20 }
            }
          }
        },
        {
          method: '_x.ai/queue/changed',
          params: {
            sessionId: 'grok-v2',
            entries: []
          }
        }
      )
      await vi.waitFor(() => expect(nativeTurns).toHaveLength(2))
      expect(nativeTurns).toEqual([
        { state: 'started', id: 'remote-turn-uuid-1' },
        {
          state: 'finished',
          id: 'remote-turn-uuid-1',
          usage: {
            inputTokens: 100,
            outputTokens: 20,
            totalTokens: 120,
            cachedReadTokens: undefined,
            cachedWriteTokens: undefined,
            thoughtTokens: undefined
          }
        }
      ])

      // Also closes via queue/changed clearing runningPromptId when turn_completed is absent.
      emit(
        {
          method: '_x.ai/queue/changed',
          params: { sessionId: 'grok-v2', entries: [], runningPromptId: 'remote-turn-uuid-2' }
        },
        {
          method: '_x.ai/queue/changed',
          params: { sessionId: 'grok-v2', entries: [] }
        }
      )
      await vi.waitFor(() =>
        expect(nativeTurns.slice(2)).toEqual([
          { state: 'started', id: 'remote-turn-uuid-2' },
          { state: 'finished', id: 'remote-turn-uuid-2' }
        ])
      )
    } finally {
      await client.shutdown()
    }
  })
})
