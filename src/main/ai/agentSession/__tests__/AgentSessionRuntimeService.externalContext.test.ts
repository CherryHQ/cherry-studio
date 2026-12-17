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
import { BaseService } from '@main/core/lifecycle/BaseService'
import { readVoiceTurnMeta } from '@shared/data/types/uiParts'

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

it('records tagged voice turns directly in the timeline without connecting or leaking into pi-durable history', async () => {
  seedSession('sess-isolated')
  const connect = vi.fn(async () => {
    throw new Error('connect must not run for voice turns')
  })
  runtimeDriverRegistry.register({
    type: 'pi-durable',
    validateSession: () => {},
    connect
  })

  const service = new AgentSessionRuntimeService()
  const start = service.recordVoiceSessionMarker({
    sessionId: 'sess-isolated',
    requestId: 'cherry.voice:call-1',
    status: 'started',
    startedAt: 1_700_000_000_000
  })
  const userTurn = service.recordVoiceTurn({
    sessionId: 'sess-isolated',
    callId: 'call-1',
    turnId: 'turn-0',
    role: 'user',
    text: 'Private voice chitchat about weekend plans'
  })
  const assistantTurn = service.recordVoiceTurn({
    sessionId: 'sess-isolated',
    callId: 'call-1',
    turnId: 'turn-1',
    role: 'assistant',
    text: 'Sounds great, let me know when you want me to check the repo.',
    modelId: 'openai::gpt-realtime',
    modelName: 'GPT Realtime'
  })
  const stop = service.recordVoiceSessionMarker({
    sessionId: 'sess-isolated',
    requestId: 'cherry.voice:call-1',
    status: 'stopped',
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_015_000,
    durationMs: 15_000
  })

  expect(connect).not.toHaveBeenCalled()
  expect(start?.messageId).toBeTruthy()
  expect(userTurn?.messageId).toBeTruthy()
  expect(assistantTurn?.messageId).toBeTruthy()
  expect(stop?.messageId).toBeTruthy()

  const userRow = dbh.db
    .select()
    .from(agentSessionMessageTable)
    .where(eq(agentSessionMessageTable.id, userTurn!.messageId))
    .get()
  const assistantRow = dbh.db
    .select()
    .from(agentSessionMessageTable)
    .where(eq(agentSessionMessageTable.id, assistantTurn!.messageId))
    .get()
  expect(userRow).toMatchObject({ role: 'user', status: 'success', contextId: null, inputContextId: null })
  expect(assistantRow).toMatchObject({ role: 'assistant', status: 'success', contextId: null, inputContextId: null })

  const [assistantPart] = messages.getSessionMessage('sess-isolated', assistantTurn!.messageId).data.parts!
  expect(readVoiceTurnMeta(assistantPart)).toEqual({
    callId: 'call-1',
    turnId: 'turn-1',
    modelName: 'GPT Realtime'
  })

  // Upserting the same callId + turnId updates text/interrupted cleanly in place without creating duplicates.
  const updated = service.recordVoiceTurn({
    sessionId: 'sess-isolated',
    callId: 'call-1',
    turnId: 'turn-1',
    role: 'assistant',
    text: 'Sounds great, let me know',
    interrupted: true,
    modelId: 'openai::gpt-realtime',
    modelName: 'GPT Realtime'
  })
  expect(updated?.messageId).toBe(assistantTurn!.messageId)
  expect(
    dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.role, 'assistant')).all()
  ).toHaveLength(1)
  const [updatedPart] = messages.getSessionMessage('sess-isolated', assistantTurn!.messageId).data.parts!
  expect(updatedPart).toMatchObject({ type: 'text', text: 'Sounds great, let me know' })
  expect(readVoiceTurnMeta(updatedPart)?.interrupted).toBe(true)

  // A subsequent extracted task user message must NOT inherit raw voice turns into pi-durable history.
  const extractedTask = messages.saveMessage({
    sessionId: 'sess-isolated',
    parentId: stop!.messageId,
    message: {
      role: 'user',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'Inspect src/app.ts and fix failing tests' }] }
    }
  })
  const inherited = await readSessionHistory('sess-isolated', extractedTask.id)
  expect(inherited).toBeUndefined()
})

