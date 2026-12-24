import { fireEvent, render, screen } from '@testing-library/react'
import type { PropsWithChildren, ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { AgentToolCallCard } from '@renderer/components/chat/messages/tools/agent/AgentToolCallCard'
import type { AgentTurnDiffSummary } from '@renderer/components/chat/messages/tools/model/agentTurnDiffModel'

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
  useOptionalMessageFileActions: () => undefined,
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
  it('renders file cards aligned with artifacts, per-file stats, expand toggle, and review actions', () => {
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
      toolCallIds: ['tc-1']
    }

    render(<AgentTurnDiffBar summary={summary} onReview={onReview} />)

    expect(screen.getByText('agent.diff.turn_bar.files_changed')).toBeInTheDocument()
    expect(screen.getByText('+10')).toBeInTheDocument()
    expect(screen.getByText('-3')).toBeInTheDocument()
    expect(screen.getByText('a.ts')).toBeInTheDocument()
    expect(screen.getByText('b.ts')).toBeInTheDocument()
    expect(screen.getByText('c.ts')).toBeInTheDocument()
    expect(screen.queryByText('d.ts')).not.toBeInTheDocument()
    expect(screen.getByText('+4')).toBeInTheDocument()

    // Overflow files expand in place using the same disclosure control as ReportArtifacts.
    fireEvent.click(screen.getByRole('button', { name: 'chat.artifacts.show_remaining' }))
    expect(screen.getByText('d.ts')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'agent.diff.turn_bar.review b.ts' }))
    expect(onReview).toHaveBeenCalledWith({ kind: 'turn', turnId: 'turn-1', filePath: 'src/b.ts' })

    fireEvent.click(screen.getByRole('button', { name: 'agent.diff.turn_bar.review' }))
    expect(onReview).toHaveBeenCalledWith({ kind: 'turn', turnId: 'turn-1' })
  })
})

describe('AgentToolCallCard inline diff trigger', () => {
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
