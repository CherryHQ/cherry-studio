import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import type { AgentDelegationSnapshot } from '@shared/ai/agentSessionDelivery'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { AgentDelegationCard } from '../../AgentDelegationCard'

const navigateToRoute = vi.hoisted(() => vi.fn())
const dataChange = vi.hoisted(() => ({
  listener: null as ((effects: DataApiDataChangeEffect[]) => void) | null
}))
vi.mock('../../../MessageListProvider', () => ({ useOptionalMessageListActions: () => ({ navigateToRoute }) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useDataChange: (_endpoint: unknown, listener: (effects: DataApiDataChangeEffect[]) => void) => {
    dataChange.listener = listener
  }
}))

function snapshot(): AgentDelegationSnapshot {
  return {
    requestId: 'request',
    originSessionId: 'origin',
    targetSessionId: 'target',
    agentName: 'Codex',
    workspacePath: '/project',
    terminal: false,
    delivery: {
      version: 1,
      delegation: true,
      sender: { agentId: 'owner', sessionId: 'origin' },
      receiver: { agentId: 'codex', sessionId: 'target' },
      replyPolicy: 'completion',
      sourceMessageId: null,
      outcome: null,
      error: null,
      statusAt: new Date().toISOString(),
      status: 'delivering',
      inReplyTo: null,
      turnRef: 'assistant'
    },
    approvals: [{ approvalId: 'approval', toolCallId: 'tool', toolName: 'Bash', input: { command: 'pwd' } }]
  }
}
function mount(errorRetryInterval?: number) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, errorRetryInterval }}>
      <AgentDelegationCard
        output={{ ok: true, sessionId: 'target', requestId: 'request', delivery: { sender: { sessionId: 'origin' } } }}
      />
    </SWRConfig>
  )
}

afterEach(() => vi.restoreAllMocks())