it('preserves regular conversation history while stripping interleaved voice turns from pi-durable history', async () => {
  seedSession('sess-mixed')
  const service = new AgentSessionRuntimeService()

  const textUser = messages.saveMessage({
    sessionId: 'sess-mixed',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Normal text prompt' }] } }
  })
  const textAssistant = messages.saveMessage({
    sessionId: 'sess-mixed',
    parentId: textUser.id,
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Normal text answer' }] } }
  })
  service.recordVoiceTurn({
    sessionId: 'sess-mixed',
    callId: 'call-mix',
    turnId: 'turn-0',
    role: 'user',
    text: 'Spoken side chatter'
  })
  const voiceReply = service.recordVoiceTurn({
    sessionId: 'sess-mixed',
    callId: 'call-mix',
    turnId: 'turn-1',
    role: 'assistant',
    text: 'Spoken quick answer'
  })!
  const nextTask = messages.saveMessage({
    sessionId: 'sess-mixed',
    parentId: voiceReply.messageId,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Extracted task' }] } }
  })

  const inherited = await readSessionHistory('sess-mixed', nextTask.id)
  const serialized = JSON.stringify(inherited)
  expect(serialized).toContain('Normal text prompt')
  expect(serialized).toContain('Normal text answer')
  expect(serialized).not.toContain('Spoken side chatter')
  expect(serialized).not.toContain('Spoken quick answer')
  expect(textAssistant.id).toBeTruthy()
})

it('skips markers and voice turns bound to a previous context or a cleared cold branch', () => {
  seedSession('cold')
  const service = new AgentSessionRuntimeService()
  const start = service.recordVoiceSessionMarker({ sessionId: 'cold', status: 'started', startedAt: 1 })!
  const binding = service.readVoiceContext('cold')
  messages.persistContextBoundary('cold', start.messageId, () => undefined)
  const end = { sessionId: 'cold', status: 'stopped' as const, startedAt: 1, endedAt: 2, durationMs: 1 }
  expect(service.recordVoiceSessionMarker({ ...end, ...binding })).toBeNull()
  expect(
    service.recordVoiceTurn({
      ...binding,
      sessionId: 'cold',
      callId: 'call-old',
      turnId: 't-1',
      role: 'assistant',
      text: 'stale'
    })
  ).toBeNull()
  expect(
    service.recordVoiceTurn({
      sessionId: 'cold',
      expectedContextId: 'another-branch',
      callId: 'call-old',
      turnId: 't-2',
      role: 'assistant',
      text: 'stale'
    })
  ).toBeNull()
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

it('preserves voice turns when an untouched session gets its first ordinary composer turn before hang-up', () => {
  seedSession('cold-composer')
  const service = new AgentSessionRuntimeService()
  const marker = service.recordVoiceSessionMarker({ sessionId: 'cold-composer', status: 'started', startedAt: 1 })!
  const binding = service.readVoiceContext('cold-composer')
  expect(binding).toEqual({ expectedContextId: null, expectedHeadId: marker.messageId })

  const context = prepareDurableBranch('cold-composer')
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
  const turn = service.recordVoiceTurn({
    ...binding,
    sessionId: 'cold-composer',
    callId: 'call-cc',
    turnId: 'turn-0',
    role: 'user',
    text: 'Hello by voice'
  })
  const stopped = service.recordVoiceSessionMarker({
    ...binding,
    sessionId: 'cold-composer',
    requestId: 'cherry.voice:cold-composer',
    status: 'stopped',
    startedAt: 1,
    endedAt: 2000,
    durationMs: 1999
  })

  expect(turn?.messageId).toBeTruthy()
  expect(stopped?.messageId).toBeTruthy()
  const savedRow = dbh.db
    .select()
    .from(agentSessionMessageTable)
    .where(eq(agentSessionMessageTable.id, turn!.messageId))
    .get()
  expect(savedRow?.contextId).toBeNull()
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

  service.recordVoiceTurn({
    sessionId: 'empty-voice',
    callId: 'call-2',
    turnId: 'turn-0',
    role: 'user',
    text: 'Hello'
  })
  expect(messages.hasSessionMessages('empty-voice')).toBe(true)
})
