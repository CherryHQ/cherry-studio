import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'

import { PersistenceListener, TerminalPersistenceError } from '../../../streamManager/listeners/PersistenceListener'
import { AgentSessionMessageBackend } from '../AgentSessionMessageBackend'

const sessionId = 'session-1'
const assistantMessageId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d002'

describe('AgentSessionMessageBackend', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace-1', name: 'Workspace', path: '/tmp/workspace', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, workspaceId: 'workspace-1', name: 'Session', orderKey: 'a0' })
      .run()
    agentSessionMessageService.saveMessage({
      sessionId,
      message: { id: assistantMessageId, role: 'assistant', status: 'pending', data: { parts: [] } }
    })
  })
  afterEach(() => vi.restoreAllMocks())

  it('persists the completed reply when the captured model was deleted mid-turn', async () => {
    const modelId = 'custom::model'
    dbh.db.insert(userProviderTable).values({ providerId: 'custom', name: 'Custom', orderKey: 'p0' }).run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: modelId,
        providerId: 'custom',
        modelId: 'model',
        presetModelId: 'model',
        name: 'Model',
        orderKey: 'm0',
        isEnabled: true,
        isHidden: false
      })
      .run()
    const messageSnapshot = { id: 'agent', name: 'Agent', model: { id: 'model', name: 'Model', provider: 'custom' } }
    agentSessionMessageService.saveMessage({
      sessionId,
      message: { id: assistantMessageId, role: 'assistant', status: 'pending', data: {}, modelId, messageSnapshot }
    })
    const backend = new AgentSessionMessageBackend({ sessionId, assistantMessageId, modelId })
    const listener = new PersistenceListener({ topicId: 'agent-session:session-1', backend, onPersistFailed: vi.fn() })
    dbh.db.delete(userModelTable).where(eq(userModelTable.id, modelId)).run()
    expect(agentSessionMessageService.getSessionMessage(sessionId, assistantMessageId)).toMatchObject({
      status: 'pending',
      modelId: null
    })
    const parts = [{ type: 'text' as const, text: 'Completed answer' }]
    await listener.onDone({ status: 'success', finalMessage: { id: assistantMessageId, role: 'assistant', parts } })
    expect(agentSessionMessageService.getSessionMessage(sessionId, assistantMessageId)).toMatchObject({
      status: 'success',
      data: { parts },
      modelId: null,
      messageSnapshot
    })
  })

  it.each([
    ['records the model a Cherry Cloud Auto turn answered on', true],
    ['keeps the Auto snapshot when no attempt answered', false]
  ])('%s', async (_case, answers) => {
    const messageSnapshot = {
      id: 'agent',
      name: 'Cherry Assistant',
      model: { id: 'auto', name: 'Default', provider: 'cherryai-subscription' }
    }
    agentSessionMessageService.saveMessage({
      sessionId,
      message: { id: assistantMessageId, role: 'assistant', status: 'pending', data: {}, messageSnapshot }
    })
    const backend = new AgentSessionMessageBackend({ sessionId, assistantMessageId })
    const listener = new PersistenceListener({ topicId: 'agent-session:session-1', backend, onPersistFailed: vi.fn() })
    const answeredModel = { id: 'glm-4.6', name: 'GLM 4.6', provider: 'cherryai-subscription' }

    await listener.onDone({
      status: 'success',
      finalMessage: {
        id: assistantMessageId,
        role: 'assistant',
        parts: [{ type: 'text', text: 'Done' }],
        ...(answers && { metadata: { answeredModel } })
      }
    })

    expect(agentSessionMessageService.getSessionMessage(sessionId, assistantMessageId).messageSnapshot).toEqual(
      answers ? { ...messageSnapshot, model: { ...answeredModel, assignedBy: messageSnapshot.model } } : messageSnapshot
    )
  })

  it('persists a cost reported before messages existed when the first assistant reply settles', async () => {
    const snapshot = { nativeSessionId: 'native-session', reportedAt: 1, cost: { amount: 0, currency: 'JPY' } }
    const backend = new AgentSessionMessageBackend({ sessionId, assistantMessageId, localSessionCost: () => snapshot })
    const listener = new PersistenceListener({ topicId: 'agent-session:session-1', backend, onPersistFailed: vi.fn() })
    await listener.onDone({
      status: 'success',
      finalMessage: { id: assistantMessageId, role: 'assistant', parts: [{ type: 'text', text: 'Answer' }] }
    })
    expect(agentSessionMessageService.getSessionCost(sessionId)).toEqual(snapshot)
    expect(agentSessionMessageService.getSessionMessage(sessionId, assistantMessageId).data.parts).toEqual([
      { type: 'text', text: 'Answer' }
    ])
  })

  it('terminalizes its placeholder when the persistence listener catches a write failure', async () => {
    vi.spyOn(agentSessionMessageService, 'saveMessage').mockImplementationOnce(() => {
      throw new Error('write failed')
    })
    const backend = new AgentSessionMessageBackend({ sessionId, assistantMessageId })
    const listener = new PersistenceListener({ topicId: 'agent-session:session-1', backend, onPersistFailed: vi.fn() })
    await expect(
      listener.onDone({ status: 'success', finalMessage: { id: assistantMessageId, role: 'assistant', parts: [] } })
    ).rejects.toBeInstanceOf(TerminalPersistenceError)
    expect(agentSessionMessageService.getSessionMessage(sessionId, assistantMessageId).status).toBe('error')
  })

  it('downgrades an empty Agent reply on its reserved placeholder to status=error with turn.no_content', async () => {
    const backend = new AgentSessionMessageBackend({ sessionId, assistantMessageId })
    const listener = new PersistenceListener({ topicId: 'agent-session:session-1', backend, onPersistFailed: vi.fn() })
    await listener.onDone({ status: 'success', finalMessage: undefined })
    expect(agentSessionMessageService.getSessionMessage(sessionId, assistantMessageId)).toMatchObject({
      status: 'error',
      data: {
        parts: [
          expect.objectContaining({
            type: 'data-error',
            data: expect.objectContaining({ i18nKey: 'turn.no_content', errorSource: 'local' })
          })
        ]
      }
    })
  })

  it('terminalizes an explicitly exempted empty Agent reply (allowEmptySuccess) as status=success', async () => {
    const backend = new AgentSessionMessageBackend({ sessionId, assistantMessageId })
    const listener = new PersistenceListener({
      topicId: 'agent-session:session-1',
      allowEmptySuccess: true,
      backend,
      onPersistFailed: vi.fn()
    })
    await listener.onDone({ status: 'success', finalMessage: undefined })
    expect(agentSessionMessageService.getSessionMessage(sessionId, assistantMessageId)).toMatchObject({
      status: 'success',
      data: { parts: [] }
    })
  })

  it('persists an unknown runtime checkpoint intact without exposing it in public messages', async () => {
    const context = agentSessionContextService.reserveBranchTx(dbh.db, {
      sessionId,
      runtimeKind: 'claude-code',
      nativeThreadId: 'native-1',
      status: 'active'
    })
    const anchor = {
      checkpoint: { runtime: 'future-runtime', native: { cursor: [7, 'entry'], version: 2 }, token: 'opaque-token' }
    }
    const backend = new AgentSessionMessageBackend({
      sessionId,
      assistantMessageId,
      contextId: () => context.id,
      forkAnchor: () => anchor
    })
    const listener = new PersistenceListener({ topicId: 'agent-session:session-1', backend, onPersistFailed: vi.fn() })
    await listener.onDone({
      status: 'success',
      finalMessage: { id: assistantMessageId, role: 'assistant', parts: [{ type: 'text', text: 'Completed answer' }] }
    })
    const raw = agentSessionMessageService.readForkPrefixTx(dbh.db, sessionId, assistantMessageId)![0]
    expect(raw.forkAnchor).toEqual(anchor)
    expect(agentSessionMessageService.getSessionMessage(sessionId, assistantMessageId).data).not.toHaveProperty(
      'runtimeAnchor'
    )
  })

  it.each(['valid', 'invalid', 'write-failure'] as const)(
    'preserves the completed answer while validating its checkpoint envelope: %s',
    async (scenario) => {
      const context = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId,
        runtimeKind: 'claude-code',
        nativeThreadId: 'native-1',
        status: 'active'
      })
      if (scenario === 'write-failure')
        vi.spyOn(agentSessionMessageService, 'saveMessage').mockImplementationOnce(() => {
          throw new Error('checkpoint write failed')
        })
      const anchor = { checkpoint: { runtime: 'pi', runtimeSessionId: 'native-1', leafId: 'leaf-1' } } as const
      const backend = new AgentSessionMessageBackend({
        sessionId,
        assistantMessageId,
        contextId: () => context.id,
        forkAnchor: () => (scenario === 'invalid' ? { checkpoint: { runtime: '' } } : anchor)
      })
      const listener = new PersistenceListener({
        topicId: 'agent-session:session-1',
        backend,
        onPersistFailed: vi.fn()
      })
      const parts = [{ type: 'text' as const, text: 'Completed answer' }]
      await listener.onDone({ status: 'success', finalMessage: { id: assistantMessageId, role: 'assistant', parts } })
      const saved = agentSessionMessageService.getSessionMessage(sessionId, assistantMessageId)
      expect(saved).toMatchObject({ status: 'success', data: { parts } })
      expect(saved.data).not.toHaveProperty('runtimeAnchor')
      const raw = agentSessionMessageService.readForkPrefixTx(dbh.db, sessionId, assistantMessageId)![0]
      expect(raw.forkAnchor).toEqual(scenario === 'valid' ? anchor : undefined)
    }
  )
})
