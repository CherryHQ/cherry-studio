import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { beforeEach, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { readSessionHistory } from '@main/ai/agentSession/sessionHistory'
import { prepareDurableBranch } from '@main/ai/runtime/piDurable/durableContext'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AgentRuntimeConnection } from '@main/ai/runtime/types'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { readCherryMeta } from '@shared/data/types/uiParts'
import { AsyncEventQueue } from '@shared/utils/async'

import { AgentSessionRuntimeService } from '../AgentSessionRuntimeService'

const dbh = setupTestDatabase()

beforeEach(() => {
  BaseService.resetInstances()
  runtimeDriverRegistry.clearForTest()
  MockApplicationUtils.resetServices()
})

function seedSession(sessionId: string) {
  dbh.db.insert(userProviderTable).values({ providerId: 'openai', name: 'OpenAI', orderKey: 'a0' }).run()
  dbh.db
    .insert(userModelTable)
    .values({
      id: 'openai::gpt-realtime',
      providerId: 'openai',
      modelId: 'gpt-realtime',
      name: 'GPT Realtime',
      capabilities: [],
      supportsStreaming: true,
      orderKey: 'a0'
    })
    .run()
  dbh.db
    .insert(agentTable)
    .values({
      id: 'agent-1',
      type: 'pi-durable',
      name: 'Assistant',
      instructions: '',
      model: 'openai::gpt-realtime',
      orderKey: 'a0'
    })
    .run()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: 'workspace-1', name: 'Workspace', path: '/test', type: 'user', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({ id: sessionId, agentId: 'agent-1', workspaceId: 'workspace-1', name: 'Voice Call', orderKey: 'a0' })
    .run()
}

it('records cold-session external context with null contextId so readSessionHistory inherits it without connecting runtime', async () => {
  seedSession('sess-cold')
  const appendReferenceContext = vi.fn(async () => {})
  const connect = vi.fn(async () => {
    throw new Error('connect should not run for cold sessions')
  })
  runtimeDriverRegistry.register({
    type: 'pi-durable',
    supportsReferenceContext: true,
    validateSession: () => {},
    connect
  })

  const service = new AgentSessionRuntimeService()
  const displayText = 'Voice conversation (12s)\nYou: Hello 👋'
  const voiceTranscript = {
    durationMs: 12000,
    modelName: 'GPT Realtime',
    turns: [{ role: 'user' as const, start: displayText.indexOf('Hello'), end: displayText.length }]
  }
  const recorded = await service.recordExternalContext({
    sessionId: 'sess-cold',
    requestId: 'cherry.voice:call-cold',
    displayText,
    textMeta: { voiceTranscript },
    modelContext: '[Realtime voice transcript]\nUser: Hello',
    modelId: 'openai::gpt-realtime'
  })

  expect(recorded).toEqual({ messageId: expect.any(String), syncedToNative: false })
  expect(connect).not.toHaveBeenCalled()
  expect(appendReferenceContext).not.toHaveBeenCalled()

  const savedRow = dbh.db
    .select()
    .from(agentSessionMessageTable)
    .where(eq(agentSessionMessageTable.id, recorded!.messageId))
    .get()
  expect(savedRow?.role).toBe('assistant')
  expect(savedRow?.status).toBe('success')
  expect(savedRow?.contextId).toBeNull()
  expect(savedRow?.searchableText).toBe(displayText)
  const [part] = messages.getSessionMessage('sess-cold', recorded!.messageId).data.parts!
  expect(part).toMatchObject({ type: 'text', text: displayText, providerMetadata: { cherry: { voiceTranscript } } })
  expect(readCherryMeta(part)).toEqual({ voiceTranscript })

  const followUpUser = messages.saveMessage({
    sessionId: 'sess-cold',
    parentId: recorded!.messageId,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Continue' }] } }
  })
  const inherited = await readSessionHistory('sess-cold', followUpUser.id)
  expect(JSON.stringify(inherited)).toContain('Voice conversation (12s)')
})

