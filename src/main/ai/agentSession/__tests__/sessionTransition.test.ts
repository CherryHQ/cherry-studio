import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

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
import { agentSessionService } from '@data/services/AgentSessionService'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { prepareDurableBranch, reserveDurableBranchTx } from '@main/ai/runtime/piDurable/durableContext'
import { BaseService } from '@main/core/lifecycle/BaseService'
import type { MessageSnapshot } from '@shared/data/types/message'

import { DEFAULT_HANDOFF_MAX_TOKENS, readSessionHistory } from '../sessionHistory'
import { previewSessionTransition, resolveTargetAgentRuntime, resolveTurnHandover } from '../sessionTransition'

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
      history: { kind: 'full', maxTokens: DEFAULT_HANDOFF_MAX_TOKENS },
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

  it.each([
    { fromAgent: 'ag-pi-1', kind: 'none' },
    { fromAgent: 'ag-pi-2', kind: 'native_reuse' }
  ])('previews a long conversation without reading its archived tool results ($kind)', async ({ fromAgent, kind }) => {
    const context = contexts.activateContext(prepareDurableBranch('session-1').id, '1', {
      supersedeSession: false
    }).activated
    const messageSnapshot = { id: fromAgent, name: 'Pi' }
    const user = messages.saveMessage({
      sessionId: 'session-1',
      contextId: context.id,
      message: { role: 'user', status: 'success', messageSnapshot, data: { parts: [{ type: 'text', text: 'u' }] } }
    })
    messages.bindInputContextTx(dbh.db, 'session-1', user.id, context.id)
    const reply = messages.saveMessage({
      sessionId: 'session-1',
      parentId: user.id,
      contextId: context.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot,
        data: {
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'bash',
              toolCallId: 'call-1',
              state: 'output-available',
              input: { command: 'cat big.log' },
              output: { content: [{ type: 'text', text: 'x'.repeat(200_000) }] }
            }
          ]
        }
      }
    })
    const { data } = messages.getSessionMessage('session-1', reply.id, { deferToolOutputs: true })
    expect(JSON.stringify(data).length).toBeLessThan(10_000)

    const prepare = vi.spyOn(dbh.sqlite, 'prepare')
    try {
      expect((await previewSessionTransition('session-1')).kind).toBe(kind)
      expect(prepare.mock.calls.filter(([query]) => query.includes('agent_session_tool_output'))).toEqual([])
    } finally {
      prepare.mockRestore()
    }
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
      history: { kind: 'full', maxTokens: DEFAULT_HANDOFF_MAX_TOKENS },
      handoff: {
        mode: 'full',
        fromAgent: { id: 'ag-pi-1', name: 'Pi One', type: 'pi-durable', emoji: '🤖' },
        toAgent: { id: 'ag-pi-1', name: 'Pi One', type: 'pi-durable', emoji: '🤖' }
      }
    })
  })

  it('preserves full history fallback for imported tool-only transcripts with no user or assistant rows', async () => {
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
    const hPi = contexts.activateContext(prepareDurableBranch('session-1', imported.id).id, '1', {
      supersedeSession: false
    }).activated

    expect(
      resolveTurnHandover(dbh.db, {
        sessionId: 'session-1',
        userMessageId: u1.id,
        agent: piOne,
        target: { kind: 'pi-durable', agentId: piOne.id, agentUpdatedAt: piOne.updatedAt },
        admittedContextId: hPi.id
      })
    ).toEqual({
      history: { kind: 'full', maxTokens: DEFAULT_HANDOFF_MAX_TOKENS }
    })

    const serialized = await readSessionHistory('session-1', u1.id, hPi.id)
    expect(serialized).toBeDefined()
    expect(JSON.stringify(serialized)).toContain('build passed')
  })

  it('retires prior backend on cross-backend manual /compact only on the compacted branch while preserving sibling branches and ignoring auto compaction (AC1)', async () => {
    const piOne = agentService.getAgent('ag-pi-1')!
    const rootId = dbh.db.transaction((tx) => ensureAgentSessionRootTx(tx, 'session-1'))

    // Turn 1 on Pi (A)
    const hPi = contexts.activateContext(prepareDurableBranch('session-1', rootId).id, 'pi-1', {
      supersedeSession: false
    }).activated
    const u1 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: rootId,
      contextId: hPi.id,
      message: {
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Original goal on Pi' }] }
      }
    })
    const a1 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: u1.id,
      contextId: hPi.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: { id: 'ag-pi-1', name: 'Pi One', emoji: '🤖' },
        data: { parts: [{ type: 'text', text: 'Pi initial analysis' }] }
      }
    })

    // Branch 1: Switch to Claude (B), run turns, then manual /compact on B.
    const claudePending = prepareClaudeBranch('session-1', a1.id)
    const hClaude = contexts.activateContext(claudePending.id, claudePending.nativeThreadId!, {
      supersedeSession: false
    }).activated
    const u2 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: a1.id,
      contextId: hClaude.id,
      message: {
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Claude verbose work' }] }
      }
    })
    const a2 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: u2.id,
      contextId: hClaude.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: { id: 'ag-cc', name: 'Claude Code' },
        data: { parts: [{ type: 'text', text: 'Claude verbose output' }] }
      }
    })
    const keptOnClaude = messages.saveMessage({
      sessionId: 'session-1',
      parentId: a2.id,
      contextId: hClaude.id,
      message: {
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Post-cut Claude check' }] }
      }
    })
    // Standalone manual compaction anchor committed by Claude (contextId: null, resolved via preceding message hClaude).
    const manualCompactAnchor = messages.saveMessage({
      sessionId: 'session-1',
      parentId: keptOnClaude.id,
      message: {
        role: 'system',
        status: 'success',
        data: {
          parts: [
            {
              type: 'data-compaction-anchor',
              data: {
                phase: 'agent-session',
                status: 'done',
                trigger: 'manual',
                summary: 'MANUAL_COMPACT_SUMMARY: settled auth architecture.',
                firstKeptMessageId: keptOnClaude.id
              }
            }
          ]
        }
      }
    })

    // Sibling Branch 2 off a1: Claude ran a turn WITHOUT manual /compact.
    const u2Sibling = messages.saveMessage({
      sessionId: 'session-1',
      parentId: a1.id,
      contextId: hClaude.id,
      message: {
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Sibling turn without compact' }] }
      }
    })
    const a2Sibling = messages.saveMessage({
      sessionId: 'session-1',
      parentId: u2Sibling.id,
      contextId: hClaude.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: { id: 'ag-cc', name: 'Claude Code' },
        data: { parts: [{ type: 'text', text: 'Sibling reply' }] }
      }
    })
    // Auto compaction on sibling branch must NOT retire Pi.
    const autoCompactAnchor = messages.saveMessage({
      sessionId: 'session-1',
      parentId: a2Sibling.id,
      message: {
        role: 'system',
        status: 'success',
        data: {
          parts: [
            {
              type: 'data-compaction-anchor',
              data: {
                phase: 'agent-session',
                status: 'done',
                trigger: 'auto',
                summary: 'AUTO_COMPACT_SUMMARY',
                firstKeptMessageId: a2Sibling.id
              }
            }
          ]
        }
      }
    })

    // Reassign session back to Pi One.
    agentSessionService.update('session-1', { agentId: piOne.id })

    // Branch 1 (manual /compact by Claude): both preview and resolveTurnHandover resolve create_fresh (`full`).
    const previewBranch1 = await previewSessionTransition('session-1', manualCompactAnchor.id)
    expect(previewBranch1).toMatchObject({ kind: 'full' })

    const backOnBranch1 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: manualCompactAnchor.id,
      message: {
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Continue on Pi after manual compact' }] }
      }
    })
    const handoverBranch1 = resolveTurnHandover(dbh.db, {
      sessionId: 'session-1',
      userMessageId: backOnBranch1.id,
      agent: piOne,
      target: { kind: 'pi-durable', agentId: piOne.id, agentUpdatedAt: piOne.updatedAt }
    })
    expect(handoverBranch1.history).toEqual({ kind: 'full', maxTokens: DEFAULT_HANDOFF_MAX_TOKENS })
    expect(handoverBranch1.handoff?.mode).toBe('full')

    // Fresh Pi context on Branch 1 folds Claude's verified compaction summary cleanly.
    const freshPi = prepareDurableBranch('session-1', manualCompactAnchor.id)
    expect(freshPi.id).not.toBe(hPi.id)
    const freshHistory = await readSessionHistory('session-1', backOnBranch1.id, freshPi.id)
    const freshText = freshHistory?.[0].type === 'text' ? freshHistory[0].text : ''
    expect(freshText).toContain('MANUAL_COMPACT_SUMMARY: settled auth architecture.')
    expect(freshText).toContain('Post-cut Claude check')
    expect(freshText).not.toContain('Original goal on Pi')

    // Sibling Branch 2 (only auto compaction, no manual /compact): Pi STILL resolves resume_with_delta!
    const previewBranch2 = await previewSessionTransition('session-1', autoCompactAnchor.id)
    expect(previewBranch2).toMatchObject({ kind: 'delta', deltaMessageCount: 2 })

    const backOnBranch2 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: autoCompactAnchor.id,
      message: {
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Continue on Pi sibling branch' }] }
      }
    })
    const handoverBranch2 = resolveTurnHandover(dbh.db, {
      sessionId: 'session-1',
      userMessageId: backOnBranch2.id,
      agent: piOne,
      target: { kind: 'pi-durable', agentId: piOne.id, agentUpdatedAt: piOne.updatedAt },
      admittedContextId: hPi.id
    })
    expect(handoverBranch2.history).toEqual({
      kind: 'delta',
      afterMessageId: a1.id,
      deltaMessageCount: 2,
      maxTokens: DEFAULT_HANDOFF_MAX_TOKENS
    })
    expect(handoverBranch2.handoff?.mode).toBe('delta')
  })

  it('does not retire a backend due to its own earlier manual /compact before switching to another agent', async () => {
    const piOne = agentService.getAgent('ag-pi-1')!
    const rootId = dbh.db.transaction((tx) => ensureAgentSessionRootTx(tx, 'session-1'))

    const hPi = contexts.activateContext(prepareDurableBranch('session-1', rootId).id, 'pi-1', {
      supersedeSession: false
    }).activated
    const u1 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: rootId,
      contextId: hPi.id,
      message: {
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Pi turn 1' }] }
      }
    })
    const a1 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: u1.id,
      contextId: hPi.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: { id: 'ag-pi-1', name: 'Pi One', emoji: '🤖' },
        data: { parts: [{ type: 'text', text: 'Pi answer 1' }] }
      }
    })
    // Manual /compact performed by Pi itself (standalone system anchor with contextId: null).
    const piOwnCompact = messages.saveMessage({
      sessionId: 'session-1',
      parentId: a1.id,
      message: {
        role: 'system',
        status: 'success',
        data: {
          parts: [
            {
              type: 'data-compaction-anchor',
              data: {
                phase: 'agent-session',
                status: 'done',
                trigger: 'manual',
                summary: 'PI_OWN_COMPACT',
                firstKeptMessageId: a1.id
              }
            }
          ]
        }
      }
    })
    const claudePending = prepareClaudeBranch('session-1', piOwnCompact.id)
    const hClaude = contexts.activateContext(claudePending.id, claudePending.nativeThreadId!, {
      supersedeSession: false
    }).activated
    const u2 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: piOwnCompact.id,
      contextId: hClaude.id,
      message: {
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Claude turn after Pi compact' }] }
      }
    })
    const a2 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: u2.id,
      contextId: hClaude.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: { id: 'ag-cc', name: 'Claude Code' },
        data: { parts: [{ type: 'text', text: 'Claude reply' }] }
      }
    })

    agentSessionService.update('session-1', { agentId: piOne.id })
    const preview = await previewSessionTransition('session-1', a2.id)
    expect(preview).toMatchObject({ kind: 'delta', deltaMessageCount: 2 })
  })

  it('retires latestContext in preview, handover, and allocation when another backend runs standalone /compact without a reply', async () => {
    const claude = agentService.getAgent('ag-cc')!
    const rootId = dbh.db.transaction((tx) => ensureAgentSessionRootTx(tx, 'session-1'))

    // 1. Pi runs Turn 1.
    const hPi = contexts.activateContext(prepareDurableBranch('session-1', rootId).id, 'pi-1', {
      supersedeSession: false
    }).activated
    const u1 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: rootId,
      contextId: hPi.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Pi turn 1' }] } }
    })
    const a1 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: u1.id,
      contextId: hPi.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: { id: 'ag-pi-1', name: 'Pi One', emoji: '🤖' },
        data: { parts: [{ type: 'text', text: 'Pi reply 1' }] }
      }
    })

    // 2. Switch to Claude and run Turn 2 (Claude is now the latest attributed backend on the branch).
    // Resolve the exact Claude configDir that previewSessionTransition computes so preview AND both
    // allocations share identical runtime identity and only compaction retirement forces a fresh context.
    const claudeTarget = await resolveTargetAgentRuntime('session-1', claude)
    const claudeConfigDir = claudeTarget?.kind === 'claude-code' ? (claudeTarget.claudeConfigDir ?? '') : ''
    const claudePending = prepareClaudeBranch('session-1', claudeConfigDir, undefined, a1.id)
    const hClaude = contexts.activateContext(claudePending.id, claudePending.nativeThreadId!, {
      supersedeSession: false
    }).activated
    const u2 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: a1.id,
      contextId: hClaude.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Claude turn 2' }] } }
    })
    const a2 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: u2.id,
      contextId: hClaude.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: { id: 'ag-cc', name: 'Claude Code', emoji: '🧠' },
        data: { parts: [{ type: 'text', text: 'Claude reply 2' }] }
      }
    })

    // Positive controls: before Pi's standalone /compact, BOTH preview and allocation reuse hClaude.
    agentSessionService.update('session-1', { agentId: claude.id })
    expect(await previewSessionTransition('session-1', a2.id)).toEqual({ kind: 'none' })
    expect(prepareClaudeBranch('session-1', claudeConfigDir, undefined, a2.id).id).toBe(hClaude.id)

    // 3. Switch back to Pi and immediately invoke standalone /compact without sending a Pi reply.
    // The system compaction row has contextId = null and data.contextId = hPi.id, so Claude remains
    // the newest attributed row in `ordered` (latestRow) even though Pi retired Claude.
    const standalonePiCompact = messages.saveMessage({
      sessionId: 'session-1',
      parentId: a2.id,
      message: {
        role: 'system',
        status: 'success',
        data: {
          parts: [
            {
              type: 'data-compaction-anchor',
              data: {
                phase: 'agent-session',
                status: 'done',
                trigger: 'manual',
                contextId: hPi.id,
                summary: 'PI_STANDALONE_SUMMARY',
                firstKeptMessageId: a1.id
              }
            }
          ]
        }
      }
    })

    // 4. Switch back to Claude: preview flips from 'none' to 'full', allocation creates a fresh pending context,
    // AND handover resolves 'full'.
    const preview = await previewSessionTransition('session-1', standalonePiCompact.id)
    expect(preview).toMatchObject({ kind: 'full' })

    const allocated = prepareClaudeBranch('session-1', claudeConfigDir, undefined, standalonePiCompact.id)
    expect(allocated.id).not.toBe(hClaude.id)
    expect(allocated.status).toBe('pending')

    const u3 = messages.saveMessage({
      sessionId: 'session-1',
      parentId: standalonePiCompact.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Claude after Pi compact' }] } }
    })
    const handover = resolveTurnHandover(dbh.db, {
      sessionId: 'session-1',
      userMessageId: u3.id,
      agent: claude,
      target: {
        kind: 'claude-code',
        agentId: claude.id,
        agentUpdatedAt: claude.updatedAt,
        claudeConfigDir: claudeConfigDir || null
      },
      admittedContextId: allocated.id
    })
    expect(handover.history).toEqual({ kind: 'full', maxTokens: DEFAULT_HANDOFF_MAX_TOKENS })
    expect(handover.handoff?.mode).toBe('full')
  })
})
