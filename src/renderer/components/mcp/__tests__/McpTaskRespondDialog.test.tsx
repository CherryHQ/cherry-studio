import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import type { McpTaskDetail } from '@shared/types/mcpTasks'

import { McpTaskRespondDialog } from '../McpTaskRespondDialog'

vi.unmock('@cherrystudio/ui')

describe('McpTaskRespondDialog', () => {
  afterEach(() => vi.restoreAllMocks())

  it('renders every pending elicitation entry and submits independent per-key responses', async () => {
    const user = userEvent.setup()
    const requestSpy = vi.spyOn(ipcApi, 'request').mockResolvedValue(true)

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
      decision: 'accept',
      responses: {
        env: { decision: 'accept', value: { envName: 'staging' } },
        ticket: { decision: 'accept', value: { ticketId: 'OPS-42' } }
      },
      questionDigest: 'digest-1234'
    })
  })
})