it('syncs external context passively into active pi-durable sessions and binds the saved message to contextId', async () => {
  seedSession('sess-active')
  const context = prepareDurableBranch('sess-active')
  const priorUser = messages.saveMessage({
    sessionId: 'sess-active',
    contextId: context.id,
    message: {
      role: 'user',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'Existing turn' }] }
    }
  })
  dbh.db
    .update(agentSessionMessageTable)
    .set({ inputContextId: context.id })
    .where(eq(agentSessionMessageTable.id, priorUser.id))
    .run()

  const appendReferenceContext = vi.fn(async () => {})
  const events = new AsyncEventQueue<never>()
  const connection: AgentRuntimeConnection = {
    contextId: context.id,
    events,
    send: async () => {},
    reconcile: async () => 'current',
    appendReferenceContext,
    interrupt: async () => {},
    close: async () => {
      events.close()
    }
  }
  const connect = vi.fn(async () => connection)
  runtimeDriverRegistry.register({
    type: 'pi-durable',
    supportsReferenceContext: true,
    validateSession: () => {},
    connect
  })

  const service = new AgentSessionRuntimeService()
  appendReferenceContext.mockImplementationOnce(async () => {
    const saved = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.role, 'assistant'))
      .get()
    expect(saved?.searchableText).toContain('Check bug')
  })
  const recorded = await service.recordExternalContext({
    sessionId: 'sess-active',
    requestId: 'cherry.voice:call-active',
    displayText: 'Voice conversation (25s)\nYou: Check bug',
    modelContext: '[Realtime voice transcript]\nUser: Check bug',
    modelId: 'openai::gpt-realtime'
  })

  expect(recorded).toEqual({ messageId: expect.any(String), syncedToNative: true })
  expect(connect).toHaveBeenCalledTimes(1)
  expect(appendReferenceContext).toHaveBeenCalledWith(
    'cherry.voice:call-active',
    '[Realtime voice transcript]\nUser: Check bug'
  )

  const savedRow = dbh.db
    .select()
    .from(agentSessionMessageTable)
    .where(eq(agentSessionMessageTable.id, recorded!.messageId))
    .get()
  expect(savedRow?.contextId).toBe(context.id)
  expect(savedRow?.parentId).toBe(priorUser.id)

  appendReferenceContext.mockRejectedValueOnce(new Error('native write failed'))
  const failed = await service.recordExternalContext({
    sessionId: 'sess-active',
    requestId: 'cherry.voice:second',
    displayText: 'Second call',
    modelContext: 'User: Second call'
  })
  expect(failed).toMatchObject({ syncedToNative: false, syncFailed: true })
  expect(messages.getSessionMessage('sess-active', failed!.messageId)).toMatchObject({
    status: 'error',
    data: { parts: [{ type: 'text', text: 'Second call' }] }
  })
  const retry = {
    sessionId: 'sess-active',
    requestId: 'cherry.voice:second',
    displayText: 'Second call',
    modelContext: 'User: Second call'
  }
  const retried = await service.recordExternalContext(retry)
  expect(retried).toEqual({ messageId: failed!.messageId, syncedToNative: true })
  expect(messages.getSessionMessage('sess-active', failed!.messageId).status).toBe('success')
  await service.recordExternalContext(retry)
  expect(appendReferenceContext).toHaveBeenCalledTimes(3)
  expect(
    dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.role, 'assistant')).all()
  ).toHaveLength(2)
  const voice = {
    sessionId: 'sess-active',
    requestId: 'cherry.voice:recorded',
    voiceSession: {
      status: 'stopped' as const,
      startedAt: 0,
      endedAt: 1000,
      durationMs: 1000,
      turns: [{ role: 'user' as const, text: 'Original' }]
    },
    modelContext: 'User: Original'
  }
  appendReferenceContext.mockRejectedValueOnce(new Error('native write failed'))
  const deferred = await service.recordExternalContext(voice)
  const replay = await service.recordExternalContext({
    ...voice,
    voiceSession: { ...voice.voiceSession, turns: [{ role: 'user', text: 'Changed' }] },
    modelContext: 'User: Changed'
  })
  expect(replay?.messageId).toEqual(deferred?.messageId)
  expect(appendReferenceContext).toHaveBeenLastCalledWith(voice.requestId, expect.stringContaining('User: Original'))
  await service.closeSession('sess-active')
})

