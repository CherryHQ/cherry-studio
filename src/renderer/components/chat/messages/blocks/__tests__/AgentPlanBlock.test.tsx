import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'

import { MessageListProvider } from '../../MessageListProvider'
import { defaultMessageRenderConfig, type MessageListProviderValue } from '../../types'
import { AgentPlanBlock } from '../AgentPlanBlock'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

describe('Agent execution plans', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('replaces the full plan, including removed steps and completed states', () => {
    const { rerender } = render(
      <AgentPlanBlock
        data={{
          entries: [
            { content: 'Inspect files', priority: 'high', status: 'in_progress' },
            { content: 'Old step', priority: 'low', status: 'pending' }
          ]
        }}
      />
    )
    expect(screen.getByText('Inspect files')).toBeInTheDocument()
    rerender(
      <AgentPlanBlock data={{ entries: [{ content: 'Inspect files', priority: 'high', status: 'completed' }] }} />
    )
    expect(screen.queryByText('Old step')).not.toBeInTheDocument()
    expect(screen.getByText('message.tools.completed')).toBeInTheDocument()
    rerender(<AgentPlanBlock data={{ entries: [] }} />)
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
  })

  it('renders markdown-only plans with optional file path and hides removed plans', () => {
    const { rerender } = render(
      <AgentPlanBlock
        data={{
          markdown: {
            content: '1. Audit schema\n2. Ship feature',
            path: '/workspace/plan.md'
          }
        }}
      />
    )
    expect(screen.getByRole('region', { name: 'local_agents.plan' })).toBeInTheDocument()
    expect(screen.getByText(/Audit schema/)).toBeInTheDocument()
    expect(screen.getAllByText('/workspace/plan.md').length).toBeGreaterThan(0)

    rerender(
      <AgentPlanBlock
        data={{
          entries: [{ content: 'Stale entry', priority: 'low', status: 'pending' }],
          markdown: { content: 'Stale markdown' },
          removed: true
        }}
      />
    )
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
  })

  it('renders workspace images in Markdown plans and shows a placeholder for refused paths', async () => {
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = vi.fn(() => 'blob:plan-chart')
        static revokeObjectURL = vi.fn()
      }
    )
    const readLocalImage = vi.fn(async (src: string) =>
      src === './chart.png' ? { data: Uint8Array.of(1, 2, 3), mimeType: 'image/png' } : null
    )
    const value: MessageListProviderValue = {
      state: {
        topic: { id: 'topic-1', name: 'Topic' } as MessageListProviderValue['state']['topic'],
        messages: [],
        partsByMessageId: {},
        messageNavigation: 'none',
        estimateSize: 0,
        overscan: 0,
        loadOlderDelayMs: 0,
        loadingResetDelayMs: 0,
        renderConfig: defaultMessageRenderConfig
      },
      actions: { readLocalImage },
      meta: { selectionLayer: false }
    }

    render(
      <MessageListProvider value={value}>
        <AgentPlanBlock
          data={{
            markdown: {
              content: '1. Inspect chart\n\n![Plan Chart](./chart.png)\n\n![Outside](../outside.png)',
              path: '/workspace/plan.md'
            }
          }}
        />
      </MessageListProvider>
    )

    expect(await screen.findByAltText('Plan Chart')).toHaveAttribute('src', 'blob:plan-chart')
    expect(readLocalImage.mock.calls.flat()).toEqual(['./chart.png', '../outside.png'])
    expect(screen.getByRole('img', { name: 'Outside' }).tagName).toBe('SPAN')
  })
})
