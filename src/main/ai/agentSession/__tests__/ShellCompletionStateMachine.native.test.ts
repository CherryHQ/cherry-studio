import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createTestTerminalService } from '@test-helpers/terminal'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AgentTaskNotificationService } from '@main/ai/agentSession/AgentTaskNotificationService'
import {
  formatShellTaskCompletionNotice,
  type ShellWakeupLaunchBinding,
  type ShellWakeupOwner
} from '@main/ai/agentSession/shellCompletion'
import { BaseService } from '@main/core/lifecycle'
import { terminalConversationId, type TerminalLaunch } from '@main/services/terminal/contracts'
import type { TerminalService } from '@main/services/terminal/TerminalService'

const bashLaunch = (cwd: string, script: string, deadlineAt?: number): TerminalLaunch => ({
  kind: 'pipe',
  shell: 'bash',
  file: '/bin/bash',
  args: ['--noprofile', '--norc', '-c', script],
  cwd,
  env: { PATH: '/usr/bin:/bin' },
  stdin: '',
  ...(deadlineAt !== undefined ? { deadlineAt } : {})
})

describe.skipIf(process.platform === 'win32')(
  'AgentTaskNotificationService shell wakeup state machine (AC3, AC4, AC6, AC7)',
  { tags: ['native/macos'] },
  () => {
    let tasks: AgentTaskNotificationService
    let service: TerminalService
    let dir: string
    const sessionId = terminalConversationId.parse('session-state-machine')
    const owner: ShellWakeupOwner = {
      sessionId,
      contextId: 'ctx-root-1',
      nativeThreadId: '1',
      replyId: 'reply-1'
    }

    beforeEach(async () => {
      BaseService.resetInstances()
      MockApplicationUtils.resetServices()
      dir = await mkdtemp(path.join(tmpdir(), 'shell-wakeup-sm-'))
      service = await createTestTerminalService()
      tasks = new AgentTaskNotificationService()
      await tasks._doInit()
    })

    afterEach(async () => {
      await tasks?._doStop()
      await service?._doStop()
      MockApplicationUtils.resetServices()
      await rm(dir, { recursive: true, force: true })
      vi.restoreAllMocks()
    })

    async function startWakeupTask(
      replayKey: string,
      script: string,
      options?: {
        publishReceipt?: boolean
        wakeup?: ShellWakeupLaunchBinding | null
        deadlineAt?: number
        thread?: string
      }
    ) {
      const thread = options?.thread ?? owner.nativeThreadId
      const lease = await service.attachRuntime({
        conversationId: sessionId,
        contextId: thread,
        bindingId: `bind-${thread}`
      })
      const wakeup =
        options?.wakeup === null
          ? undefined
          : (options?.wakeup ?? {
              ...owner,
              toolCallId: `tool-${replayKey}`
            })
      const receipt = await service.start({
        lease,
        replayKey,
        toolCallId: `tool-${replayKey}`,
        turnId: `turn-${replayKey}`,
        background: true,
        onReserved: (id) => tasks.trackShellTask(sessionId, id, `tool-${replayKey}`, wakeup),
        launch: bashLaunch(dir, script, options?.deadlineAt)
      })
      if (receipt.kind !== 'resource') throw new Error(`Expected resource receipt, got ${receipt.kind}`)
      const ref = { host: receipt.resource.host, id: receipt.resource.id }
      if (options?.publishReceipt !== false) tasks.publishShellReceipt(ref)
      return { lease, ref, resource: receipt.resource }
    }

    async function waitFinal(id: string) {
      await vi.waitFor(
        () => {
          const item = service.list(sessionId).find((entry) => entry.id === id)
          expect(item?.cleanup).toBe('confirmed')
        },
        { timeout: 5000 }
      )
      return service.list(sessionId).find((entry) => entry.id === id)!
    }

    it.each(['idle', 'active'])('keeps a %s claim valid when a sibling stops', async (route) => {
      const a = await startWakeupTask('a', 'printf A')
      await waitFinal(a.ref.id)
      const claim =
        route === 'idle'
          ? tasks.claimIdleShellWakeups(sessionId, owner)
          : tasks.claimActiveShellCompletions(sessionId, owner.nativeThreadId)
      const b = await startWakeupTask('b', '/bin/sleep 30')
      await service.mutate(
        b.ref,
        {
          kind: 'stop',
          id: b.ref.id,
          actor: { kind: 'agent', context: b.lease.context },
          controlRevision: b.resource.controlRevision,
          cancelRevision: b.resource.cancelRevision,
          reason: 'task_stop'
        },
        'stop-sibling'
      )
      await waitFinal(b.ref.id)
      expect(tasks.getShellWakeupState(sessionId, b.ref.id)).toBe('cancelled')
      expect(tasks.acknowledgeShellClaim(claim!.token)).toBe(true)
      expect(tasks.getShellWakeupState(sessionId, a.ref.id)).toBe('acknowledged')
    })

    it('shares the delivery budget across active failures and idle admission', async () => {
      const a = await startWakeupTask('budget', 'printf A')
      await waitFinal(a.ref.id)
      for (let i = 0; i < 2; i++) {
        const active = tasks.claimActiveShellCompletions(sessionId, owner.nativeThreadId)!
        expect(tasks.releaseActiveShellClaim(active.token)).toBe(true)
      }
      const busy = tasks.claimIdleShellWakeups(sessionId, owner)!
      tasks.releaseIdleShellClaimUnadmitted(busy.token)
      const idle = tasks.claimIdleShellWakeups(sessionId, owner)!
      expect(idle.attempt).toBe(3)
      expect(tasks.failIdleShellClaim(idle.token, { retryable: true }).status).toBe('exhausted')
    })

    it('signals new completions after a service restart', async () => {
      await tasks._doStop()
      await tasks._doInit()
      const ready = vi.fn()
      const sub = tasks.onShellCompletionReady(ready)
      const task = await startWakeupTask('restart', 'printf A')
      await waitFinal(task.ref.id)
      expect(ready).toHaveBeenCalledWith(owner)
      sub.dispose()
    })

    it('enforces AC7 per-owner exclusivity: idle admission of task 2 waits until task 1 active claim settles and rejects late tokens', async () => {
      const gate1 = path.join(dir, 'gate-1')
      const gate2 = path.join(dir, 'gate-2')
      const readyEvents: ShellWakeupOwner[] = []
      const sub = tasks.onShellCompletionReady((readyOwner) => readyEvents.push(readyOwner))

      const task1 = await startWakeupTask('t1', `while [ ! -f "${gate1}" ]; do sleep 0.02; done; printf ONE`)
      const task2 = await startWakeupTask('t2', `while [ ! -f "${gate2}" ]; do sleep 0.02; done; printf TWO`)
      expect(tasks.getShellWakeupState(sessionId, task1.ref.id)).toBe('running')
      expect(tasks.getShellWakeupState(sessionId, task2.ref.id)).toBe('running')

      // Step 1: Task 1 finishes and active turn claims it.
      await writeFile(gate1, 'go')
      await waitFinal(task1.ref.id)
      expect(tasks.getShellWakeupState(sessionId, task1.ref.id)).toBe('pending')

      const activeClaim1 = tasks.claimActiveShellCompletions(sessionId, owner.nativeThreadId)
      expect(activeClaim1?.tasks.map((task) => task.executionId)).toEqual([task1.ref.id])
      expect(tasks.getShellWakeupState(sessionId, task1.ref.id)).toBe('active_request')

      // Step 2: Task 2 finishes while Task 1's active claim is still in flight.
      await writeFile(gate2, 'go')
      await waitFinal(task2.ref.id)
      expect(tasks.getShellWakeupState(sessionId, task2.ref.id)).toBe('pending')

      // Step 3 (AC7): Even if the turn settles now, idle admission of task 2 MUST wait for task 1's claim.
      expect(tasks.peekNextShellWakeupOwner(sessionId)).toBeUndefined()
      expect(tasks.claimIdleShellWakeups(sessionId, owner)).toBeUndefined()
      expect(tasks.claimActiveShellCompletions(sessionId, owner.nativeThreadId)).toBeUndefined()

      // Step 4: Acknowledge task 1 -> owner unblocks and fires ready for pending task 2.
      const beforeAckCount = readyEvents.length
      expect(tasks.acknowledgeShellClaim(activeClaim1!.token)).toBe(true)
      expect(tasks.getShellWakeupState(sessionId, task1.ref.id)).toBe('acknowledged')
      expect(readyEvents.length).toBeGreaterThan(beforeAckCount)

      // Step 5: Task 2 can now be claimed for idle continuation.
      expect(tasks.peekNextShellWakeupOwner(sessionId)).toEqual(owner)
      const idleClaim2 = tasks.claimIdleShellWakeups(sessionId, owner)
      expect(idleClaim2?.tasks.map((task) => task.executionId)).toEqual([task2.ref.id])
      expect(tasks.getShellWakeupState(sessionId, task2.ref.id)).toBe('idle_continuation')

      // Step 6 (AC7): Late callbacks from task 1's older token cannot acknowledge or release task 2's batch.
      expect(tasks.acknowledgeShellClaim(activeClaim1!.token)).toBe(false)
      expect(tasks.releaseActiveShellClaim(activeClaim1!.token)).toBe(false)
      expect(tasks.releaseIdleShellClaimUnadmitted(activeClaim1!.token)).toBe(false)
      expect(tasks.failIdleShellClaim(activeClaim1!.token, { retryable: true })).toEqual({ status: 'ignored' })
      expect(tasks.getShellWakeupState(sessionId, task2.ref.id)).toBe('idle_continuation')

      // Acknowledge task 2 with its real token.
      expect(tasks.acknowledgeShellClaim(idleClaim2!.token)).toBe(true)
      expect(tasks.getShellWakeupState(sessionId, task2.ref.id)).toBe('acknowledged')
      sub.dispose()
    })

    it('reconciles exit racing receipt publication and suppresses synchronous exits without a running receipt', async () => {
      const readyEvents: ShellWakeupOwner[] = []
      const sub = tasks.onShellCompletionReady((readyOwner) => readyEvents.push(readyOwner))

      // Synchronous exit: never publishes a running receipt -> never becomes pending or fires ready.
      const syncTask = await startWakeupTask('sync-1', 'printf FAST', { publishReceipt: false })
      await waitFinal(syncTask.ref.id)
      expect(tasks.getShellWakeupState(sessionId, syncTask.ref.id)).toBe('running')
      expect(tasks.peekNextShellWakeupOwner(sessionId)).toBeUndefined()
      expect(readyEvents).toHaveLength(0)

      // Exit racing receipt publication: process exits BEFORE publishShellReceipt is called.
      const raceTask = await startWakeupTask('race-1', 'printf RACE_OK', { publishReceipt: false })
      await waitFinal(raceTask.ref.id)
      expect(tasks.getShellWakeupState(sessionId, raceTask.ref.id)).toBe('running')

      tasks.publishShellReceipt(raceTask.ref)
      expect(tasks.getShellWakeupState(sessionId, raceTask.ref.id)).toBe('pending')
      expect(readyEvents).toHaveLength(1)
      expect(tasks.peekNextShellWakeupOwner(sessionId)).toEqual(owner)
      sub.dispose()
    })

    it('holds ambiguous idle claims, retries with a stable submissionId, rejects stale attempt tokens, and exhausts cleanly', async () => {
      const task = await startWakeupTask('retry-1', 'printf RETRY_ME')
      await waitFinal(task.ref.id)
      expect(tasks.getShellWakeupState(sessionId, task.ref.id)).toBe('pending')

      const claim1 = tasks.claimIdleShellWakeups(sessionId, owner, { maxAttempts: 2, now: 1_000 })
      expect(claim1).toBeDefined()
      expect(claim1!.attempt).toBe(1)

      // Ambiguous admission holds the claim and blocks another claim until reconciled.
      expect(tasks.markIdleShellClaimAmbiguous(claim1!.token)).toBe(true)
      expect(tasks.listInFlightIdleShellClaims(sessionId)[0]?.ambiguous).toBe(true)
      expect(tasks.peekNextShellWakeupOwner(sessionId, 10_000)).toBeUndefined()
      expect(tasks.claimIdleShellWakeups(sessionId, owner, { maxAttempts: 2, now: 10_000 })).toBeUndefined()

      // First failure enters retry_pending with bounded backoff.
      const fail1 = tasks.failIdleShellClaim(claim1!.token, {
        retryable: true,
        retryDelayMs: 500,
        maxAttempts: 2,
        now: 1_000
      })
      expect(fail1).toEqual({ status: 'retry_pending', retryAt: 1_500 })
      expect(tasks.getShellWakeupState(sessionId, task.ref.id)).toBe('retry_pending')
      expect(tasks.peekNextShellWakeupOwner(sessionId, 1_400)).toBeUndefined()
      expect(tasks.nextShellWakeupRetryDelayMs(sessionId, 1_400)).toBe(100)

      // Retry keeps the SAME submissionId and batchId, bumping attempt and nonce.
      const claim2 = tasks.claimIdleShellWakeups(sessionId, owner, { maxAttempts: 2, now: 1_500 })
      expect(claim2).toBeDefined()
      expect(claim2!.submissionId).toBe(claim1!.submissionId)
      expect(claim2!.batchId).toBe(claim1!.batchId)
      expect(claim2!.attempt).toBe(2)
      expect(claim2!.token.nonce).not.toBe(claim1!.token.nonce)

      // Stale token from attempt 1 cannot acknowledge or fail attempt 2.
      expect(tasks.acknowledgeShellClaim(claim1!.token)).toBe(false)
      expect(tasks.failIdleShellClaim(claim1!.token, { retryable: false })).toEqual({ status: 'ignored' })
      expect(tasks.getShellWakeupState(sessionId, task.ref.id)).toBe('idle_continuation')

      // Attempt 2 exhausts budget without entering an infinite retry loop.
      const fail2 = tasks.failIdleShellClaim(claim2!.token, {
        retryable: true,
        retryDelayMs: 500,
        maxAttempts: 2,
        now: 2_000
      })
      expect(fail2).toEqual({ status: 'exhausted' })
      expect(tasks.getShellWakeupState(sessionId, task.ref.id)).toBe('exhausted')
      expect(tasks.peekNextShellWakeupOwner(sessionId, 99_999)).toBeUndefined()
      expect(tasks.nextShellWakeupRetryDelayMs(sessionId, 99_999)).toBeUndefined()
    })

    it('leaves pending background wakes to idle continuation when active claims exclude wakeup-pending tasks', async () => {
      const task = await startWakeupTask('exclude-pending', 'printf STAY_PENDING')
      await waitFinal(task.ref.id)
      expect(tasks.getShellWakeupState(sessionId, task.ref.id)).toBe('pending')

      // An active-turn claim must not steal the pending wake: it continues as its own turn.
      expect(
        tasks.claimActiveShellCompletions(sessionId, owner.nativeThreadId, { excludeWakeupPending: true })
      ).toBeUndefined()
      expect(tasks.getShellWakeupState(sessionId, task.ref.id)).toBe('pending')

      const idle = tasks.claimIdleShellWakeups(sessionId, owner)
      expect(idle?.tasks.map((item) => item.executionId)).toEqual([task.ref.id])
      expect(tasks.acknowledgeShellClaim(idle!.token)).toBe(true)
      expect(tasks.getShellWakeupState(sessionId, task.ref.id)).toBe('acknowledged')

      // A cancelled wake is still passively reportable in-turn even with the exclusion on.
      const task2 = await startWakeupTask('exclude-passive', 'printf PASSIVE')
      await waitFinal(task2.ref.id)
      expect(tasks.cancelShellWakeups({ conversationId: sessionId, contextId: owner.contextId })).toBe(1)
      const passive = tasks.claimActiveShellCompletions(sessionId, owner.nativeThreadId, {
        excludeWakeupPending: true
      })
      expect(passive?.tasks.map((item) => item.executionId)).toEqual([task2.ref.id])
      expect(tasks.acknowledgeShellClaim(passive!.token)).toBe(true)
    })

    it('suppresses automatic wakeups on cancellation while preserving passive reporting, and permanently invalidates on closeConversation + reopen', async () => {
      const task1 = await startWakeupTask('cancel-1', 'printf PASSIVE_KEPT')
      await waitFinal(task1.ref.id)
      expect(tasks.getShellWakeupState(sessionId, task1.ref.id)).toBe('pending')

      // Cancellation (e.g. Agent Stop) suppresses automatic wake but preserves passive reporting.
      expect(tasks.cancelShellWakeups({ conversationId: sessionId, contextId: owner.contextId })).toBe(1)
      expect(tasks.getShellWakeupState(sessionId, task1.ref.id)).toBe('cancelled')
      expect(tasks.peekNextShellWakeupOwner(sessionId)).toBeUndefined()
      const passive = tasks.claimActiveShellCompletions(sessionId, owner.nativeThreadId)
      expect(passive?.tasks.map((task) => task.executionId)).toEqual([task1.ref.id])
      expect(tasks.acknowledgeShellClaim(passive!.token)).toBe(true)

      // Archive (closeConversation) + restore (reopenConversation) permanently invalidates wakes.
      const task2 = await startWakeupTask('archive-1', 'printf ARCHIVED')
      await waitFinal(task2.ref.id)
      expect(tasks.getShellWakeupState(sessionId, task2.ref.id)).toBe('pending')

      await service.closeConversation(sessionId)
      await service.reopenConversation(sessionId)
      expect(tasks.getShellWakeupState(sessionId, task2.ref.id)).toBe('cancelled')
      expect(tasks.peekNextShellWakeupOwner(sessionId)).toBeUndefined()
      expect(tasks.claimActiveShellCompletions(sessionId, owner.nativeThreadId)).toBeUndefined()
    })

    it('cancels automatic wakeup on user takeover and task stop, while qualifying nonzero exit and deadline expiry', async () => {
      const gate = path.join(dir, 'stop-gate')
      const stopped = await startWakeupTask('stop-1', `while [ ! -f "${gate}" ]; do sleep 0.05; done`)
      await service.mutate(
        stopped.ref,
        {
          kind: 'stop',
          id: stopped.ref.id,
          actor: { kind: 'agent', context: stopped.lease.context },
          controlRevision: stopped.resource.controlRevision,
          cancelRevision: stopped.resource.cancelRevision,
          reason: 'task_stop'
        },
        'stop-task-1'
      )
      await waitFinal(stopped.ref.id)
      expect(tasks.getShellWakeupState(sessionId, stopped.ref.id)).toBe('cancelled')

      const taken = await startWakeupTask('takeover-1', `while [ ! -f "${gate}" ]; do sleep 0.05; done`)
      const takeReceipt = await service.mutate(
        taken.ref,
        {
          kind: 'control',
          id: taken.ref.id,
          actor: { kind: 'user' },
          controlRevision: taken.resource.controlRevision,
          target: { kind: 'user' }
        },
        'takeover-1'
      )
      expect(takeReceipt.kind).toBe('resource')
      expect(tasks.getShellWakeupState(sessionId, taken.ref.id)).toBe('cancelled')
      await writeFile(gate, 'go')
      await waitFinal(taken.ref.id)
      expect(tasks.getShellWakeupState(sessionId, taken.ref.id)).toBe('cancelled')

      // Nonzero exit qualifies.
      const nonzero = await startWakeupTask('nonzero-1', 'exit 7')
      const nonzeroState = await waitFinal(nonzero.ref.id)
      expect(nonzeroState.process).toEqual({ kind: 'exited', exitCode: 7, signal: null })
      expect(tasks.getShellWakeupState(sessionId, nonzero.ref.id)).toBe('pending')

      // Deadline expiry qualifies.
      const timedOut = await startWakeupTask('deadline-1', 'sleep 30', { deadlineAt: Date.now() + 250 })
      const timedOutState = await waitFinal(timedOut.ref.id)
      expect(timedOutState.stopReason).toBe('deadline')
      expect(tasks.getShellWakeupState(sessionId, timedOut.ref.id)).toBe('pending')

      // Format notice contains structured metadata and NO raw command text or logs.
      const claim = tasks.claimIdleShellWakeups(sessionId, owner)
      expect(claim?.tasks).toHaveLength(2)
      const notice = formatShellTaskCompletionNotice(claim!.tasks)
      expect(notice).toContain('"exitCode":7')
      expect(notice).toContain('"stopReason":"deadline"')
      expect(notice).toContain('not a user message')
      expect(notice).toContain('does not grant tool permissions')
      expect(notice).not.toContain('sleep 30')
    })
  }
)
