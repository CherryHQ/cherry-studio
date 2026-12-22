import { fireEvent, render, screen } from '@testing-library/react'
import type { PropsWithChildren, ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { AgentToolCallCard } from '@renderer/components/chat/messages/tools/agent/AgentToolCallCard'

import { buildAgentSessionTurnDiffModel, type AgentTurnDiffSummary } from '../../diff/agentTurnDiffModel'
import { AgentTurnDiffBar } from '../AgentTurnDiffBar'

const openDiffReviewMock = vi.fn()

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    Tooltip: ({ children }: PropsWithChildren<{ content?: ReactNode }>) => <>{children}</>
  }
})

vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  useOptionalMessageListActions: () => ({
    openDiffReview: openDiffReviewMock
  })
}))

vi.mock('@renderer/components/chat/messages/blocks/MessageDisclosure', () => ({
  useMessageDisclosure: () => ({ isExpanded: true }),
  useOptionalMessageDisclosure: () => ({ isExpanded: true }),
  MessageDisclosure: {
    Root: ({ children }: PropsWithChildren) => <div>{children}</div>,
    Header: ({ children }: PropsWithChildren) => <div>{children}</div>,
    Trigger: ({ children }: PropsWithChildren) => <button type="button">{children}</button>,
    Content: ({ children }: PropsWithChildren) => <div>{children}</div>
  }
}))

vi.mock('@renderer/components/chat/messages/tools/useToolCallPreview', () => ({
  useToolOutputReference: () => undefined
}))

describe('AgentTurnDiffBar', () => {
  it('renders file count, stats, clickable file chips (+ overflow), and review button', () => {
    const onReview = vi.fn()
    const summary: AgentTurnDiffSummary = {
      partial: false,
      turnId: 'turn-1',
      turnNumber: 1,
      label: '#1',
      files: [
        { path: 'src/a.ts', previousPath: null, kind: 'modified', additions: 3, deletions: 1, binary: false },
        { path: 'src/b.ts', previousPath: null, kind: 'added', additions: 4, deletions: 0, binary: false },
        { path: 'src/c.ts', previousPath: null, kind: 'modified', additions: 1, deletions: 2, binary: false },
        { path: 'src/d.ts', previousPath: null, kind: 'modified', additions: 2, deletions: 0, binary: false }
      ],
      fileHunks: new Map(),
      totalAdditions: 10,
      totalDeletions: 3,
      toolCallIds: ['tc-1'],
      fingerprint: 'fp'
    }

    render(<AgentTurnDiffBar summary={summary} onReview={onReview} />)

    expect(screen.getByText('agent.diff.turn_bar.files_changed')).toBeInTheDocument()
    expect(screen.getByText('+10')).toBeInTheDocument()
    expect(screen.getByText('-3')).toBeInTheDocument()
    expect(screen.getByText('a.ts')).toBeInTheDocument()
    expect(screen.getByText('b.ts')).toBeInTheDocument()
    expect(screen.getByText('c.ts')).toBeInTheDocument()
    expect(screen.queryByText('d.ts')).not.toBeInTheDocument()
    expect(screen.getByText('+1')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'b.ts' }))
    expect(onReview).toHaveBeenCalledWith({ kind: 'turn', turnId: 'turn-1', filePath: 'src/b.ts' })

    fireEvent.click(screen.getByRole('button', { name: 'agent.diff.turn_bar.review' }))
    expect(onReview).toHaveBeenCalledWith({ kind: 'turn', turnId: 'turn-1' })
  })
})

function makeReorder(partial: boolean) {
  const lines = Array.from({ length: 1500 }, (_, i) => String(i))
  const a = 'a\n'.repeat(3000)
  const b = 'b\n'.repeat(3000)
  const input = {
    file_path: '/repo/reorder.txt',
    old_string: partial ? a + b : lines.join('\n'),
    new_string: partial ? b + a : lines.reverse().join('\n')
  }
  const model = buildAgentSessionTurnDiffModel(
    [
      {
        id: 'turn',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolCallId: 'edit',
            toolName: 'Edit',
            state: 'output-available',
            input,
            output: 'ok'
          }
        ]
      }
    ],
    {},
    '/repo'
  )
  return { model, input }
}

