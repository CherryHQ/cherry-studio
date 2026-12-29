import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { toolResultService } from '@renderer/services/aiTransport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { withCherryCallMeta } from '@shared/data/types/uiParts'

import { projectToolCall } from '../../model/projectToolCall'
import { AgentExecutionTimeline } from '../AgentExecutionTimeline'

vi.mock('../AgentFileDiffView', () => ({
  AgentFileDiffView: ({
    filePath,
    hunks
  }: {
    filePath: string
    hunks: Array<{ oldString?: string; newString?: string }>
  }) => (
    <div data-testid="mock-agent-file-diff">
      {filePath}:{hunks.map((h) => `${h.oldString ?? ''}->${h.newString ?? ''}`).join('|')}
    </div>
  )
}))

afterEach(() => {
  vi.restoreAllMocks()
  toolResultService.invalidateTopic('agent-session:s-ui')
})

describe('Deferred tool payloads in AgentExecutionTimeline & AgentToolCallCard (AC3)', () => {
  it('renders collapsed deferred Edit card with zero IPC and hydrates canonicalEdit hunks only when expanded', async () => {
    const ipcSpy = vi.spyOn(window.api.ipcApi, 'request').mockResolvedValue({
      ok: true,
      data: {
        status: 'ready',
        purpose: 'full',
        output: {
          filePath: '/repo/src/large.ts',
          changeKind: 'modified',
          hunks: [{ oldString: 'oldLine()', newString: 'newLine()' }]
        }
      }
    })

    const part = withCherryCallMeta(
      {
        type: 'dynamic-tool',
        toolCallId: 'tc-card-edit',
        toolName: 'Edit',
        state: 'output-available',
        input: { file_path: '/repo/src/large.ts' },
        output: 'ok'
      } as unknown as CherryMessagePart & { callProviderMetadata?: Record<string, unknown> },
      {
        canonicalTool: {
          kind: 'edit',
          rawName: 'Edit',
          filePath: '/repo/src/large.ts',
          editStats: { additions: 5, deletions: 2 }
        } as never,
        deferredEdit: {
          $deferredToolResult: {
            topicId: 'agent-session:s-ui',
            messageId: 'm-1',
            partId: 'p-1',
            toolCallId: 'tc-card-edit'
          },
          filePath: '/repo/src/large.ts',
          changeKind: 'modified',
          stats: { additions: 5, deletions: 2 },
          byteLength: 40_000
        }
      }
    )

    const view = projectToolCall(part)!
    expect(view.deferredEdit).toBeDefined()

    render(<AgentExecutionTimeline view={view} />)

    // Collapsed card renders path with zero IPC.
    expect(screen.getByText('large.ts')).toBeInTheDocument()
    expect(screen.queryByTestId('mock-agent-file-diff')).not.toBeInTheDocument()
    expect(ipcSpy).not.toHaveBeenCalled()

    // Expanding fetches section='canonicalEdit' on demand.
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => {
      expect(screen.getByTestId('mock-agent-file-diff')).toHaveTextContent('/repo/src/large.ts:oldLine()->newLine()')
    })
    expect(ipcSpy).toHaveBeenCalledWith('ai.tool.get_result', {
      topicId: 'agent-session:s-ui',
      messageId: 'm-1',
      partId: 'p-1',
      toolCallId: 'tc-card-edit',
      purpose: 'full',
      section: 'canonicalEdit'
    })
  })

  it('renders collapsed deferred generic tool input summary with zero IPC and fetches section=input only on expand', async () => {
    const ipcSpy = vi.spyOn(window.api.ipcApi, 'request').mockResolvedValue({
      ok: true,
      data: {
        status: 'ready',
        purpose: 'text-range',
        text: '{"command":"run-very-long-script","payload":"FULL_INPUT_BODY"}'
      }
    })

    const part = {
      type: 'dynamic-tool',
      toolCallId: 'tc-card-input',
      toolName: 'custom_heavy_tool',
      state: 'output-available',
      input: {
        $deferredToolInput: {
          topicId: 'agent-session:s-ui',
          messageId: 'm-2',
          partId: 'p-2',
          toolCallId: 'tc-card-input'
        },
        summary: { description: 'Run batch job' },
        byteLength: 32_000
      },
      output: 'done'
    } as unknown as CherryMessagePart

    const view = projectToolCall(part)!
    expect(view.deferredInput).toBeDefined()
    expect(view.input).toEqual({ description: 'Run batch job' })

    render(<AgentExecutionTimeline view={view} />)

    expect(ipcSpy).not.toHaveBeenCalled()
    expect(screen.queryByText(/FULL_INPUT_BODY/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => {
      expect(screen.getByText(/FULL_INPUT_BODY/)).toBeInTheDocument()
    })
    expect(ipcSpy).toHaveBeenCalledWith('ai.tool.get_result', {
      topicId: 'agent-session:s-ui',
      messageId: 'm-2',
      partId: 'p-2',
      toolCallId: 'tc-card-input',
      purpose: 'text-range',
      cursor: 0,
      section: 'input'
    })
  })
})
