import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type * as DoctorWrites from '@main/ai/agents/doctor/doctorWrites'
import type * as StreamManager from '@main/ai/streamManager'
import { BaseService } from '@main/core/lifecycle'
import type { DoctorReport } from '@shared/types/doctor'
import { doctorAgentKey, doctorAgentStateCacheKey, doctorStateCacheKey } from '@shared/utils/doctor'

const mocks = vi.hoisted(() => ({
  abort: vi.fn(),
  ensureBuiltinAgent: vi.fn(),
  updateAgent: vi.fn(),
  getModel: vi.fn(),
  getProvider: vi.fn(),
  createSession: vi.fn(),
  startRun: vi.fn(),
  applyWrite: vi.fn(),
  undoWrite: vi.fn(),
  readConversation: vi.fn(),
  mixed: vi.fn()
}))

vi.mock('@application', async () =>
  (await import('@test-mocks/main/application')).mockApplicationFactory({
    AiStreamManager: { abort: mocks.abort }
  } as never)
)
vi.mock('@data/services/AgentService', () => ({
  agentService: { ensureBuiltinAgent: mocks.ensureBuiltinAgent, updateAgent: mocks.updateAgent }
}))
vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: { create: mocks.createSession, getById: (id: string) => ({ id }) }
}))
vi.mock('@data/services/coordinatedMessageVisibility', () => ({ hasCoordinatedHistoryTx: mocks.mixed }))
vi.mock('@data/services/ModelService', () => ({ modelService: { getByKey: mocks.getModel } }))
vi.mock('@data/services/ProviderService', () => ({ providerService: { getByProviderId: mocks.getProvider } }))
vi.mock('@main/ai/agents/ensureBuiltinAgent', () => ({ loadBuiltinAgentEnsureInput: () => ({}) }))
vi.mock('@main/ai/streamManager', async (importOriginal) => ({
  ...(await importOriginal<typeof StreamManager>()),
  startAgentSessionRun: mocks.startRun
}))
vi.mock('@main/i18n', () => ({ getAppLanguage: () => 'en-US' }))
vi.mock('@main/ai/messages/readConversation', () => ({ readConversation: mocks.readConversation }))
vi.mock('@data/services/TemporaryChatService', () => ({ temporaryChatService: { hasTopic: () => false } }))
vi.mock('@main/ai/agents/doctor/doctorWrites', async (importOriginal) => ({
  ...(await importOriginal<typeof DoctorWrites>()),
  applyWrite: mocks.applyWrite,
  undoWrite: mocks.undoWrite
}))

const { DoctorAgentService } = await import('../DoctorAgentService')

const report: DoctorReport = {
  schemaVersion: 1,
  runId: 'report-1',
  scope: 'global',
  tier: 'quick',
  selectedCheckIds: ['network-online'],
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  basics: {
    version: '2.0.0',
    edition: 'global',
    channel: 'latest',
    platform: 'darwin',
    arch: 'arm64',
    osRelease: '25',
    runtime: {},
    isPackaged: false,
    isPortable: false,
    userDataPath: '/tmp/doctor'
  },
  results: [{ id: 'network-online', status: 'pass', durationMs: 1 }],
  summary: { pass: 1, warn: 0, fail: 0, skip: 0, error: 0 }
}

const agentState = () => application.get('CacheService').getShared(doctorAgentStateCacheKey('global'))

let listener: StreamManager.StreamListener | undefined

beforeEach(() => {
  vi.clearAllMocks()
  MockMainCacheServiceUtils.resetMocks()
  MockMainPreferenceServiceUtils.resetMocks()
  BaseService.resetInstances()
  listener = undefined
  application.get('CacheService').setShared(doctorStateCacheKey('global'), { status: 'completed', report })
  mocks.ensureBuiltinAgent.mockReturnValue({ id: 'doctor-agent', model: 'openai::gpt-4o' })
  mocks.getModel.mockReturnValue({
    id: 'openai::gpt-4o',
    providerId: 'openai',
    modelId: 'gpt-4o',
    isEnabled: true,
    capabilities: []
  })
  mocks.getProvider.mockReturnValue({ id: 'openai', isEnabled: true })
  mocks.createSession.mockReturnValue({ id: 'session-1' })
  mocks.startRun.mockImplementation(async (input: { listeners: StreamManager.StreamListener[] }) => {
    listener = input.listeners[0]
    return { mode: 'started' }
  })
})

afterEach(() => vi.useRealTimers())

