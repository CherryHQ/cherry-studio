import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { McpTaskDetail } from '@cherrystudio/protocol/domain/mcp'
import { dataApiService } from '@data/DataApiService'
import { ipcApi } from '@renderer/ipc'

import { McpTaskRespondDialog } from '../McpTaskRespondDialog'

vi.unmock('@cherrystudio/ui')

describe('McpTaskRespondDialog', () => {
  afterEach(() => vi.restoreAllMocks())

  const detail: McpTaskDetail = {
    id: 'task-multi',
    serverId: 'srv-1',
    serverName: 'Ops MCP',
    remoteTaskId: 'rem-multi',
    toolName: 'deploy_service',
    agentId: 'agent-1',
    sessionId: 'sess-1',
    topicId: 'topic-1',
    status: 'input_required',
    statusMessage: null,
    pollIntervalMs: 1_000,
    ttlMs: 30_000,
    expiresAt: null,
    detached: true,
    errorText: null,
    questionDigest: 'digest-1234',
    pendingInputRequests: {
      env: {
        method: 'elicitation/create',
        params: {
          mode: 'form',
          message: 'Select target environment',
          requestedSchema: {
            type: 'object',
            properties: { envName: { type: 'string', title: 'Environment' } },
            required: ['envName']
          }
        }
      },
      ticket: {
        method: 'elicitation/create',
        params: {
          mode: 'form',
          message: 'Enter approval ticket',
          requestedSchema: {
            type: 'object',
            properties: { ticketId: { type: 'string', title: 'Ticket ID' } },
            required: ['ticketId']
          }
        }
      }
    },
    result: null,
    createdAt: Date.now(),
    updatedAt: Date.now()
  }

  it('renders every pending elicitation entry and submits independent per-key responses', async () => {
    const user = userEvent.setup()
    const requestSpy = vi.spyOn(ipcApi, 'request').mockResolvedValue(true)

    const onClose = vi.fn()
    render(<McpTaskRespondDialog detail={detail} onClose={onClose} />)

    expect(screen.getByText('Select target environment')).toBeInTheDocument()
    expect(screen.getByText('Enter approval ticket')).toBeInTheDocument()

    const inputs = screen.getAllByRole('textbox')
    expect(inputs).toHaveLength(2)
    await user.type(inputs[0], 'staging')
    await user.type(inputs[1], 'OPS-42')

    const confirmBtn = screen.getByRole('button', { name: /Confirm|确认/i })
    await user.click(confirmBtn)

    expect(requestSpy).toHaveBeenCalledWith('mcp.task.respond_input', {
      taskId: 'task-multi',
      sessionId: 'sess-1',
      decision: 'accept',
      responses: {
        env: { decision: 'accept', value: { envName: 'staging' } },
        ticket: { decision: 'accept', value: { ticketId: 'OPS-42' } }
      },
      questionDigest: 'digest-1234'
    })
  })

  it('sends the single required text answer through its owning task form only after composition ends', async () => {
    const single = { ...detail, pendingInputRequests: { env: detail.pendingInputRequests!.env } }
    const request = vi.spyOn(ipcApi, 'request').mockResolvedValue(true)
    const fresh = vi.spyOn(dataApiService, 'get').mockResolvedValue(single)
    render(<McpTaskRespondDialog inline detail={single} onClose={vi.fn()} />)
    const field = screen.getByRole('textbox', { name: /Environment/ })
    fireEvent.change(field, { target: { value: 'staging' } })
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true })
    expect(fresh).not.toHaveBeenCalled()
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('mcp.task.respond_input', {
        taskId: detail.id,
        sessionId: detail.sessionId,
        value: { envName: 'staging' },
        decision: 'accept',
        responses: { env: { decision: 'accept', value: { envName: 'staging' } } },
        questionDigest: detail.questionDigest
      })
    )
  })

  // An old form must not grant permission for a replacement request with reused keys.
  it('rechecks the digest before submitting inline task answers', async () => {
    const user = userEvent.setup()
    const request = vi.spyOn(ipcApi, 'request').mockResolvedValue(true)
    vi.spyOn(dataApiService, 'get').mockResolvedValue({ ...detail, questionDigest: 'changed' })
    const close = vi.fn()
    render(<McpTaskRespondDialog inline detail={detail} onClose={close} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    const inputs = screen.getAllByRole('textbox')
    await user.type(inputs[0], 'staging')
    await user.type(inputs[1], 'OPS-42')
    await user.click(screen.getByRole('button', { name: /Confirm|确认/ }))
    await waitFor(() => expect(close).toHaveBeenCalledOnce())
    expect(request).not.toHaveBeenCalledWith('mcp.task.respond_input', expect.anything())
  })
  it('keeps a long single question scrollable with its response controls', async () => {
    const user = userEvent.setup()
    const requestSpy = vi.spyOn(ipcApi, 'request').mockResolvedValue(true)
    const message = `Review this request. ${'Please read this explanation before approving.\n'.repeat(70)}End of question.`
    const detail: McpTaskDetail = {
      id: 'task-long',
      questionDigest: 'long-request',
      serverId: 'srv-1',
      serverName: 'Ops MCP',
      remoteTaskId: 'remote-long',
      toolName: 'deploy_service',
      agentId: 'agent-1',
      sessionId: 'sess-1',
      topicId: 'topic-1',
      status: 'input_required',
      statusMessage: null,
      pollIntervalMs: 1_000,
      ttlMs: 30_000,
      expiresAt: null,
      detached: true,
      errorText: null,
      pendingInputRequests: {
        approval: {
          method: 'elicitation/create',
          params: {
            message,
            requestedSchema: {
              type: 'object',
              properties: { ticket: { type: 'string', title: 'Ticket' } },
              required: ['ticket']
            }
          }
        }
      },
      result: null,
      createdAt: Date.now(),
      updatedAt: Date.now()
    }

    vi.spyOn(dataApiService, 'get').mockResolvedValue(detail)
    render(<McpTaskRespondDialog detail={detail} onClose={() => {}} />)

    expect(screen.getByRole('heading')).toHaveTextContent('End of question.')
    // A long question must scroll inside the viewport instead of pushing response controls off screen.
    expect(screen.getByRole('dialog')).toHaveClass('max-h-[calc(100dvh-2rem)]', 'overflow-y-auto')
    expect(screen.getByRole('button', { name: /Cancel|取消/i })).toBeEnabled()
    await user.type(screen.getByRole('textbox', { name: /Ticket/ }), 'OPS-42')
    await user.click(screen.getByRole('button', { name: /Confirm|确认/i }))

    expect(requestSpy).toHaveBeenCalledWith('mcp.task.respond_input', {
      taskId: 'task-long',
      sessionId: 'sess-1',
      decision: 'accept',
      value: { ticket: 'OPS-42' },
      responses: { approval: { decision: 'accept', value: { ticket: 'OPS-42' } } },
      questionDigest: detail.questionDigest
    })
  })
})
