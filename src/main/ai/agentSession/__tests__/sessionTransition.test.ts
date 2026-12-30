import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { beforeEach, describe, expect, it } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { appStateTable } from '@data/db/schemas/appState'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { ensureAgentSessionRootTx } from '@data/services/agentSessionMessageTree'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { prepareDurableBranch, reserveDurableBranchTx } from '@main/ai/runtime/piDurable/durableContext'
import { BaseService } from '@main/core/lifecycle/BaseService'
import type { MessageSnapshot } from '@shared/data/types/message'

import { DEFAULT_HANDOFF_MAX_TOKENS, readHistoryForDirective } from '../sessionHistory'
import { resolvePendingSeedDirective, resolveTurnHandover } from '../sessionTransition'
import { hasImportedToolHistoryTx } from '../threadOwnership'

const dbh = setupTestDatabase()

function seedBase() {
  dbh.db.insert(userProviderTable).values({ providerId: 'test', name: 'Test', orderKey: 'a0' }).run()
  dbh.db
    .insert(userModelTable)
    .values({
      id: 'test::model',
      providerId: 'test',
      modelId: 'model',
      name: 'Model',
      capabilities: [],
      supportsStreaming: true,
      orderKey: 'a0'
    })
    .run()
  dbh.db
    .insert(agentTable)
    .values([
      {
        id: 'ag-pi-1',
        type: 'pi-durable',
        name: 'Pi One',
        instructions: '',
        model: 'test::model',
        configuration: { avatar: '🤖' },
        orderKey: 'a0'
      },
      {
        id: 'ag-pi-2',
        type: 'pi-durable',
        name: 'Pi Two',
        instructions: '',
        model: 'test::model',
        configuration: { avatar: '🚀' },
        orderKey: 'a1'
      },
      {
        id: 'ag-cc',
        type: 'claude-code',
        name: 'Claude Code',
        instructions: '',
        model: 'test::model',
        configuration: { avatar: '🧠' },
        orderKey: 'a2'
      }
    ])
    .run()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: 'ws-1', name: 'Workspace', path: '/test-ws', type: 'user', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({ id: 'session-1', agentId: 'ag-pi-1', workspaceId: 'ws-1', name: 'Transition QA', orderKey: 'a0' })
    .run()
}

