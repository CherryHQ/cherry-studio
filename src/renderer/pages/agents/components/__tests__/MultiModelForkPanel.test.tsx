import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { MultiModelForkRunSnapshot } from '@shared/ai/multiModelFork'
import type { Model } from '@shared/data/types/model'

vi.mock('@renderer/components/Avatar/ModelAvatar', () => ({
  default: ({ model }: { model: Model }) => <span data-testid={`avatar-${model.id}`} />
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModels: () => ({
    models: [
      {
        id: 'openai::gpt-5',
        providerId: 'openai',
        apiModelId: 'gpt-5',
        name: 'GPT-5',
        capabilities: [],
        supportsStreaming: true,
        isEnabled: true,
        isHidden: false
      } satisfies Model
    ]
  })
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params && 'count' in params ? `${key}:${String(params.count)}` : key
  })
}))

import { MultiModelForkPanel } from '../MultiModelForkPanel'

describe('MultiModelForkPanel', () => {
  it('renders active, completed, and errored branches and wires stop, dismiss, and open callbacks', async () => {
    const user = userEvent.setup()
    const onCancelBranch = vi.fn()
    const onCancelRun = vi.fn()
    const onDismissRun = vi.fn()
    const onOpenSession = vi.fn()

    const runs: MultiModelForkRunSnapshot[] = [
      {
        runId: 'run-active',
        sourceSessionId: 'source-1',
        anchorMessageId: 'anchor-1',
        status: 'running',
        createdAt: 100,
        branches: [
          {
            index: 0,
            modelId: 'openai::gpt-5',
            status: 'running',
            sessionId: 'branch-0',
            replyText: 'Streaming reply'
          },
          {
            index: 1,
            modelId: 'anthropic::claude-sonnet-4-5',
            status: 'error',
            error: 'Request timed out'
          }
        ]
      },
      {
        runId: 'run-done',
        sourceSessionId: 'source-1',
        anchorMessageId: 'anchor-1',
        status: 'completed',
        createdAt: 50,
        finishedAt: 90,
        branches: [
          {
            index: 0,
            modelId: 'openai::gpt-5',
            status: 'completed',
            sessionId: 'branch-done',
            replyText: 'Finished answer'
          }
        ]
      }
    ]

    render(
      <MultiModelForkPanel
        runs={runs}
        onCancelBranch={onCancelBranch}
        onCancelRun={onCancelRun}
        onDismissRun={onDismissRun}
        onOpenSession={onOpenSession}
      />
    )

    expect(screen.getByText('agent.session.multi_fork.title:2')).toBeInTheDocument()
    expect(screen.getByText('agent.session.multi_fork.title:1')).toBeInTheDocument()
    expect(screen.getAllByTestId('avatar-openai::gpt-5')).toHaveLength(2)
    expect(screen.getByText('claude-sonnet-4-5')).toBeInTheDocument()
    expect(screen.getByText('Streaming reply')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Request timed out')
    expect(screen.getByText('Finished answer')).toBeInTheDocument()

    const stopButtons = screen.getAllByRole('button', { name: 'common.stop' })
    expect(stopButtons).toHaveLength(2)
    await user.click(stopButtons[0])
    expect(onCancelRun).toHaveBeenCalledWith('run-active')
    await user.click(stopButtons[1])
    expect(onCancelBranch).toHaveBeenCalledWith('run-active', 0)

    await user.click(screen.getByRole('button', { name: 'common.close' }))
    expect(onDismissRun).toHaveBeenCalledWith('run-done')

    const openButtons = screen.getAllByRole('button', { name: 'agent.session.multi_fork.open_session' })
    await user.click(openButtons[1])
    expect(onOpenSession).toHaveBeenCalledWith('branch-done', 'source-1')
  })

  it('returns null when runs is empty', () => {
    const { container } = render(
      <MultiModelForkPanel
        runs={[]}
        onCancelBranch={vi.fn()}
        onCancelRun={vi.fn()}
        onDismissRun={vi.fn()}
        onOpenSession={vi.fn()}
      />
    )
    expect(container).toBeEmptyDOMElement()
  })
})