describe('AgentToolCallCard inline diff trigger', () => {
  it.each([false, true])('shows reorder counts or partial feedback on the card and turn (partial=%s)', (partial) => {
    const { model, input } = makeReorder(partial)
    render(
      <>
        <AgentToolCallCard toolCallId="edit" toolName="Edit" status="done" input={input} output="ok" />
        <AgentTurnDiffBar summary={model.turns[0]} onReview={vi.fn()} />
      </>
    )
    expect(screen.getByRole('button', { name: 'agent.diff.open_in_panel' })).toHaveTextContent(
      partial ? 'agent.diff.turn_bar.review' : '+1499−1499'
    )
    expect(screen.getByText('reorder.txt', { selector: 'button' })).toBeInTheDocument()
    if (partial) {
      expect(screen.getByText('agent.diff.partial')).toBeInTheDocument()
      expect(screen.queryByText(/^[+-]0$/)).toBeNull()
    } else {
      expect(screen.getByText('agent.diff.turn_bar.files_changed')).toBeInTheDocument()
      expect(screen.getByText('-1499')).toBeInTheDocument()
      expect(screen.getByTestId('agent-turn-diff-bar-turn')).toHaveTextContent('+1499')
    }
  })

  it('renders Open in diff panel for completed non-error Edit/Write calls and omits for errors, streaming, or Bash', () => {
    openDiffReviewMock.mockReset()

    const { rerender } = render(
      <AgentToolCallCard
        toolCallId="tc-edit"
        toolName="Edit"
        status="done"
        input={{ file_path: '/repo/src/a.ts', old_string: 'old', new_string: 'new' }}
        output="ok"
      />
    )

    expect(screen.getByTestId('open-tool-diff-tc-edit')).toHaveTextContent('+1−1')
    expect(screen.queryByTestId('collapse-content-Edit')).toBeNull()
    fireEvent.click(screen.getByTestId('open-tool-diff-tc-edit'))
    expect(openDiffReviewMock).toHaveBeenCalledWith({
      kind: 'tool-call',
      toolCallId: 'tc-edit',
      filePath: '/repo/src/a.ts'
    })

    // Streaming hides trigger
    rerender(
      <AgentToolCallCard
        toolCallId="tc-edit"
        toolName="Edit"
        status="invoking"
        isStreaming
        input={{ file_path: '/repo/src/a.ts', old_string: 'old', new_string: 'new' }}
      />
    )
    expect(screen.queryByTestId('open-tool-diff-tc-edit')).not.toBeInTheDocument()

    // Error hides trigger
    rerender(
      <AgentToolCallCard
        toolCallId="tc-edit"
        toolName="Edit"
        status="error"
        hasError
        input={{ file_path: '/repo/src/a.ts', old_string: 'old', new_string: 'new' }}
      />
    )
    expect(screen.queryByTestId('open-tool-diff-tc-edit')).not.toBeInTheDocument()

    // Canonical edit also works
    rerender(
      <AgentToolCallCard
        toolCallId="tc-canon"
        toolName="edit_file"
        status="done"
        canonicalTool={{
          kind: 'edit',
          filePath: '/repo/src/canon.ts',
          oldString: 'x',
          newString: 'y',
          status: 'completed'
        }}
      />
    )
    fireEvent.click(screen.getByTestId('open-tool-diff-tc-canon'))
    expect(openDiffReviewMock).toHaveBeenCalledWith({
      kind: 'tool-call',
      toolCallId: 'tc-canon',
      filePath: '/repo/src/canon.ts'
    })

    // Bash hides trigger
    rerender(
      <AgentToolCallCard toolCallId="tc-bash" toolName="Bash" status="done" input={{ command: 'ls' }} output="ok" />
    )
    expect(screen.queryByTestId('open-tool-diff-tc-bash')).not.toBeInTheDocument()
  })
})
