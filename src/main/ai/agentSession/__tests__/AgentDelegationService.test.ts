import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { KeyedMutex } from '@shared/utils/async'

import { AgentDelegationService } from '../AgentDelegationService'
import { recoverSessionDeliveries } from '../recoverSessionDeliveries'

describe('delegation ownership and terminal results', () => {
  const dbh = setupTestDatabase()
  let service: AgentDelegationService
  let owner: string
  let other: string
  let workspaceId: string
  let liveTurn: string | undefined
  let running: ReturnType<typeof messages.createSessionWithDelivery> | undefined
  let stopped = false

  function create(
    overrides: Partial<
      Pick<Parameters<typeof messages.createSessionWithDelivery>[0], 'localModel' | 'reasoningEffort'>
    > = {}
  ) {
    return messages.createSessionWithDelivery({
      senderAgentId: 'caller',
      senderSessionId: owner,
      targetAgentId: 'target',
      sessionName: 'Delegated',
      workspace: { type: 'user', workspaceId },
      content: 'Task',
      delegation: true,
      ...overrides
    })
  }
  function start(task: ReturnType<typeof create>, status: 'pending' | 'success' = 'pending') {
    const assistant = messages.saveMessage({
      sessionId: task.session.id,
      message: { role: 'assistant', status, data: { parts: [{ type: 'text', text: 'Partial work retained' }] } }
    })
    messages.transitionSessionDelivery(task.session.id, task.message.id, 'delivering', {
      expected: ['accepted'],
      turnRef: assistant.id
    })
    liveTurn = assistant.id
    running = task
    return assistant.id
  }
  beforeEach(() => {
    BaseService.resetInstances()
    service = new AgentDelegationService()
    liveTurn = undefined
    running = undefined
    stopped = false
    const lock = new KeyedMutex()
    MockApplicationUtils.setService('AgentSessionDeliveryService', { kick: () => {}, isWriteQuiesced: false })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getLiveAssistantMessageId: () => liveTurn,
      respondToolApproval: (id: string, decision: { approved: boolean }) =>
        toolApprovalRegistry.dispatch(id, decision)
          ? ({ ok: true } as const)
          : ({ ok: false, reason: 'undelivered' } as const)
    })
    MockApplicationUtils.setService('AiStreamManager', {
      isWriteQuiesced: false,
      abortAndDrain: (topic: string, _reason: string, before: () => void) =>
        lock.runExclusive(topic, async () => {
          before()
          stopped = true
          if (!running || !liveTurn) return
          toolApprovalRegistry.abort(running.session.id)
          messages.saveMessage({
            sessionId: running.session.id,
            message: {
              id: liveTurn,
              role: 'assistant',
              status: 'paused',
              data: { parts: [{ type: 'text', text: 'Partial work retained' }] }
            }
          })
          messages.finalizeSessionDelivery({
            requestSessionId: running.session.id,
            requestMessageId: running.message.id,
            assistantMessageId: liveTurn,
            outcome: 'interrupted'
          })
          liveTurn = undefined
        })
    })
    dbh.db
      .insert(agentTable)
      .values([
        { id: 'caller', type: 'claude-code', name: 'Caller', instructions: '', orderKey: 'a' },
        {
          id: 'target',
          type: 'local',
          name: 'Codex',
          instructions: '',
          orderKey: 'b'
        }
      ])
      .run()
    agentProviderService.setBindingTx(dbh.db, 'target', { enabled: true, presetId: 'codex' })
    workspaceId = agentWorkspaceService.findOrCreateByPath('/tmp/delegation-control-test').id
    const workspace = { type: 'user' as const, workspaceId }
    owner = agentSessionService.create({ agentId: 'caller', name: 'Owner', workspace }).id
    other = agentSessionService.create({ agentId: 'caller', name: 'Other', workspace }).id
  })
  afterEach(() => {
    toolApprovalRegistry.clear()
    MockApplicationUtils.resetServices()
    BaseService.resetInstances()
  })

  it('cancels queued work once without stopping another turn in the target session', async () => {
    const task = create()
    liveTurn = 'unrelated-turn'
    await service.cancel(owner, task.message.id)
    await service.cancel(owner, task.message.id)
    expect(stopped).toBe(false)
    expect(liveTurn).toBe('unrelated-turn')
    expect(service.read(owner, task.message.id)).toMatchObject({
      terminal: true,
      delivery: { error: { code: 'CANCELLED' } }
    })
    expect(
      messages
        .listSessionDeliveries({ sessionId: owner, requestId: task.message.id })
        .filter((m) => m.delivery?.inReplyTo)
    ).toHaveLength(1)
  })

  it('stops only the owned running turn, retaining partial output in one result', async () => {
    const task = create()
    start(task)
    await Promise.all([service.cancel(owner, task.message.id), service.cancel(owner, task.message.id)])
    expect(stopped).toBe(true)
    expect(service.read(owner, task.message.id)).toMatchObject({
      terminal: true,
      delivery: { outcome: 'interrupted', error: { code: 'CANCELLED' } }
    })
    const results = messages
      .listSessionDeliveries({ sessionId: owner, requestId: task.message.id })
      .filter((m) => m.delivery?.inReplyTo)
    expect(results).toHaveLength(1)
    expect(JSON.stringify(results[0].data)).toContain('Partial work retained')
    expect(results[0].delivery?.error?.code).toBe('CANCELLED')
  })

  it('does not cancel a newer execution when the recorded turn no longer owns the runtime', async () => {
    const task = create()
    start(task)
    liveTurn = 'later-user-turn'
    await service.cancel(owner, task.message.id)
    expect(stopped).toBe(false)
    expect(liveTurn).toBe('later-user-turn')
  })

  it('rejects another origin and never exposes or answers an unrelated approval', async () => {
    const task = create()
    start(task)
    let resolved: boolean | undefined
    toolApprovalRegistry.register({
      approvalId: 'approval',
      sessionId: task.session.id,
      toolCallId: 'tool',
      toolName: 'Bash',
      originalInput: { command: 'pwd' },
      resolve: (decision) => {
        resolved = decision.approved
      }
    })
    expect(() => service.read(other, task.message.id)).toThrow()
    await expect(service.cancel(other, task.message.id)).rejects.toThrow()
    expect(service.respond(owner, task.message.id, 'different-approval', { approved: true })).toBe(false)
    expect(resolved).toBeUndefined()
    expect(service.read(owner, task.message.id).approvals[0]).toMatchObject({
      approvalId: 'approval',
      input: { command: 'pwd' }
    })
    expect(service.respond(owner, task.message.id, 'approval', { approved: false })).toBe(true)
    expect(resolved).toBe(false)
    expect(service.read(owner, task.message.id).approvals).toEqual([])
  })

  it('reports a timeout as failure rather than successful or empty output', async () => {
    const task = create()
    start(task)
    await service.cancel(owner, task.message.id, 'TIMEOUT')
    expect(service.read(owner, task.message.id).delivery).toMatchObject({
      outcome: 'failed',
      error: { code: 'TIMEOUT' }
    })
    const result = messages
      .listSessionDeliveries({ sessionId: owner, requestId: task.message.id })
      .find((m) => m.delivery?.inReplyTo)
    expect(result?.delivery).toMatchObject({ outcome: 'failed', error: { code: 'TIMEOUT' } })
    expect(JSON.stringify(result?.data)).toContain('Partial work retained')
  })

  it('reconciles interrupted work without replay and without duplicate results after another restart', () => {
    const task = create()
    start(task)
    recoverSessionDeliveries()
    recoverSessionDeliveries()
    expect(service.read(owner, task.message.id).delivery.outcome).toBe('interrupted')
    expect(
      messages
        .listSessionDeliveries({ sessionId: owner, requestId: task.message.id })
        .filter((m) => m.delivery?.inReplyTo)
    ).toHaveLength(1)
  })

  it('cancels outstanding owned tasks before deleting the origin', async () => {
    const task = create()
    start(task)
    await service.cancelOwnedBy([owner])
    expect(stopped).toBe(true)
    expect(service.read(owner, task.message.id).delivery.error?.code).toBe('CALLER_SESSION_DELETED')
  })
  it('cancels work when the configured target is disabled', async () => {
    const task = create()
    start(task)
    await service._doInit()
    try {
      agentService.updateAgent('target', {
        localRuntime: { enabled: false }
      })
      await vi.waitFor(() => expect(service.read(owner, task.message.id).terminal).toBe(true))
      expect(stopped).toBe(true)
      expect(service.read(owner, task.message.id).delivery.error?.code).toBe('TARGET_UNAVAILABLE')
    } finally {
      await service._doStop()
    }
  })

  it('routes subagent approvals to main agent first, supports approve/deny/ask_user, and escalates when settled', async () => {
    const task = create()
    start(task)
    const acceptSpy = vi.fn((input: { receiverSessionId: string; approvalReview?: unknown; content?: string }) =>
      messages.acceptSessionDelivery({
        delegation: true,
        senderAgentId: 'target',
        senderSessionId: task.session.id,
        receiverSessionId: input.receiverSessionId,
        approvalReview: input.approvalReview as never,
        content: input.content ?? 'Review'
      })
    )
    MockApplicationUtils.setService('AgentSessionDeliveryService', {
      kick: () => {},
      isWriteQuiesced: false,
      accept: acceptSpy
    })
    await service._doInit()
    try {
      const decisions: Array<{ approved: boolean; reason?: string }> = []
      toolApprovalRegistry.register({
        approvalId: 'app-approve',
        sessionId: task.session.id,
        toolCallId: 'tool-1',
        toolName: 'Bash',
        originalInput: { command: 'ls' },
        resolve: (d) => decisions.push(d)
      })
      expect(acceptSpy).toHaveBeenCalledTimes(1)
      expect(service.read(owner, task.message.id)).toMatchObject({
        approvals: [],
        reviewingApprovals: [{ approvalId: 'app-approve', toolName: 'Bash' }]
      })
      expect(service.arbitrate(owner, task.message.id, 'app-approve', 'approve')).toEqual({
        ok: true,
        decision: 'approved'
      })
      expect(decisions[0]).toMatchObject({ approved: true })
      expect(service.read(owner, task.message.id).reviewingApprovals).toBeUndefined()

      toolApprovalRegistry.register({
        approvalId: 'app-escalate',
        sessionId: task.session.id,
        toolCallId: 'tool-2',
        toolName: 'Bash',
        originalInput: { command: 'rm -rf tmp' },
        resolve: (d) => decisions.push(d)
      })
      expect(service.read(owner, task.message.id).approvals).toEqual([])
      expect(service.arbitrate(owner, task.message.id, 'app-escalate', 'ask_user')).toEqual({
        ok: true,
        decision: 'escalated'
      })
      expect(service.read(owner, task.message.id).approvals).toMatchObject([
        { approvalId: 'app-escalate', toolName: 'Bash' }
      ])
      expect(service.respond(owner, task.message.id, 'app-escalate', { approved: false, reason: 'No' })).toBe(true)
      expect(decisions[1]).toMatchObject({ approved: false, reason: 'No' })

      toolApprovalRegistry.register({
        approvalId: 'app-settled-fallback',
        sessionId: task.session.id,
        toolCallId: 'tool-3',
        toolName: 'Write',
        originalInput: { path: 'a.txt' },
        resolve: () => {}
      })
      expect(service.read(owner, task.message.id).approvals).toEqual([])
      service.onApprovalReviewSettled('app-settled-fallback')
      expect(service.read(owner, task.message.id).approvals).toMatchObject([
        { approvalId: 'app-settled-fallback', toolName: 'Write' }
      ])
    } finally {
      await service._doStop()
    }
  })

  it('lists delegated child requests for an origin session and skips replies or unknown sessions', () => {
    expect(service.list('missing-session')).toEqual([])
    const task = create({
      localModel: { kind: 'native', modelId: 'gemini-3-flash' }
    })
    const assistantId = start(task, 'success')
    messages.finalizeSessionDelivery({
      requestSessionId: task.session.id,
      requestMessageId: task.message.id,
      assistantMessageId: assistantId,
      outcome: 'success'
    })

    const items = service.list(owner)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      requestId: task.message.id,
      originSessionId: owner,
      targetSessionId: task.session.id,
      agentId: 'target',
      agentName: 'Codex',
      sessionName: 'Delegated',
      taskTitle: 'Delegated',
      localModel: { kind: 'native', modelId: 'gemini-3-flash' },
      activity: { kind: 'completed', detail: 'Partial work retained' }
    })
    expect(items[0].startedAt).toBeTruthy()
  })

  it('populates activeModelName from persisted localTurnUsage on cold sessions without session model overrides', () => {
    const task = create()
    const assistant = messages.saveMessage({
      sessionId: task.session.id,
      localTurnUsage: {
        nativeSessionId: 'native-1',
        model: 'cherry-gateway/cherryin:openai/gpt-6.1-sol',
        reportedAt: Date.now(),
        correlation: 'gateway',
        usage: { inputTokens: 3, outputTokens: 7, totalTokens: 10 }
      },
      message: {
        role: 'assistant',
        status: 'success',
        data: {
          parts: [{ type: 'text', text: 'MID_SWITCH_OK' }]
        }
      }
    })
    messages.transitionSessionDelivery(task.session.id, task.message.id, 'delivering', {
      expected: ['accepted'],
      turnRef: assistant.id
    })
    messages.finalizeSessionDelivery({
      requestSessionId: task.session.id,
      requestMessageId: task.message.id,
      assistantMessageId: assistant.id,
      outcome: 'success'
    })

    const snapshot = service.read(owner, task.message.id)
    expect(snapshot.activeModelName).toBe('cherry-gateway/cherryin:openai/gpt-6.1-sol')
    expect(snapshot.activity).toEqual({ kind: 'completed', detail: 'MID_SWITCH_OK' })

    const projectionSpy = vi.spyOn(agentProviderService, 'getProjection').mockImplementation((agentId) =>
      agentId === 'target'
        ? {
            presetId: 'codex-cli',
            enabled: true,
            providerId: 'cherryin',
            args: [],
            env: {},
            sourceModelViaGateway: true,
            sourceModelId: 'openai::gpt-5'
          }
        : undefined
    )
    try {
      const items = service.list(owner)
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        requestId: task.message.id,
        localModel: { kind: 'cherry', modelId: 'openai::gpt-5' },
        activeModelName: 'cherry-gateway/cherryin:openai/gpt-6.1-sol'
      })
    } finally {
      projectionSpy.mockRestore()
    }
  })

  it('falls back to configured subagent role when delegation sessionName matches agentName', () => {
    agentSessionService.update(owner, {
      subagentDelegation: {
        members: [{ agentId: 'target', role: '代码审查专家' }],
        defaultAgentId: 'target'
      }
    })
    const task = messages.createSessionWithDelivery({
      senderAgentId: 'caller',
      senderSessionId: owner,
      targetAgentId: 'target',
      sessionName: '',
      workspace: { type: 'user', workspaceId },
      content: 'Review diff',
      delegation: true
    })

    const snapshot = service.read(owner, task.message.id)
    expect(snapshot.taskTitle).toBe('代码审查专家')
  })

  it('falls back to target session name when delivery snapshot sessionName is empty', () => {
    agentSessionService.update(owner, {
      subagentDelegation: {
        members: [{ agentId: 'target', role: '代码审查专家' }],
        defaultAgentId: 'target'
      }
    })
    const task = messages.createSessionWithDelivery({
      senderAgentId: 'caller',
      senderSessionId: owner,
      targetAgentId: 'target',
      sessionName: '',
      workspace: { type: 'user', workspaceId },
      content: 'Please reply OK',
      delegation: true
    })

    agentSessionService.update(task.session.id, { name: '要求仅回复指定字符串' })

    expect(service.read(owner, task.message.id).taskTitle).toBe('要求仅回复指定字符串')
    expect(service.list(owner)[0]?.taskTitle).toBe('要求仅回复指定字符串')
  })

  it('skips parent arbitration for AskUserQuestion, oversized/unserializable inputs, and late responses after escalation', async () => {
    const task = create()
    start(task)
    const acceptSpy = vi.fn(() => {
      throw new Error('should not route')
    })
    const respondSpy = vi.fn((id: string, decision: { approved: boolean; reason?: string }) =>
      toolApprovalRegistry.dispatch(id, decision)
        ? ({ ok: true } as const)
        : ({ ok: false, reason: 'undelivered' } as const)
    )
    MockApplicationUtils.setService('AgentSessionDeliveryService', {
      kick: () => {},
      isWriteQuiesced: false,
      accept: acceptSpy
    })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getLiveAssistantMessageId: () => liveTurn,
      respondToolApproval: respondSpy
    })
    await service._doInit()
    try {
      toolApprovalRegistry.register({
        approvalId: 'app-question',
        sessionId: task.session.id,
        toolCallId: 'tool-q',
        toolName: 'AskUserQuestion',
        originalInput: { questions: [{ question: 'Color?', header: 'Choice', options: [], multiSelect: false }] },
        resolve: () => {}
      })
      toolApprovalRegistry.register({
        approvalId: 'app-oversized',
        sessionId: task.session.id,
        toolCallId: 'tool-big',
        toolName: 'Bash',
        originalInput: { command: 'x'.repeat(8500) },
        resolve: () => {}
      })
      expect(acceptSpy).not.toHaveBeenCalled()
      expect(service.read(owner, task.message.id).approvals.map((a) => a.approvalId)).toEqual([
        'app-question',
        'app-oversized'
      ])
      expect(service.arbitrate(owner, task.message.id, 'app-question', 'approve')).toEqual({
        ok: false,
        decision: 'denied'
      })
      expect(respondSpy).not.toHaveBeenCalled()

      // Escalated requests cannot be overridden by late parent approvals
      vi.useFakeTimers()
      const decisions: Array<{ approved: boolean }> = []
      MockApplicationUtils.setService('AgentSessionDeliveryService', {
        kick: () => {},
        isWriteQuiesced: false,
        accept: () =>
          messages.acceptSessionDelivery({
            delegation: true,
            senderAgentId: 'target',
            senderSessionId: task.session.id,
            receiverSessionId: owner,
            content: 'Review'
          })
      })
      toolApprovalRegistry.register({
        approvalId: 'app-timeout',
        sessionId: task.session.id,
        toolCallId: 'tool-t',
        toolName: 'Bash',
        originalInput: { command: 'echo ok' },
        resolve: (d) => decisions.push(d)
      })
      vi.advanceTimersByTime(45_001)
      vi.useRealTimers()
      expect(service.arbitrate(owner, task.message.id, 'app-timeout', 'approve')).toEqual({
        ok: false,
        decision: 'escalated'
      })
      expect(decisions).toEqual([])
      expect(service.respond(owner, task.message.id, 'app-timeout', { approved: true })).toBe(true)
      expect(decisions).toMatchObject([{ approved: true }])
    } finally {
      vi.useRealTimers()
      await service._doStop()
    }
  })

  it('ignores reverse completion replies and preserves delegation identity, round count across reviews, and terminal model snapshots', async () => {
    const task = create()
    const assistant = messages.saveMessage({
      sessionId: task.session.id,
      localTurnUsage: {
        nativeSessionId: 'n1',
        model: 'openai/gpt-6.1-sol',
        reportedAt: Date.now(),
        correlation: 'gateway',
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 }
      },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'DONE' }] } }
    })
    messages.transitionSessionDelivery(task.session.id, task.message.id, 'delivering', {
      expected: ['accepted'],
      turnRef: assistant.id
    })
    const reply = messages.finalizeSessionDelivery({
      requestSessionId: task.session.id,
      requestMessageId: task.message.id,
      assistantMessageId: assistant.id,
      outcome: 'success'
    })!
    expect(reply.delivery?.delegation).toBe(true)

    // Subsequent follow-up turn on child session with a different model does NOT overwrite completed task card model
    messages.saveMessage({
      sessionId: task.session.id,
      localTurnUsage: {
        nativeSessionId: 'n2',
        model: 'anthropic/claude-opus-4-6',
        reportedAt: Date.now(),
        correlation: 'gateway',
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 }
      },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'FOLLOW_UP' }] } }
    })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getLiveAssistantMessageId: () => undefined,
      getLocalSessionView: () => ({ info: { activeModel: { id: 'anthropic/claude-opus-4-6' } } })
    })
    const msgSpy = vi.spyOn(messages, 'getSessionMessage')
    try {
      expect(service.read(owner, task.message.id).activeModelName).toBe('openai/gpt-6.1-sol')
      const firstList = service.list(owner)
      expect(firstList[0].activeModelName).toBe('openai/gpt-6.1-sol')
      const callsAfterFirst = msgSpy.mock.calls.length
      const secondList = service.list(owner)
      expect(secondList[0].activeModelName).toBe('openai/gpt-6.1-sol')
      expect(msgSpy.mock.calls.length).toBe(callsAfterFirst)
    } finally {
      msgSpy.mockRestore()
    }

    // Interleaved approvalReview rows cannot bypass the 5-round delegation limit
    const reviewSession = agentSessionService.create({
      agentId: 'caller',
      name: 'Round Limit Check',
      workspace: { type: 'user', workspaceId }
    }).id
    for (let round = 0; round < 5; round += 1) {
      const childTask = messages.createSessionWithDelivery({
        senderAgentId: 'caller',
        senderSessionId: reviewSession,
        targetAgentId: 'target',
        sessionName: `Round ${round}`,
        workspace: { type: 'user', workspaceId },
        content: `Task ${round}`,
        delegation: true
      })
      const aId = messages.saveMessage({
        sessionId: childTask.session.id,
        message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'OK' }] } }
      }).id
      messages.transitionSessionDelivery(childTask.session.id, childTask.message.id, 'delivering', {
        expected: ['accepted'],
        turnRef: aId
      })
      messages.finalizeSessionDelivery({
        requestSessionId: childTask.session.id,
        requestMessageId: childTask.message.id,
        assistantMessageId: aId,
        outcome: 'success'
      })
      messages.acceptSessionDelivery({
        delegation: true,
        senderAgentId: 'target',
        senderSessionId: childTask.session.id,
        receiverSessionId: reviewSession,
        approvalReview: { requestId: childTask.message.id, approvalId: `rev-a-${round}`, toolName: 'Bash' },
        content: 'Review A'
      })
      messages.acceptSessionDelivery({
        delegation: true,
        senderAgentId: 'target',
        senderSessionId: childTask.session.id,
        receiverSessionId: reviewSession,
        approvalReview: { requestId: childTask.message.id, approvalId: `rev-b-${round}`, toolName: 'Bash' },
        content: 'Review B'
      })
    }
    expect(messages.countConsecutiveDelegationReplies(reviewSession)).toBe(5)

    // Early failure preserves delegation: true and cancelOwnedBy ignores reverse deliveries
    const earlyFail = create()
    const failReply = messages.failSessionDelivery(earlyFail.message, { code: 'CANCELLED', message: 'Cancelled' })
    expect(failReply?.delivery?.delegation).toBe(true)

    const reverseTask = create()
    messages.acceptSessionDelivery({
      delegation: true,
      senderAgentId: 'target',
      senderSessionId: reverseTask.session.id,
      receiverSessionId: owner,
      approvalReview: { requestId: reverseTask.message.id, approvalId: 'rev-1', toolName: 'Bash' },
      content: 'Review'
    })
    await service.cancelOwnedBy([reverseTask.session.id])
  })
})