it('records voice start/stop timeline markers and feeds stopped voice turns into cold session history', async () => {
  seedSession('sess-voice-hidden')
  const service = new AgentSessionRuntimeService()
  const marker = service.recordVoiceSessionMarker({
    sessionId: 'sess-voice-hidden',
    status: 'started',
    startedAt: 1_700_000_000_000
  })
  expect(marker?.messageId).toBeTruthy()
  expect(messages.getSessionMessage('sess-voice-hidden', marker!.messageId)).toMatchObject({
    role: 'system',
    status: 'success',
    data: { parts: [{ type: 'data-voice-session', data: { status: 'started', startedAt: 1_700_000_000_000 } }] }
  })

  const recorded = await service.recordExternalContext({
    sessionId: 'sess-voice-hidden',
    requestId: 'cherry.voice:stopped-1',
    voiceSession: {
      status: 'stopped',
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_065_000,
      durationMs: 65_000,
      summary: 'Clean up stale Expo processes',
      modelName: 'GPT Realtime',
      turns: [
        { role: 'user', text: 'Clean up stale Expo processes' },
        { role: 'assistant', text: 'Done checking the stale processes.' }
      ]
    },
    modelContext: '[Realtime voice transcript]\nUser: Clean up stale Expo processes',
    modelId: 'openai::gpt-realtime'
  })
  expect(recorded).toEqual({ messageId: expect.any(String), syncedToNative: false })
  const saved = messages.getSessionMessage('sess-voice-hidden', recorded!.messageId)
  expect(saved.role).toBe('system')
  expect(saved.data.parts![0]).toMatchObject({
    type: 'data-voice-session',
    data: { status: 'stopped', summary: 'Clean up stale Expo processes' }
  })

  const followUpUser = messages.saveMessage({
    sessionId: 'sess-voice-hidden',
    parentId: recorded!.messageId,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Do the second one' }] } }
  })
  const inherited = await readSessionHistory('sess-voice-hidden', followUpUser.id)
  expect(JSON.stringify(inherited)).toContain('Clean up stale Expo processes')
  expect(inherited?.[0]).toMatchObject({
    type: 'text',
    text: expect.stringContaining('duration: 1m 5s, model: GPT Realtime')
  })
  expect(JSON.stringify(inherited)).not.toContain('data-voice-session')
})

it('skips markers and transcripts bound to a previous context or a cleared cold branch', async () => {
  seedSession('cold')
  const service = new AgentSessionRuntimeService()
  const start = service.recordVoiceSessionMarker({ sessionId: 'cold', status: 'started', startedAt: 1 })!
  const binding = service.readVoiceContext('cold')
  messages.persistContextBoundary('cold', start.messageId, () => undefined)
  const end = { sessionId: 'cold', status: 'stopped' as const, startedAt: 1, endedAt: 2, durationMs: 1 }
  expect(service.recordVoiceSessionMarker({ ...end, ...binding })).toBeNull()
  const input = { sessionId: 'cold', requestId: 'old', modelContext: 'private', displayText: 'private' }
  expect(await service.recordExternalContext({ ...input, ...binding })).toBeNull()
  expect(await service.recordExternalContext({ ...input, expectedContextId: 'another-branch' })).toBeNull()
  expect(service.recordVoiceSessionMarker({ ...end, expectedContextId: 'another-branch' })).toBeNull()
  expect(
    dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.role, 'assistant')).all()
  ).toHaveLength(0)
})