describe('resolveTurnHandover', () => {
  beforeEach(() => {
    BaseService.resetInstances()
    seedBase()
  })

  it('returns no history or handoff on cold start and directly after /clear', () => {
    const rootId = dbh.db.transaction((tx) => ensureAgentSessionRootTx(tx, 'session-1'))
    const agent = agentService.getAgent('ag-pi-1')!
    const snap: MessageSnapshot = { id: 'ag-pi-1', name: 'Pi One', emoji: '🤖' }

    const uCold = messages.saveMessage({
      sessionId: 'session-1',
      parentId: rootId,
      message: {
        role: 'user',
        status: 'success',
        messageSnapshot: snap,
        data: { parts: [{ type: 'text', text: 'Hi' }] }
      }
    })
    expect(
      resolveTurnHandover(dbh.db, {
        sessionId: 'session-1',
        userMessageId: uCold.id,
        agent,
        target: { kind: 'pi-durable', agentId: 'ag-pi-1', agentUpdatedAt: agent.updatedAt }
      })
    ).toEqual({ history: { kind: 'none' } })

    const clearMsg = messages.saveMessage({
      sessionId: 'session-1',
      parentId: uCold.id,
      message: { role: 'system', status: 'success', data: { parts: [{ type: 'data-clear', data: {} }] } }
    })
    const uAfterClear = messages.saveMessage({
      sessionId: 'session-1',
      parentId: clearMsg.id,
      message: {
        role: 'user',
        status: 'success',
        messageSnapshot: snap,
        data: { parts: [{ type: 'text', text: 'Fresh after clear' }] }
      }
    })
    expect(
      resolveTurnHandover(dbh.db, {
        sessionId: 'session-1',
        userMessageId: uAfterClear.id,
        agent,
        target: { kind: 'pi-durable', agentId: 'ag-pi-1', agentUpdatedAt: agent.updatedAt }
      })
    ).toEqual({ history: { kind: 'none' } })
  })

  it('resolves native_reuse, full, and delta transitions accurately along session history', () => {
    const snapPi1: MessageSnapshot = { id: 'ag-pi-1', name: 'Pi One', emoji: '🤖' }
    const snapCC: MessageSnapshot = { id: 'ag-cc', name: 'Claude Code', emoji: '🧠' }

    const hPi = contexts.activateContext(prepareDurableBranch('session-1').id, '1', {
      supersedeSession: false
    }).activated
    const u1 = messages.saveMessage({
      sessionId: 'session-1',
      contextId: hPi.id,
      message: {
        role: 'user',
        status: 'success',
        messageSnapshot: snapPi1,
        data: { parts: [{ type: 'text', text: 'u1' }] }
      }
    })
    messages.bindInputContextTx(dbh.db, 'session-1', u1.id, hPi.id)
    const a1 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: u1.id,
      contextId: hPi.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: snapPi1,
        data: { parts: [{ type: 'text', text: 'a1', state: 'done' }] }
      }
    })

    // Same backend, different agent -> native_reuse with zero history injection.
    const piTwo = agentService.getAgent('ag-pi-2')!
    const uPiTwo = messages.saveMessage({
      sessionId: 'session-1',
      parentId: a1.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'ask pi2' }] } }
    })
    expect(
      resolveTurnHandover(dbh.db, {
        sessionId: 'session-1',
        userMessageId: uPiTwo.id,
        agent: piTwo,
        target: { kind: 'pi-durable', agentId: piTwo.id, agentUpdatedAt: piTwo.updatedAt },
        admittedContextId: hPi.id
      })
    ).toEqual({
      history: { kind: 'none' },
      handoff: {
        mode: 'native_reuse',
        fromAgent: { id: 'ag-pi-1', name: 'Pi One', type: 'pi-durable', emoji: '🤖' },
        toAgent: { id: 'ag-pi-2', name: 'Pi Two', type: 'pi-durable', emoji: '🚀' }
      }
    })

    // Cross-backend switch to Claude Code -> full history + full handoff.
    const ccAgent = agentService.getAgent('ag-cc')!
    const hCC = prepareClaudeBranch('session-1', '/tmp/cc', undefined, a1.id)
    const uCross = messages.saveMessage({
      sessionId: 'session-1',
      parentId: a1.id,
      message: {
        role: 'user',
        status: 'success',
        messageSnapshot: snapCC,
        data: { parts: [{ type: 'text', text: 'to cc' }] }
      }
    })
    expect(
      resolveTurnHandover(dbh.db, {
        sessionId: 'session-1',
        userMessageId: uCross.id,
        agent: ccAgent,
        target: {
          kind: 'claude-code',
          agentId: ccAgent.id,
          agentUpdatedAt: ccAgent.updatedAt,
          claudeConfigDir: '/tmp/cc'
        },
        admittedContextId: hCC.id
      })
    ).toEqual({
      history: { kind: 'full', cutoffMessageId: a1.id, maxTokens: DEFAULT_HANDOFF_MAX_TOKENS },
      handoff: {
        mode: 'full',
        fromAgent: { id: 'ag-pi-1', name: 'Pi One', type: 'pi-durable', emoji: '🤖' },
        toAgent: { id: 'ag-cc', name: 'Claude Code', type: 'claude-code', emoji: '🧠' }
      }
    })

    // Commit Claude turn and switch back to Pi One -> delta (2 messages).
    contexts.activateContext(hCC.id, hCC.nativeThreadId!, { supersedeSession: false })
    messages.bindInputContextTx(dbh.db, 'session-1', uCross.id, hCC.id)
    const aCross = messages.saveMessage({
      sessionId: 'session-1',
      parentId: uCross.id,
      contextId: hCC.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: snapCC,
        data: { parts: [{ type: 'text', text: 'cc reply', state: 'done' }] }
      }
    })
    const piOne = agentService.getAgent('ag-pi-1')!
    const uBack = messages.saveMessage({
      sessionId: 'session-1',
      parentId: aCross.id,
      message: {
        role: 'user',
        status: 'success',
        messageSnapshot: snapPi1,
        data: { parts: [{ type: 'text', text: 'back' }] }
      }
    })
    expect(
      resolveTurnHandover(dbh.db, {
        sessionId: 'session-1',
        userMessageId: uBack.id,
        agent: piOne,
        target: { kind: 'pi-durable', agentId: piOne.id, agentUpdatedAt: piOne.updatedAt },
        admittedContextId: hPi.id
      })
    ).toEqual({
      history: {
        kind: 'delta',
        afterMessageId: a1.id,
        deltaMessageCount: 2,
        maxTokens: DEFAULT_HANDOFF_MAX_TOKENS
      },
      handoff: {
        mode: 'delta',
        fromAgent: { id: 'ag-cc', name: 'Claude Code', type: 'claude-code', emoji: '🧠' },
        toAgent: { id: 'ag-pi-1', name: 'Pi One', type: 'pi-durable', emoji: '🤖' },
        deltaMessageCount: 2
      }
    })
  })

  it('distinguishes a healthy native edit fork from a rebuilt missing edit fork', () => {
    const snapPi1: MessageSnapshot = { id: 'ag-pi-1', name: 'Pi One', emoji: '🤖' }
    const piOne = agentService.getAgent('ag-pi-1')!

    const h1 = contexts.activateContext(prepareDurableBranch('session-1').id, '1', {
      supersedeSession: false
    }).activated
    const u1 = messages.saveMessage({
      sessionId: 'session-1',
      contextId: h1.id,
      message: {
        role: 'user',
        status: 'success',
        messageSnapshot: snapPi1,
        data: { parts: [{ type: 'text', text: 'u1' }] }
      }
    })
    const a1 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: u1.id,
      contextId: h1.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: snapPi1,
        data: { parts: [{ type: 'text', text: 'a1', state: 'done' }] }
      }
    })
    const u2 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: a1.id,
      contextId: h1.id,
      message: {
        role: 'user',
        status: 'success',
        messageSnapshot: snapPi1,
        data: { parts: [{ type: 'text', text: 'u2' }] }
      }
    })
    messages.saveMessage({
      sessionId: 'session-1',
      parentId: u2.id,
      contextId: h1.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: snapPi1,
        data: { parts: [{ type: 'text', text: 'a2', state: 'done' }] }
      }
    })

    const forkCtxId = randomUUID()
    const editPlan = messages.readEditSnapshotTx(dbh.db, 'session-1', u2.id).plan
    const { editedUser, h2 } = dbh.db.transaction((tx) => {
      messages.replaceEditBranchTx(tx, 'session-1', editPlan)
      const userRow = messages.saveMessage(
        {
          sessionId: 'session-1',
          parentId: a1.id,
          message: {
            role: 'user',
            status: 'success',
            messageSnapshot: snapPi1,
            data: { parts: [{ type: 'text', text: 'edited u2' }] }
          }
        },
        { db: tx }
      )
      const replyRow = messages.saveMessage(
        {
          sessionId: 'session-1',
          parentId: userRow.id,
          message: { role: 'assistant', status: 'pending', messageSnapshot: snapPi1, data: { parts: [] } }
        },
        { db: tx }
      )
      const reserved = reserveDurableBranchTx(tx, 'session-1', userRow.id, '2', forkCtxId)
      messages.stampMessageContextTx(tx, 'session-1', [userRow.id, replyRow.id], reserved.id)
      contexts.activateContextTx(tx, reserved.id, '2', { supersedeSession: false })
      return { editedUser: userRow, h2: reserved }
    })

    // Healthy native fork -> zero history injection and zero handoff divider.
    expect(
      resolveTurnHandover(dbh.db, {
        sessionId: 'session-1',
        userMessageId: editedUser.id,
        agent: piOne,
        target: { kind: 'pi-durable', agentId: piOne.id, agentUpdatedAt: piOne.updatedAt },
        admittedContextId: h2.id
      })
    ).toEqual({ history: { kind: 'none' } })

    // If native fork h2 is missing and rebuilt to fresh context h3, emit full history + full handoff divider.
    const h3 = prepareDurableBranch('session-1', a1.id, h2.id)
    expect(h3.id).not.toBe(h2.id)
    expect(
      resolveTurnHandover(dbh.db, {
        sessionId: 'session-1',
        userMessageId: editedUser.id,
        agent: piOne,
        target: { kind: 'pi-durable', agentId: piOne.id, agentUpdatedAt: piOne.updatedAt },
        admittedContextId: h3.id
      })
    ).toEqual({
      history: { kind: 'full', cutoffMessageId: a1.id, maxTokens: DEFAULT_HANDOFF_MAX_TOKENS },
      handoff: {
        mode: 'full',
        fromAgent: { id: 'ag-pi-1', name: 'Pi One', type: 'pi-durable', emoji: '🤖' },
        toAgent: { id: 'ag-pi-1', name: 'Pi One', type: 'pi-durable', emoji: '🤖' }
      }
    })
  })

  it('sets a pending handoff cutoff for imported tool-only transcripts and stops replaying after delivery', async () => {
    const piOne = agentService.getAgent('ag-pi-1')!
    const rootId = dbh.db.transaction((tx) => ensureAgentSessionRootTx(tx, 'session-1'))
    const imported = messages.saveMessage({
      sessionId: 'session-1',
      parentId: rootId,
      message: {
        role: 'system',
        status: 'success',
        data: { parts: [{ type: 'text', text: '[Historical tool result: shell]\n\nbuild passed' }] }
      }
    })
    dbh.db
      .insert(appStateTable)
      .values({
        key: `conversation-import:message:session-1:${imported.id}`,
        value: { source: 'codex', sourceOrder: 0 }
      })
      .run()
    const u1 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: imported.id,
      message: {
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'continue' }] }
      }
    })
    const hPi = prepareDurableBranch('session-1', imported.id)
    expect(hPi.handoffStatus).toBe('pending')
    expect(hPi.handoffCutoffMessageId).toBe(imported.id)

    const handover = resolveTurnHandover(dbh.db, {
      sessionId: 'session-1',
      userMessageId: u1.id,
      agent: piOne,
      target: { kind: 'pi-durable', agentId: piOne.id, agentUpdatedAt: piOne.updatedAt },
      admittedContextId: hPi.id
    })
    expect(handover).toEqual({
      history: { kind: 'full', cutoffMessageId: imported.id, maxTokens: DEFAULT_HANDOFF_MAX_TOKENS }
    })
    expect(resolvePendingSeedDirective(dbh.db, hPi.id)).toEqual(handover.history)

    const serialized = await readHistoryForDirective('session-1', u1.id, handover.history)
    expect(serialized).toBeDefined()
    expect(JSON.stringify(serialized)).toContain('build passed')

    // Once activated / delivered, neither turn handover nor pending-seed lookup replays the imported transcript.
    contexts.activateContext(hPi.id, '1', { supersedeSession: false })
    expect(resolvePendingSeedDirective(dbh.db, hPi.id)).toEqual({ kind: 'none' })
    expect(
      resolveTurnHandover(dbh.db, {
        sessionId: 'session-1',
        userMessageId: u1.id,
        agent: piOne,
        target: { kind: 'pi-durable', agentId: piOne.id, agentUpdatedAt: piOne.updatedAt },
        admittedContextId: hPi.id
      })
    ).toEqual({ history: { kind: 'none' } })
  })

  it('preserves imported tool-only history when editing and resending the first Pi Durable continuation', async () => {
    const snapPi1: MessageSnapshot = { id: 'ag-pi-1', name: 'Pi One', emoji: '🤖' }
    const piOne = agentService.getAgent('ag-pi-1')!
    const rootId = dbh.db.transaction((tx) => ensureAgentSessionRootTx(tx, 'session-1'))
    const imported = messages.saveMessage({
      sessionId: 'session-1',
      parentId: rootId,
      message: {
        role: 'system',
        status: 'success',
        data: { parts: [{ type: 'text', text: '[Historical tool result: shell]\n\nbuild passed' }] }
      }
    })
    dbh.db
      .insert(appStateTable)
      .values({
        key: `conversation-import:message:session-1:${imported.id}`,
        value: { source: 'codex', sourceOrder: 0 }
      })
      .run()

    const h1 = contexts.activateContext(prepareDurableBranch('session-1', imported.id).id, '1', {
      supersedeSession: false
    }).activated
    const u1 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: imported.id,
      contextId: h1.id,
      message: {
        role: 'user',
        status: 'success',
        messageSnapshot: snapPi1,
        data: { parts: [{ type: 'text', text: 'initial continuation' }] }
      }
    })
    messages.saveMessage({
      sessionId: 'session-1',
      parentId: u1.id,
      contextId: h1.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: snapPi1,
        data: { parts: [{ type: 'text', text: 'first reply', state: 'done' }] }
      }
    })

    const editPlan = messages.readEditSnapshotTx(dbh.db, 'session-1', u1.id).plan
    const { editedUser, reserved } = dbh.db.transaction((tx) => {
      messages.replaceEditBranchTx(tx, 'session-1', editPlan)
      const userRow = messages.saveMessage(
        {
          sessionId: 'session-1',
          parentId: imported.id,
          message: {
            role: 'user',
            status: 'success',
            messageSnapshot: snapPi1,
            data: { parts: [{ type: 'text', text: 'edited continuation' }] }
          }
        },
        { db: tx }
      )
      const replyRow = messages.saveMessage(
        {
          sessionId: 'session-1',
          parentId: userRow.id,
          message: { role: 'assistant', status: 'pending', messageSnapshot: snapPi1, data: { parts: [] } }
        },
        { db: tx }
      )
      const fresh = reserveDurableBranchTx(tx, 'session-1', userRow.id, randomUUID())
      messages.stampMessageContextTx(tx, 'session-1', [userRow.id, replyRow.id], fresh.id)
      return { editedUser: userRow, reserved: fresh }
    })

    expect(reserved.handoffStatus).toBe('pending')
    expect(reserved.handoffCutoffMessageId).toBe(imported.id)
    const handover = resolveTurnHandover(dbh.db, {
      sessionId: 'session-1',
      userMessageId: editedUser.id,
      agent: piOne,
      target: { kind: 'pi-durable', agentId: piOne.id, agentUpdatedAt: piOne.updatedAt },
      admittedContextId: reserved.id
    })
    expect(handover).toEqual({
      history: { kind: 'full', cutoffMessageId: imported.id, maxTokens: DEFAULT_HANDOFF_MAX_TOKENS }
    })
    const serialized = await readHistoryForDirective('session-1', editedUser.id, handover.history)
    expect(JSON.stringify(serialized)).toContain('build passed')
  })

  it('stops imported tool-only history detection at a data-clear boundary', () => {
    const rootId = dbh.db.transaction((tx) => ensureAgentSessionRootTx(tx, 'session-1'))
    const imported = messages.saveMessage({
      sessionId: 'session-1',
      parentId: rootId,
      message: {
        role: 'system',
        status: 'success',
        data: { parts: [{ type: 'text', text: '[Historical tool result: shell]\n\npre-clear output' }] }
      }
    })
    dbh.db
      .insert(appStateTable)
      .values({
        key: `conversation-import:message:session-1:${imported.id}`,
        value: { source: 'codex', sourceOrder: 0 }
      })
      .run()
    expect(hasImportedToolHistoryTx(dbh.db, 'session-1', imported.id)).toBe(true)

    const clearMsg = messages.saveMessage({
      sessionId: 'session-1',
      parentId: imported.id,
      message: { role: 'system', status: 'success', data: { parts: [{ type: 'data-clear', data: {} }] } }
    })
    expect(hasImportedToolHistoryTx(dbh.db, 'session-1', clearMsg.id)).toBe(false)
    const freshAfterClear = prepareDurableBranch('session-1', clearMsg.id)
    expect(freshAfterClear.handoffStatus).toBe('none')
    expect(freshAfterClear.handoffCutoffMessageId).toBeNull()
  })
})
