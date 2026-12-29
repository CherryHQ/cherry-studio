import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CallRef } from '@cherrystudio/agent-runtime-pi-durable'
import { Emitter } from '@main/core/lifecycle'

const paAccessMock = vi.hoisted(() => ({
  resolveWorkerApprovalRoute: vi.fn(),
  recordUnavailableWorkerApproval: vi.fn()
}))

vi.mock('@main/ai/agentSession/paAccess', () => ({
  resolveWorkerApprovalRoute: paAccessMock.resolveWorkerApprovalRoute,
  recordUnavailableWorkerApproval: paAccessMock.recordUnavailableWorkerApproval
}))

import {
  clearWorkerApprovalFailures,
  coordinatorAccess,
  isWorkerApprovalStormTripped,
  MAX_WORKER_TURN_APPROVAL_FAILURES,
  WORKER_APPROVAL_STORM_BLOCK_REASON
} from '../piCoordinatorApproval'
import { createPiInteractionPorts, type PiApprovalContext } from '../piToolGate'
import { toolApprovalRegistry } from '../ToolApprovalRegistry'

describe('worker approval storm circuit breaker', () => {
  const sessionId = 'worker-session-1'
  const agentId = 'worker-agent-1'
  const contextId = 'ctx-1'
  let currentTurnRef = 'turn-1'
  let onTurnTerminalEmitter: Emitter<{ sessionId: string; assistantMessageId: string }>

  beforeEach(() => {
    currentTurnRef = 'turn-1'
    onTurnTerminalEmitter = new Emitter()
    clearWorkerApprovalFailures(sessionId)
    toolApprovalRegistry.clear('test-reset')
    paAccessMock.resolveWorkerApprovalRoute.mockReset()
    paAccessMock.recordUnavailableWorkerApproval.mockReset()
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getLiveAssistantMessageId: (id: string) => (id === sessionId ? currentTurnRef : undefined),
      onTurnTerminal: onTurnTerminalEmitter.event
    })
  })

  afterEach(() => {
    clearWorkerApprovalFailures(sessionId)
    toolApprovalRegistry.clear('test-reset')
    MockApplicationUtils.resetServices()
  })

  function createWorkerApprovalPorts() {
    const approval: PiApprovalContext = {
      sessionId,
      workspacePath: '/tmp/workspace',
      agentDataPath: '/tmp/agent-data',
      additionalReadOnlyRoots: [],
      getInteractionState: () => ({ currentTurn: 'headless', userResponse: 'unavailable' }),
      getPermissionMode: () => 'default',
      isDisabled: () => false
    }
    return createPiInteractionPorts({
      input: { agentId, sessionId, modelId: 'provider::model' },
      contextId,
      root: () => 'thread-1' as CallRef['thread'],
      approval,
      emit: vi.fn(),
      toolCallIdentity: async (call) => ({ toolCallId: `tc-${String(call.key)}` })
    })
  }

  function bashCall(key: string, command = 'echo hello') {
    return {
      thread: 'thread-1' as CallRef['thread'],
      key: key as CallRef['key'],
      tool: 'bash',
      args: { command },
      nested: false,
      signal: new AbortController().signal
    }
  }

  function makeRoute() {
    return {
      ownerSessionId: 'pa-session-1',
      rootDeliveryId: 'root-del-1',
      deliveryId: 'del-1',
      source: { workRef: 'work-1', workTitle: 'Task', agentName: 'Worker' }
    }
  }

  it('allows up to 3 denied worker approvals, short-circuits the 4th without registering, and resets on a new turnRef', async () => {
    paAccessMock.resolveWorkerApprovalRoute.mockImplementation(() => makeRoute())
    const { approvals } = createWorkerApprovalPorts()
    const origRegister = toolApprovalRegistry.register.bind(toolApprovalRegistry)
    const registerSpy = vi.spyOn(toolApprovalRegistry, 'register').mockImplementation((entry) => {
      const ok = origRegister(entry)
      if (ok) {
        queueMicrotask(() => {
          toolApprovalRegistry.dispatch(entry.approvalId, {
            approved: false,
            reason: 'Not allowed',
            reasonSource: 'user'
          })
        })
      }
      return ok
    })

    for (let i = 1; i <= MAX_WORKER_TURN_APPROVAL_FAILURES; i++) {
      const result = await approvals.authorize(
        bashCall(`deny-${i}`),
        async () => false,
        async (fn) => fn()
      )
      expect(result).toEqual({ kind: 'denied', feedback: 'Not allowed' })
    }
    expect(registerSpy).toHaveBeenCalledTimes(MAX_WORKER_TURN_APPROVAL_FAILURES)
    expect(isWorkerApprovalStormTripped({ sessionId, turnRef: 'turn-1' })).toBe(true)

    // 4th approval-requiring call short-circuits immediately without registering another approval.
    const blocked = await approvals.authorize(
      bashCall('deny-4'),
      async () => false,
      async (fn) => fn()
    )
    expect(blocked).toEqual({ kind: 'block', reason: WORKER_APPROVAL_STORM_BLOCK_REASON })
    expect(registerSpy).toHaveBeenCalledTimes(MAX_WORKER_TURN_APPROVAL_FAILURES)
    expect(toolApprovalRegistry.size()).toBe(0)

    // Non-approval-gated tools remain allowed even while the storm breaker is tripped.
    const safeResult = await approvals.authorize(
      {
        thread: 'thread-1' as CallRef['thread'],
        key: 'safe-1' as CallRef['key'],
        tool: 'get_goal',
        args: {},
        nested: false,
        signal: new AbortController().signal
      },
      async () => false,
      async (fn) => fn()
    )
    expect(safeResult).toEqual({ kind: 'granted' })

    // A new turnRef starts with a clean slate and registers a new approval.
    currentTurnRef = 'turn-2'
    expect(isWorkerApprovalStormTripped({ sessionId, turnRef: 'turn-2' })).toBe(false)
    const nextTurnResult = await approvals.authorize(
      bashCall('new-turn-1'),
      async () => false,
      async (fn) => fn()
    )
    expect(nextTurnResult).toEqual({ kind: 'denied', feedback: 'Not allowed' })
    expect(registerSpy).toHaveBeenCalledTimes(MAX_WORKER_TURN_APPROVAL_FAILURES + 1)
    registerSpy.mockRestore()
  })

  it('short-circuits on the 4th unavailable worker approval and clears state when onTurnTerminal fires', async () => {
    paAccessMock.resolveWorkerApprovalRoute.mockReturnValue(undefined)
    paAccessMock.recordUnavailableWorkerApproval.mockReturnValue(true)
    const { approvals } = createWorkerApprovalPorts()

    for (let i = 1; i <= MAX_WORKER_TURN_APPROVAL_FAILURES; i++) {
      const result = await approvals.authorize(
        bashCall(`unavail-${i}`),
        async () => false,
        async (fn) => fn()
      )
      expect(result.kind).toBe('block')
      expect(result.kind === 'block' && result.reason).not.toBe(WORKER_APPROVAL_STORM_BLOCK_REASON)
    }
    expect(paAccessMock.recordUnavailableWorkerApproval).toHaveBeenCalledTimes(MAX_WORKER_TURN_APPROVAL_FAILURES)
    expect(isWorkerApprovalStormTripped({ sessionId, turnRef: 'turn-1' })).toBe(true)

    const fourth = await approvals.authorize(
      bashCall('unavail-4'),
      async () => false,
      async (fn) => fn()
    )
    expect(fourth).toEqual({ kind: 'block', reason: WORKER_APPROVAL_STORM_BLOCK_REASON })
    expect(paAccessMock.recordUnavailableWorkerApproval).toHaveBeenCalledTimes(MAX_WORKER_TURN_APPROVAL_FAILURES)

    // Turn terminal event cleans up the tripped entry for that turn.
    onTurnTerminalEmitter.fire({ sessionId, assistantMessageId: 'turn-1' })
    expect(isWorkerApprovalStormTripped({ sessionId, turnRef: 'turn-1' })).toBe(false)
  })

  it('does not trip PA worker storm breaker for unrelated ordinary headless channel turns', async () => {
    paAccessMock.resolveWorkerApprovalRoute.mockReturnValue(undefined)
    paAccessMock.recordUnavailableWorkerApproval.mockReturnValue(false)
    const { approvals } = createWorkerApprovalPorts()

    for (let i = 1; i <= MAX_WORKER_TURN_APPROVAL_FAILURES + 2; i++) {
      const result = await approvals.authorize(
        bashCall(`ordinary-channel-${i}`),
        async () => false,
        async (fn) => fn()
      )
      expect(result.kind).toBe('block')
      expect(result.kind === 'block' && result.reason).not.toBe(WORKER_APPROVAL_STORM_BLOCK_REASON)
    }
    expect(isWorkerApprovalStormTripped({ sessionId, turnRef: 'turn-1' })).toBe(false)
  })

  it('auto-approves mcp__workspace__steer_work for a root coordinator turn', () => {
    const ctx: PiApprovalContext = {
      sessionId: 'pa-coord',
      workspacePath: '/tmp/workspace',
      agentDataPath: '/tmp/agent-data',
      additionalReadOnlyRoots: [],
      getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      getPermissionMode: () => 'default',
      isDisabled: () => false,
      coordinatorTools: new Set(['mcp__workspace__steer_work'])
    }
    expect(
      coordinatorAccess(
        ctx,
        { tool: 'mcp__workspace__steer_work', nested: false },
        {},
        { currentTurn: 'interactive', userResponse: 'stream' },
        false
      )
    ).toEqual({ enabled: true, approval: 'auto' })
    expect(
      coordinatorAccess(
        ctx,
        { tool: 'mcp__workspace__steer_work', nested: true },
        {},
        { currentTurn: 'interactive', userResponse: 'stream' },
        false
      )
    ).toEqual({ enabled: false, approval: 'prompt' })
  })
})