it('binds the first delegated reply only when its branch still contains the start marker', () => {
  seedSession('first')
  const service = new AgentSessionRuntimeService()
  const marker = service.recordVoiceSessionMarker({ sessionId: 'first', status: 'started', startedAt: 1 })!
  expect(service.readVoiceContext('first').expectedContextId).toBeNull()
  const context = prepareDurableBranch('first')
  const reply = messages.saveMessage({
    sessionId: 'first',
    contextId: context.id,
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Done' }] } }
  })
  const binding = service.readVoiceContext('first', { replyId: reply.id, markerId: marker.messageId })
  expect(binding).toEqual({ expectedHeadId: reply.id, expectedContextId: context.id })
  expect(service.isVoiceContextCurrent('first', binding)).toBe(true)
  messages.persistContextBoundary('first', reply.id, () => undefined)
  expect(service.isVoiceContextCurrent('first', binding)).toBe(false)
  const next = service.recordVoiceSessionMarker({ sessionId: 'first', status: 'started', startedAt: 2 })!
  expect(
    service.readVoiceContext('first', { replyId: next.messageId, markerId: marker.messageId }).expectedContextId
  ).toBeNull()
})

it('preserves voice transcript when an untouched session gets its first ordinary composer turn before hang-up', async () => {
  seedSession('cold-composer')
  const appendReferenceContext = vi.fn(async () => {})
  let activeContextId = ''
  runtimeDriverRegistry.register({
    type: 'pi-durable',
    supportsReferenceContext: true,
    validateSession: () => {},
    connect: async () => {
      const events = new AsyncEventQueue<never>()
      return {
        contextId: activeContextId,
        events,
        reconcile: async () => 'current',
        appendReferenceContext,
        send: async () => {},
        interrupt: async () => {},
        close: async () => {
          events.close()
        }
      } as unknown as AgentRuntimeConnection
    }
  })

  const service = new AgentSessionRuntimeService()
  const marker = service.recordVoiceSessionMarker({ sessionId: 'cold-composer', status: 'started', startedAt: 1 })!
  const binding = service.readVoiceContext('cold-composer')
  expect(binding).toEqual({ expectedContextId: null, expectedHeadId: marker.messageId })

  // An ordinary composer text turn creates the session's first durable context on the same branch.
  const context = prepareDurableBranch('cold-composer')
  activeContextId = context.id
  const firstUser = messages.saveMessage({
    sessionId: 'cold-composer',
    contextId: context.id,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'First typed message' }] } }
  })
  dbh.db
    .update(agentSessionMessageTable)
    .set({ inputContextId: context.id })
    .where(eq(agentSessionMessageTable.id, firstUser.id))
    .run()

  expect(service.isVoiceContextCurrent('cold-composer', binding)).toBe(true)
  const recorded = await service.recordExternalContext({
    ...binding,
    sessionId: 'cold-composer',
    requestId: 'cherry.voice:cold-composer',
    modelContext: 'User: Hello by voice',
    voiceSession: {
      status: 'stopped',
      startedAt: 1,
      endedAt: 2000,
      durationMs: 1999,
      modelName: 'GPT Realtime',
      turns: [{ role: 'user', text: 'Hello by voice' }]
    }
  })

  expect(recorded).toEqual({ messageId: expect.any(String), syncedToNative: true })
  expect(appendReferenceContext).toHaveBeenCalledWith('cherry.voice:cold-composer', 'User: Hello by voice')
})

