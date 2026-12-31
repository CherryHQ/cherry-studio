import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const actions = vi.hoisted(() => ({
  openAgentToolFlow: vi.fn(),
  isAgentToolFlowActive: vi.fn(() => false)
}))
const detailMocks = vi.hoisted(() => ({ open: vi.fn() }))
const ipcRequest = vi.hoisted(() => vi.fn())

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))
vi.mock('../../../MessageListProvider', () => ({
  useOptionalMessageListActions: () => actions,
  useOptionalMessageListTopicId: () => undefined,
  useOptionalIsAgentToolFlowActive: () => undefined
}))
vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: (...args: unknown[]) => ipcRequest(...args), on: () => () => {} }
}))
vi.mock('@renderer/services/appErrorDetailOpen', () => ({
  openLoadedErrorDetail: (request: unknown) => detailMocks.open(request),
  showDetailOpenFailed: vi.fn()
}))

import { AgentToolCallCard } from '../AgentToolCallCard'

describe('AgentToolCallCard failure details', () => {
  beforeEach(() => {
    detailMocks.open.mockReset()
    actions.openAgentToolFlow.mockReset()
    ipcRequest.mockReset()
  })

  it('adds a sibling detail for a tool failure and omits it on success', async () => {
    const { rerender } = render(
      <AgentToolCallCard toolCallId="call-1" toolName="Mystery" output="disk failed" hasError />
    )
    fireEvent.click(screen.getByRole('button', { name: 'common.detail' }))
    await waitFor(() => expect(detailMocks.open).toHaveBeenCalled())
    expect(detailMocks.open.mock.calls.at(-1)?.[0]).toMatchObject({
      localizedErrorMessage: 'message.tools.error',
      context: { source: 'agent.tool', operation: 'agent.tool.call', recordId: 'call-1', message: 'disk failed' }
    })

    rerender(<AgentToolCallCard toolCallId="call-2" toolName="Mystery" output="other failure" hasError />)
    detailMocks.open.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'common.detail' }))
    await waitFor(() => expect(detailMocks.open).toHaveBeenCalled())
    expect(detailMocks.open.mock.calls.at(-1)?.[0]).toMatchObject({
      context: { recordId: 'call-2', message: 'other failure' }
    })

    rerender(<AgentToolCallCard toolCallId="call-2" toolName="Mystery" output="ok" status="done" />)
    expect(screen.queryByRole('button', { name: 'common.detail' })).not.toBeInTheDocument()
  })

  it('keeps the open-flow control free of a nested details button', async () => {
    render(
      <AgentToolCallCard
        toolCallId="call-9"
        toolName="Mystery"
        input={{ title: 'Inspect files' }}
        output="tool broke"
        hasError
        openFlowOnClick
      />
    )
    const flow = screen.getByRole('button', { name: /Inspect files/ })
    const details = screen.getByRole('button', { name: 'common.detail' })
    expect(flow.contains(details)).toBe(false)
    fireEvent.click(details)
    await waitFor(() => expect(detailMocks.open).toHaveBeenCalled())
    expect(detailMocks.open.mock.calls.at(-1)?.[0]).toMatchObject({
      context: { recordId: 'call-9', message: 'tool broke' }
    })
  })

  it('opens details with the original cause of a failure Main deferred for size', async () => {
    const preview = Promise.withResolvers<unknown>()
    ipcRequest.mockReturnValue(preview.promise)
    const resultRef = { topicId: 'agent-session:s1', messageId: 'm1', toolCallId: 'call-big' }
    render(
      <AgentToolCallCard
        toolCallId="call-big"
        toolName="Mystery"
        output={{ $deferredToolResult: resultRef }}
        hasError
      />
    )

    // One click while the bounded preview is still loading must wait for the real cause.
    fireEvent.click(screen.getByRole('button', { name: 'common.detail' }))
    expect(detailMocks.open).not.toHaveBeenCalled()
    await act(async () => {
      preview.resolve({
        status: 'ready',
        purpose: 'preview',
        output: { isError: true, content: [{ type: 'text', text: 'EACCES: permission denied' }] },
        truncated: false
      })
    })

    await waitFor(() => expect(detailMocks.open).toHaveBeenCalledOnce())
    expect(detailMocks.open.mock.calls[0][0]).toMatchObject({
      context: { recordId: 'call-big', message: 'EACCES: permission denied' }
    })
    // A bounded read: Details must not pull the full oversized output.
    expect(ipcRequest).toHaveBeenCalledWith('ai.tool.get_result', { ...resultRef, purpose: 'preview' })
  })
  it('keeps details for a deferred failure whose bounded preview is still too large', async () => {
    const preview = Promise.withResolvers<unknown>()
    ipcRequest.mockReturnValue(preview.promise)
    render(
      <AgentToolCallCard
        toolCallId="call-huge"
        toolName="Mystery"
        output={{ $deferredToolResult: { topicId: 'agent-session:s1', messageId: 'm1', toolCallId: 'call-huge' } }}
        hasError
      />
    )

    // A click while the preview loads must still open once Main returns an empty, truncated preview.
    fireEvent.click(screen.getByRole('button', { name: 'common.detail' }))
    await act(async () => {
      preview.resolve({ status: 'ready', purpose: 'preview', output: null, truncated: true })
    })

    await waitFor(() => expect(detailMocks.open).toHaveBeenCalledOnce())
    expect(detailMocks.open.mock.calls[0][0]).toMatchObject({
      context: { recordId: 'call-huge', name: 'Mystery', message: 'message.tools.error_output_too_large' }
    })
    expect(screen.getByRole('button', { name: 'common.detail' })).toBeInTheDocument()
  })
})