async function startedService() {
  const service = new DoctorAgentService()
  const started = await service.start({ scope: 'global', reportRunId: 'report-1' })
  expect(started.status).toBe('started')
  return { service, runId: (started as { runId: string }).runId }
}

describe('DoctorAgentService.start', () => {
  it('avoids a hidden model run when Cherry Doctor is disabled', async () => {
    const service = new DoctorAgentService()
    mockBuiltinPlugins(['builtin.app'])
    expect(await service.start({ scope: 'global', reportRunId: 'report-1' })).toEqual({ status: 'disabled' })
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(mocks.startRun).not.toHaveBeenCalled()
  })

  it('refuses a report the user is no longer looking at', async () => {
    const service = new DoctorAgentService()
    expect(await service.start({ scope: 'global', reportRunId: 'older-run' })).toEqual({ status: 'stale' })
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(agentState()).toBeUndefined()
  })

  it('runs one hidden headless session per scope and streams the reply into the shared state', async () => {
    vi.useFakeTimers()
    const { service, runId } = await startedService()
    expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'doctor-agent' }), 'background')
    expect(mocks.startRun).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-1', headless: true }))
    expect(await service.start({ scope: 'global', reportRunId: 'report-1' })).toEqual({ status: 'busy', runId })

    listener!.onChunk({ type: 'tool-input-start', toolCallId: 't1', toolName: 'mcp__doctor__data_api' })
    listener!.onChunk({ type: 'text-delta', id: 'm1', delta: 'Proxy is ' })
    listener!.onChunk({ type: 'text-delta', id: 'm1', delta: 'misconfigured.' })
    await vi.advanceTimersByTimeAsync(250)
    expect(agentState()).toMatchObject({
      status: 'running',
      text: 'Proxy is misconfigured.',
      toolCalls: ['mcp__doctor__data_api']
    })

    await listener!.onDone({ status: 'success' })
    expect(agentState()).toMatchObject({ status: 'completed', runId, text: 'Proxy is misconfigured.' })
    expect(listener!.isAlive()).toBe(false)
  })

  it('replaces withdrawn native output before publishing and settling the diagnostic reply', async () => {
    vi.useFakeTimers()
    await startedService()
    listener!.content?.snapshot(
      { id: 'answer', role: 'assistant', parts: [{ type: 'text', text: 'Withdrawn' }] },
      'messages'
    )
    listener!.content?.snapshot(
      {
        id: 'answer',
        role: 'assistant',
        parts: [
          { type: 'text', text: 'Corrected answer' },
          {
            type: 'dynamic-tool',
            toolCallId: 'call',
            toolName: 'mcp__doctor__report',
            input: {},
            state: 'output-available',
            output: 'Ready'
          }
        ]
      },
      'messages'
    )
    await vi.advanceTimersByTimeAsync(250)
    expect(agentState()).toMatchObject({
      status: 'running',
      text: 'Corrected answer',
      toolCalls: ['mcp__doctor__report']
    })
    await listener!.onDone({ status: 'success' })
    expect(agentState()).toMatchObject({ status: 'completed', text: 'Corrected answer' })
  })

  it('runs on the model the user picked and remembers it in the state', async () => {
    mocks.getModel.mockReturnValue({
      id: 'deepseek::v3',
      providerId: 'deepseek',
      modelId: 'v3',
      isEnabled: true,
      capabilities: []
    })
    mocks.updateAgent.mockImplementation((_id: string, updates: { model: string }) => ({
      id: 'doctor-agent',
      model: updates.model
    }))
    const service = new DoctorAgentService()
    const started = await service.start({ scope: 'global', reportRunId: 'report-1', modelId: 'deepseek::v3' })
    expect(started.status).toBe('started')
    expect(mocks.updateAgent).toHaveBeenCalledWith('doctor-agent', { model: 'deepseek::v3' })
    expect(agentState()).toMatchObject({ status: 'running', modelId: 'deepseek::v3' })
  })

  it('reports a missing model instead of starting a session', async () => {
    mocks.ensureBuiltinAgent.mockReturnValue({ id: 'doctor-agent', model: null })
    const service = new DoctorAgentService()
    expect(await service.start({ scope: 'global', reportRunId: 'report-1' })).toEqual({ status: 'no_model' })
    expect(mocks.createSession).not.toHaveBeenCalled()
  })

  it('refuses a requested model that the main process cannot route', async () => {
    mocks.getModel.mockImplementation(() => {
      throw new Error('not found')
    })
    const service = new DoctorAgentService()
    expect(await service.start({ scope: 'global', reportRunId: 'report-1', modelId: 'missing::model' })).toEqual({
      status: 'no_model'
    })
    expect(mocks.updateAgent).not.toHaveBeenCalled()
    expect(mocks.createSession).not.toHaveBeenCalled()
  })

  it('returns a failure when the session run does not start', async () => {
    mocks.startRun.mockResolvedValue({ mode: 'not-started', reason: 'busy' })
    const service = new DoctorAgentService()
    const result = await service.start({ scope: 'global', reportRunId: 'report-1' })
    expect(result).toEqual({ status: 'failed', message: 'not started: busy' })
    expect(agentState()).toMatchObject({ status: 'failed', error: 'not started: busy' })
  })

  it('cancel preserves final streamed output before the terminal callback settles the state', async () => {
    const { service, runId } = await startedService()
    expect(service.cancel('global', runId)).toEqual({ status: 'canceled' })
    expect(mocks.abort).toHaveBeenCalledWith('agent-session:session-1', expect.stringContaining('canceled'))
    listener!.onChunk({ type: 'text-delta', id: 'm1', delta: 'Final buffered answer' })
    listener!.onChunk({ type: 'tool-input-start', toolCallId: 't1', toolName: 'mcp__doctor__report' })
    await listener!.onPaused({ status: 'paused' })
    expect(agentState()).toMatchObject({
      status: 'canceled',
      runId,
      text: 'Final buffered answer',
      toolCalls: ['mcp__doctor__report']
    })
    expect(service.cancel('global', runId)).toEqual({ status: 'not_running' })
  })

  it('settles cancellation when a stream never publishes a terminal callback', async () => {
    vi.useFakeTimers()
    try {
      const { service, runId } = await startedService()
      expect(service.cancel('global', runId)).toEqual({ status: 'canceled' })
      expect(agentState()).toMatchObject({ status: 'running', runId })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(agentState()).toMatchObject({ status: 'canceled', runId })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('DoctorAgentService writes', () => {
  it('queues confirm-tier writes as proposals, applies them on request and undoes them from the ledger', async () => {
    const { service, runId } = await startedService()
    mocks.applyWrite.mockResolvedValue({
      before: { apiHost: 'https://old' },
      after: { apiHost: 'https://new' },
      undoable: true
    })
    const write = { kind: 'data_api_patch', path: '/providers/openai', body: { apiHost: 'https://new' } } as const

    const outcome = await service.requestWrite('session-1', write, 'Fix the base URL')
    expect(outcome.status).toBe('proposed')
    expect(mocks.applyWrite).not.toHaveBeenCalled()
    const proposalId = (outcome as { proposal: { id: string } }).proposal.id
    expect(agentState()).toMatchObject({
      proposals: [{ id: proposalId, status: 'pending', summary: 'Fix the base URL' }]
    })

    const applied = await service.apply({ key: 'global', runId, proposalId })
    expect(applied.status).toBe('applied')
    expect(mocks.applyWrite).toHaveBeenCalledWith(write)
    const changeId = (applied as { change: { id: string } }).change.id
    expect(agentState()).toMatchObject({
      proposals: [{ id: proposalId, status: 'applied' }],
      changes: [
        {
          id: changeId,
          before: { apiHost: 'https://old' },
          after: { apiHost: 'https://new' },
          undoable: true,
          undone: false
        }
      ]
    })
    expect(await service.apply({ key: 'global', runId, proposalId })).toEqual({ status: 'stale' })

    const undone = await service.undo({ key: 'global', runId, changeId })
    expect(undone.status).toBe('undone')
    expect(mocks.undoWrite).toHaveBeenCalledWith(write, { apiHost: 'https://old' }, { apiHost: 'https://new' })
    expect(agentState()).toMatchObject({ changes: [{ id: changeId, undone: true }] })
    expect(await service.undo({ key: 'global', runId, changeId })).toEqual({ status: 'stale' })
  })

  it('rejects a pending preference proposal once the report it came from is superseded', async () => {
    const { service, runId } = await startedService()
    const outcome = await service.requestWrite(
      'session-1',
      { kind: 'preference_set', key: 'app.proxy.mode', value: 'none' },
      'Disable the proxy'
    )
    const proposalId = (outcome as { proposal: { id: string } }).proposal.id
    application
      .get('CacheService')
      .setShared(doctorStateCacheKey('global'), { status: 'completed', report: { ...report, runId: 'report-2' } })

    expect(await service.apply({ key: 'global', runId, proposalId })).toEqual({ status: 'stale' })
    expect(mocks.applyWrite).not.toHaveBeenCalled()
    expect(agentState()).toMatchObject({ proposals: [{ id: proposalId, status: 'rejected' }] })
  })

  it('rejects undo once the report behind the change is superseded', async () => {
    const { service, runId } = await startedService()
    mocks.applyWrite.mockResolvedValue({ before: 'system', after: 'none', undoable: true })
    const outcome = await service.requestWrite(
      'session-1',
      { kind: 'preference_set', key: 'app.proxy.mode', value: 'none' },
      'Disable the proxy'
    )
    const proposalId = (outcome as { proposal: { id: string } }).proposal.id
    const applied = await service.apply({ key: 'global', runId, proposalId })
    const changeId = (applied as { change: { id: string } }).change.id
    application
      .get('CacheService')
      .setShared(doctorStateCacheKey('global'), { status: 'completed', report: { ...report, runId: 'report-2' } })

    expect(await service.undo({ key: 'global', runId, changeId })).toEqual({ status: 'stale' })
    expect(mocks.undoWrite).not.toHaveBeenCalled()
  })

  it('applies a proposal once even when two clicks race', async () => {
    const { service, runId } = await startedService()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    mocks.applyWrite.mockImplementation(async () => {
      entered.resolve()
      await release.promise
      return { before: { apiHost: 'old' }, after: { apiHost: 'new' }, undoable: true }
    })
    const outcome = await service.requestWrite(
      'session-1',
      { kind: 'data_api_patch', path: '/providers/openai', body: { apiHost: 'new' } },
      'Fix the base URL'
    )
    const proposalId = (outcome as { proposal: { id: string } }).proposal.id

    const first = service.apply({ key: 'global', runId, proposalId })
    const second = service.apply({ key: 'global', runId, proposalId })
    await entered.promise
    release.resolve()
    expect((await first).status).toBe('applied')
    expect((await second).status).toBe('stale')
    expect(mocks.applyWrite).toHaveBeenCalledTimes(1)
    const finalState = agentState()
    expect(finalState?.status).toBe('running')
    if (finalState?.status !== 'running') return
    expect(finalState.changes).toEqual([expect.objectContaining({ proposalId })])
  })

  it('runs a low-risk catalog fix immediately and records it as not undoable', async () => {
    const { service } = await startedService()
    mocks.applyWrite.mockResolvedValue({
      before: null,
      after: null,
      undoable: false,
      fix: { status: 'fixed', result: {} }
    })
    const outcome = await service.requestWrite(
      'session-1',
      {
        kind: 'doctor_fix',
        request: {
          scope: 'global',
          runId: 'report-1',
          checkId: 'mcp-servers-connected',
          fixId: 'restart',
          target: 's1'
        }
      },
      'Restart the MCP server'
    )
    expect(outcome.status).toBe('applied')
    expect(mocks.applyWrite).toHaveBeenCalledTimes(1)
    expect(agentState()).toMatchObject({
      proposals: [],
      changes: [{ undoable: false, summary: 'Restart the MCP server' }]
    })
  })

  it('surfaces a failed write to the model without touching the ledger', async () => {
    const { service } = await startedService()
    mocks.applyWrite.mockRejectedValue(new Error('MCP runtime is not ready'))
    const outcome = await service.requestWrite(
      'session-1',
      {
        kind: 'doctor_fix',
        request: {
          scope: 'global',
          runId: 'report-1',
          checkId: 'mcp-servers-connected',
          fixId: 'restart',
          target: 's1'
        }
      },
      'Restart'
    )
    expect(outcome).toEqual({ status: 'failed', message: 'MCP runtime is not ready' })
    expect(agentState()).toMatchObject({ changes: [] })
  })

  it('rejects writes from a session that is not an active analysis', async () => {
    const service = new DoctorAgentService()
    await expect(
      service.requestWrite('stranger', { kind: 'preference_set', key: 'app.proxy.mode', value: 'none' }, 'x')
    ).rejects.toThrow('not an active doctor analysis')
  })
})

describe('DoctorAgentService incidents', () => {
  const incidentA = { topicId: 'agent-session:user-session', messageId: 'msg-a' }
  const incidentB = { topicId: 'agent-session:user-session', messageId: 'msg-b' }
  const stateOf = (incident: typeof incidentA) =>
    application.get('CacheService').getShared(doctorAgentStateCacheKey(doctorAgentKey('global', incident)))

  beforeEach(() => {
    mocks.mixed.mockReturnValue(false)
    mocks.readConversation.mockImplementation(({ messageId }: { messageId: string }) => ({
      source: 'agent',
      sessionId: 'user-session',
      message: {
        id: messageId,
        createdAt: '2026-10-09T00:00:00.000Z',
        status: 'error',
        data: {
          parts: [
            {
              type: 'data-error',
              data: {
                name: 'AI_APICallError',
                message: 'Unauthorized',
                statusCode: 401,
                url: 'https://api.example.com/v1/chat/completions',
                responseBody: '{"error":"invalid key sk-proj-abcdefghijklmnopqrstuvwxyz123456"}',
                requestBodyValues: { messages: [{ role: 'user', content: 'private question' }] }
              }
            }
          ]
        }
      }
    }))
  })

  it('keeps each failed message its own analysis instead of showing another message result', async () => {
    const service = new DoctorAgentService()
    mocks.createSession.mockReturnValueOnce({ id: 'session-a' }).mockReturnValueOnce({ id: 'session-b' })
    const a = await service.start({ scope: 'global', reportRunId: 'report-1', incident: incidentA })
    const b = await service.start({ scope: 'global', reportRunId: 'report-1', incident: incidentB })
    expect(a.status).toBe('started')
    expect(b.status).toBe('started')
    expect(stateOf(incidentA)).toMatchObject({ sessionId: 'session-a', incident: incidentA })
    expect(stateOf(incidentB)).toMatchObject({ sessionId: 'session-b', incident: incidentB })
    expect(agentState()).toBeUndefined()
  })

  it('hands the model the failed message error, redacted, without the conversation it carried', async () => {
    const service = new DoctorAgentService()
    await service.start({ scope: 'global', reportRunId: 'report-1', incident: incidentA })
    const prompt = (mocks.startRun.mock.calls[0][0] as { userParts: { text: string }[] }).userParts[0].text
    expect(mocks.readConversation).toHaveBeenCalledWith({ sessionId: 'user-session', messageId: 'msg-a' })
    expect(prompt).toContain('"statusCode":401')
    expect(prompt).toContain('https://api.example.com/v1/chat/completions')
    expect(prompt).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz123456')
    expect(prompt).not.toContain('private question')
  })

  it('keeps private provider evidence out of the initial prompt for a mixed session', async () => {
    mocks.mixed.mockImplementation((_db, sessionId) => sessionId === 'user-session')
    const service = new DoctorAgentService()
    const started = await service.start({ scope: 'global', reportRunId: 'report-1', incident: incidentA })
    expect(started.status).toBe('started')
    const prompt = (mocks.startRun.mock.calls[0][0] as { userParts: { text: string }[] }).userParts[0].text
    expect(prompt).toContain('Message msg-a')
    expect(prompt).toContain('status error')
    expect(prompt).not.toContain('invalid key')
    expect(prompt).not.toContain('https://api.example.com')
  })

  it('still starts when the failed message was deleted', async () => {
    mocks.readConversation.mockImplementation(() => {
      throw new Error('not found')
    })
    const service = new DoctorAgentService()
    expect((await service.start({ scope: 'global', reportRunId: 'report-1', incident: incidentA })).status).toBe(
      'started'
    )
    const prompt = (mocks.startRun.mock.calls[0][0] as { userParts: { text: string }[] }).userParts[0].text
    expect(prompt).toContain('no longer exists')
  })

  it('never interleaves writes from two analyses', async () => {
    const service = new DoctorAgentService()
    mocks.createSession.mockReturnValueOnce({ id: 'session-a' }).mockReturnValueOnce({ id: 'session-b' })
    await service.start({ scope: 'global', reportRunId: 'report-1', incident: incidentA })
    await service.start({ scope: 'global', reportRunId: 'report-1', incident: incidentB })
    const fix = {
      kind: 'doctor_fix',
      request: { scope: 'global', runId: 'report-1', checkId: 'mcp-servers-connected', fixId: 'restart', target: 's1' }
    } as const
    const order: string[] = []
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    mocks.applyWrite
      .mockImplementationOnce(async () => {
        order.push('a:start')
        entered.resolve()
        await release.promise
        order.push('a:end')
        return { before: null, after: null, undoable: false }
      })
      .mockImplementationOnce(async () => {
        order.push('b:start')
        return { before: null, after: null, undoable: false }
      })
    const first = service.requestWrite('session-a', fix, 'a')
    const second = service.requestWrite('session-b', fix, 'b')
    await entered.promise
    release.resolve()
    await Promise.all([first, second])
    expect(order).toEqual(['a:start', 'a:end', 'b:start'])
  })
})