it('syncs voice calls immediately after /clear into the delivered cleared context and tracks backup drain', async () => {
  seedSession('post-clear')
  const connectGate = Promise.withResolvers<void>()
  const appendReferenceContext = vi.fn(async () => {})
  runtimeDriverRegistry.register({
    type: 'pi-durable',
    supportsReferenceContext: true,
    validateSession: () => {},
    connect: async () => {
      await connectGate.promise
      const events = new AsyncEventQueue<never>()
      return {
        contextId: 'ctx-cleared-delivered',
        events,
        reconcile: async () => 'current',
        appendReferenceContext,
        send: async () => {},
        interrupt: async () => {},
        close: async () => {
          events.close()
        }
      } as unknown as AgentRuntimeConnection
    }
  })

  const service = new AgentSessionRuntimeService()
  const firstContext = prepareDurableBranch('post-clear')
  const firstMsg = messages.saveMessage({
    sessionId: 'post-clear',
    contextId: firstContext.id,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Before clear' }] } }
  })
  // Simulate /clear producing a delivered active pi-durable context with zero model inputs yet.
  const clearedContext = messages.persistContextBoundary('post-clear', firstMsg.id, () =>
    prepareDurableBranch('post-clear')
  )
  // Mark cleared context as delivered (matching reserveClearedDurableContextTx).
  const { agentSessionContextService } = await import('@data/services/AgentSessionContextService')
  const { reserveClearedDurableContextTx } = await import('@main/ai/runtime/piDurable/durableContext')
  const delivered = dbh.db.transaction((tx) => {
    const head = messages.captureHead('post-clear')
    return reserveClearedDurableContextTx(tx, {
      id: 'ctx-cleared-delivered',
      sessionId: 'post-clear',
      durableStoreId: firstContext.durableStoreId!,
      nativeThreadId: '2',
      handoffCutoffMessageId: head
    })
  })
  expect(clearedContext).toBeDefined()
  expect(agentSessionContextService.context(delivered.id)?.handoffStatus).toBe('delivered')

  const binding = service.readVoiceContext('post-clear')
  expect(binding.expectedContextId).toBe(delivered.id)

  const recording = service.recordExternalContext({
    ...binding,
    sessionId: 'post-clear',
    requestId: 'cherry.voice:post-clear',
    modelContext: 'User: Discussed after clear',
    voiceSession: {
      status: 'stopped',
      startedAt: 10,
      endedAt: 5000,
      durationMs: 4990,
      modelName: 'GPT Realtime',
      turns: [{ role: 'user', text: 'Discussed after clear' }]
    }
  })

  // drainInFlight must observe and wait for the tracked reference sync.
  const pause = service.pause()
  let drained = false
  const draining = service.drainInFlight({ timeoutMs: 2_000 }).then((res) => {
    drained = true
    return res
  })
  await Promise.resolve()
  expect(drained).toBe(false)
  connectGate.resolve()
  const [recorded, drainResult] = await Promise.all([recording, draining])
  pause.dispose()

  expect(drainResult.stragglerIds).toEqual([])
  expect(recorded).toEqual({ messageId: expect.any(String), syncedToNative: true })
  expect(appendReferenceContext).toHaveBeenCalledWith('cherry.voice:post-clear', 'User: Discussed after clear')
})

it('does not let empty voice lifecycle markers suppress first-turn session naming', () => {
  seedSession('empty-voice')
  const service = new AgentSessionRuntimeService()
  service.recordVoiceSessionMarker({ sessionId: 'empty-voice', status: 'started', startedAt: 1 })
  service.recordVoiceSessionMarker({
    sessionId: 'empty-voice',
    status: 'stopped',
    startedAt: 1,
    endedAt: 1000,
    durationMs: 999
  })
  expect(messages.hasSessionMessages('empty-voice')).toBe(false)

  // Once a stopped marker carries real transcript turns, the session is no longer empty.
  service.recordVoiceSessionMarker({
    sessionId: 'empty-voice',
    status: 'stopped',
    startedAt: 2000,
    endedAt: 5000,
    durationMs: 3000,
    turns: [{ role: 'user', text: 'Hello' }]
  })
  expect(messages.hasSessionMessages('empty-voice')).toBe(true)
})