describe('delegated task card', () => {
  it('returns a selected answer to the original delegated question', async () => {
    const current = snapshot()
    current.approvals = [
      {
        approvalId: 'question-approval',
        toolCallId: 'question-tool',
        toolName: 'AskUserQuestion',
        input: {
          questions: [
            {
              question: 'Choose a language',
              header: 'Language',
              options: [{ label: 'TypeScript' }, { label: 'JavaScript' }],
              multiSelect: false
            }
          ]
        }
      }
    ]
    let decision: unknown
    vi.spyOn(ipcApi, 'request').mockImplementation(async (route, input) => {
      if (route === 'ai.agent.delegation.respond') {
        decision = input
        current.approvals = []
        return true
      }
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      return structuredClone(current) as never
    })
    mount()
    await userEvent.click(await screen.findByText('TypeScript'))
    expect(decision).toMatchObject({
      originSessionId: 'origin',
      requestId: 'request',
      approvalId: 'question-approval',
      approved: true,
      updatedInput: { answers: { 'Choose a language': 'TypeScript' } }
    })
    await waitFor(() => expect(screen.queryByText('Choose a language')).not.toBeInTheDocument())
  })

  it('shows the project, routes a decision to its task and keeps global Enter from granting permission', async () => {
    const current = snapshot()
    let decision: unknown
    vi.spyOn(ipcApi, 'request').mockImplementation(async (route, input) => {
      if (route === 'ai.agent.delegation.respond') {
        decision = input
        current.approvals = []
        return true
      }
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      return structuredClone(current) as never
    })
    mount()
    expect(await screen.findByText('/project')).toBeInTheDocument()
    const allow = await screen.findByRole('button', { name: 'agent.toolPermission.button.allow' })
    fireEvent.keyDown(document, { key: 'Enter', code: 'Enter' })
    expect(decision).toBeUndefined()
    await userEvent.click(allow)
    expect(decision).toMatchObject({
      originSessionId: 'origin',
      requestId: 'request',
      approvalId: 'approval',
      approved: true
    })
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'agent.toolPermission.button.allow' })).not.toBeInTheDocument()
    )
  })

  it('refreshes terminal state after cancelling, and opens the dedicated target', async () => {
    const current = snapshot()
    current.approvals = []
    let cancelled: unknown
    vi.spyOn(ipcApi, 'request').mockImplementation(async (route, input) => {
      if (route === 'ai.agent.delegation.cancel') {
        cancelled = input
        current.terminal = true
        current.delivery.status = 'consumed'
        current.delivery.outcome = 'interrupted'
        return undefined
      }
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      return structuredClone(current) as never
    })
    mount()
    await screen.findByText('/project')
    await userEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(cancelled).toEqual({ originSessionId: 'origin', requestId: 'request' })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'common.cancel' })).not.toBeInTheDocument())
    expect(screen.getByText('message.tools.cancelled')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'message.tools.sessionCreate.open' }))
    expect(navigateToRoute).toHaveBeenLastCalledWith({ path: '/app/agents', query: { sessionId: 'target' } })
  })

  it('stops reading a delegation whose session no longer exists', async () => {
    const read = vi.spyOn(ipcApi, 'request').mockRejectedValue(new Error('Session not found'))
    mount(10)
    expect(await screen.findByRole('alert')).toHaveTextContent('Session not found')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('recovers from a missing read when a matching notification revalidates successfully', async () => {
    dataChange.listener = null
    const current = snapshot()
    current.approvals = []
    let missing = true
    vi.spyOn(ipcApi, 'request').mockImplementation(async () => {
      if (missing) {
        throw new IpcError(aiErrorCodes.AI_AGENT_DELIVERY_NOT_FOUND, 'Agent delegation not found: request')
      }
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      return structuredClone(current) as never
    })
    mount()
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.queryByText('/project')).not.toBeInTheDocument()
    expect(dataChange.listener).not.toBeNull()

    // The target was restored in another window: a notification naming this
    // delegation in the target session revalidates the latched-missing card.
    missing = false
    act(() =>
      dataChange.listener?.([
        {
          endpoint: '/agent-sessions/:sessionId/messages',
          kind: 'projection',
          routeParams: { sessionId: 'target' },
          entityIds: ['request']
        }
      ])
    )
    expect(await screen.findByText('/project')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('revalidates only on delivery mutations naming this delegation in the target session', async () => {
    dataChange.listener = null
    const current = snapshot()
    current.approvals = []
    const read = vi
      .spyOn(ipcApi, 'request')
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      .mockImplementation(async () => structuredClone(current) as never)
    mount()
    expect(await screen.findByText('/project')).toBeInTheDocument()
    expect(dataChange.listener).not.toBeNull()

    const effect = (sessionId: string, entityIds: string[]): DataApiDataChangeEffect => ({
      endpoint: '/agent-sessions/:sessionId/messages',
      kind: 'projection',
      routeParams: { sessionId },
      entityIds
    })
    const notify = (effects: DataApiDataChangeEffect[]) => act(() => dataChange.listener?.(effects))

    const callsAfterMount = read.mock.calls.length
    // Freeze timers so SWR's 1s refreshInterval cannot fire inside the
    // assertion window: only the notification itself may refetch. With real
    // timers the poll would satisfy the final assertion even if the
    // target-session match were removed, masking exactly that regression.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    try {
      // A target-session write naming a different message must not refetch this
      // delegation; the snapshot's targetSessionId is what makes the
      // target-only notification match in the first place.
      notify([effect('target', ['someone-else']), effect('origin', ['another'])])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
      expect(read.mock.calls.length).toBe(callsAfterMount)

      notify([effect('target', ['request'])])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(read.mock.calls.length).toBeGreaterThan(callsAfterMount)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps polling a retryable failure so a detached retry un-stales the card', async () => {
    const failed = snapshot()
    failed.terminal = true
    failed.delivery.status = 'failed'
    failed.delivery.outcome = 'failed'
    failed.delivery.error = { code: 'TARGET_UNAVAILABLE', message: 'no model' }
    failed.approvals = []
    let current = failed
    const read = vi
      .spyOn(ipcApi, 'request')
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      .mockImplementation(async () => structuredClone(current) as never)
    mount()
    expect(await screen.findByText('message.tools.error')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'common.cancel' })).not.toBeInTheDocument()
    const callsWhileFailed = read.mock.calls.length
    // Retry from a detached target window: the read resolves the delivering
    // follow-up through the original receipt.
    current = snapshot()
    expect(await screen.findByRole('button', { name: 'common.cancel' }, { timeout: 10000 })).toBeInTheDocument()
    expect(screen.getByText('chat.message.flow.status.awaiting_input')).toBeInTheDocument()
    expect(read.mock.calls.length).toBeGreaterThan(callsWhileFailed)
  }, 15000)
})
