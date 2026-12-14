import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type * as ReactI18next from 'react-i18next'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { GENERATE_IMAGE_TOOL_NAME, KB_SEARCH_TOOL_NAME, WEB_SEARCH_TOOL_NAME } from '@shared/ai/builtinTools'
import type { CherryMessagePart } from '@shared/data/types/message'

import { projectToolCall } from '../../model/projectToolCall'
import { settleToolCallView, type ToolCallView } from '../../model/toolCallView'
import { ToolPartRenderer } from '../ToolPartRenderer'

vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  useOptionalMessageListActions: () => ({}),
  useOptionalMessageListTopicId: () => undefined,
  useOptionalMessageListUi: () => ({}),
  useOptionalMessageListUiSelectors: () => ({ isToolAutoApproved: () => false }),
  useMessageRenderConfig: () => ({ messageFont: 'sans-serif', fontSize: 14 })
}))

vi.mock('@renderer/components/icons/FallbackFavicon', () => ({
  default: ({ hostname }: { hostname: string }) => <span data-testid="favicon" data-hostname={hostname} />
}))

vi.mock('@renderer/components/icons/CopyIcon', () => ({
  default: () => <span data-testid="copy-icon" />
}))

vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({ setTimeoutTimer: vi.fn() })
}))

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({
    highlightCode: vi.fn(async (code: string) => `<pre>${code}</pre>`),
    cleanupTokenizers: vi.fn()
  })
}))

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown> | string) => {
      if (key === 'agent.toolPermission.decisionDenied') return 'Denied'
      if (key === 'agent.toolPermission.reasonLabel') return 'Reason'
      if (key === 'message.tools.cancelled') return 'Cancelled'
      if (key === 'message.tools.error') return 'Failed'
      if (key === 'message.tools.completed') return 'Completed'
      if (key === 'message.tools.invoking') return 'Running'
      if (key === 'message.websearch.fetch_complete' && typeof params === 'object') {
        return `${params?.count} search results`
      }
      if (key === 'message.knowledge.fetch_complete' && typeof params === 'object') {
        return `${params?.count} knowledge results`
      }
      return key
    }
  })
}))

function buildView(part: Record<string, unknown>): ToolCallView {
  const view = projectToolCall(part as unknown as CherryMessagePart)
  if (!view) throw new Error('Expected ToolCallView')
  return view
}

const FAMILY_PARTS: Array<{ family: string; part: Record<string, unknown> }> = [
  {
    family: 'web-search',
    part: {
      type: `tool-${WEB_SEARCH_TOOL_NAME}`,
      toolName: WEB_SEARCH_TOOL_NAME,
      toolCallId: 'call-web',
      input: { query: 'cherry studio' },
      output: [{ id: 1, title: 'Cherry', url: 'https://cherry-ai.com', content: 'docs' }]
    }
  },
  {
    family: 'knowledge-search',
    part: {
      type: `tool-${KB_SEARCH_TOOL_NAME}`,
      toolName: KB_SEARCH_TOOL_NAME,
      toolCallId: 'call-kb',
      input: { query: 'architecture', knowledge_base_ids: ['kb-1'] },
      output: [{ id: '1', content: 'Layer 2 spec', score: 0.9, metadata: { source: 'spec.md' } }]
    }
  },
  {
    family: 'generate-image',
    part: {
      type: `tool-${GENERATE_IMAGE_TOOL_NAME}`,
      toolName: GENERATE_IMAGE_TOOL_NAME,
      toolCallId: 'call-img',
      input: { prompt: 'logo' },
      output: { type: 'image', images: [] }
    }
  },
  {
    family: 'mcp-fallback',
    part: {
      type: 'tool-mcp__docs__lookup',
      toolName: 'mcp__docs__lookup',
      toolCallId: 'call-mcp',
      input: { topic: 'routing' },
      output: { content: [{ type: 'text', text: 'route docs' }] }
    }
  },
  {
    family: 'agent-tool',
    part: {
      type: 'dynamic-tool',
      toolName: 'Read',
      toolCallId: 'call-read',
      input: { file_path: '/tmp/notes.md' },
      output: 'file contents'
    }
  }
]

beforeAll(() => {
  if (typeof CSSStyleSheet !== 'undefined' && typeof CSSStyleSheet.prototype.replaceSync !== 'function') {
    CSSStyleSheet.prototype.replaceSync = () => {}
  }
})

describe('ToolPartRenderer', () => {
  it.each(FAMILY_PARTS)('renders null while awaiting-approval for $family', ({ part }) => {
    const view = buildView({
      ...part,
      state: 'approval-requested',
      output: undefined,
      approval: { id: 'appr-1' }
    })

    const { container } = render(<ToolPartRenderer view={view} />)
    expect(container.firstChild).toBeNull()
  })

  it.each(FAMILY_PARTS)('renders unified denied outcome for $family', ({ part }) => {
    const view = buildView({
      ...part,
      state: 'output-denied',
      output: undefined,
      approval: { id: 'appr-1', approved: false, reason: 'Blocked by policy' }
    })

    render(<ToolPartRenderer view={view} />)
    expect(screen.getByTestId('tool-call-denied-row')).toBeInTheDocument()
    expect(screen.getByTestId('tool-status-badge-denied')).toBeInTheDocument()
    expect(screen.getAllByText('Denied').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('Blocked by policy')).toBeInTheDocument()
  })

  it('hides unanswered AskUserQuestion UI when denied and shows the decision outcome', () => {
    const view = buildView({
      type: 'dynamic-tool',
      toolName: 'AskUserQuestion',
      toolCallId: 'call-ask-denied',
      state: 'output-denied',
      input: {
        questions: [{ question: 'Pick one', header: 'Choice', options: [{ label: 'A' }], multiSelect: false }]
      },
      approval: { id: 'appr-ask', approved: false, reason: 'Skip question' }
    })

    render(<ToolPartRenderer view={view} />)
    expect(screen.getByText('Denied')).toBeInTheDocument()
    expect(screen.getByText('Skip question')).toBeInTheDocument()
    expect(screen.queryByText('Pick one')).not.toBeInTheDocument()
  })

  it.each(FAMILY_PARTS)('renders non-spinning aborted row when cancelled or settled for $family', ({ part }) => {
    const cancelled = buildView({
      ...part,
      state: 'cancelled',
      output: undefined
    })

    const { container, rerender } = render(<ToolPartRenderer view={cancelled} />)
    expect(screen.getByTestId('tool-call-aborted-row')).toBeInTheDocument()
    expect(screen.getByTestId('tool-status-badge-aborted')).toBeInTheDocument()
    expect(container.querySelector('.animate-spin')).toBeNull()

    const running = buildView({
      ...part,
      state: 'input-available',
      output: undefined
    })
    rerender(<ToolPartRenderer view={settleToolCallView(running)} />)
    expect(screen.getByTestId('tool-call-aborted-row')).toBeInTheDocument()
    expect(container.querySelector('.animate-spin')).toBeNull()
  })

  it('surfaces error text on failed Edit, MultiEdit, and Write agent tool calls', async () => {
    const user = userEvent.setup()

    for (const [toolName, input, errorText] of [
      ['Edit', { file_path: '/tmp/a.ts', old_string: 'old', new_string: 'new' }, 'String to replace not found in file'],
      [
        'MultiEdit',
        { file_path: '/tmp/b.ts', edits: [{ old_string: 'x', new_string: 'y' }] },
        'MultiEdit conflict at edit 0'
      ],
      ['Write', { file_path: '/tmp/c.ts', content: 'export {}' }, 'EACCES: permission denied']
    ] as const) {
      const view = buildView({
        type: 'dynamic-tool',
        toolName,
        toolCallId: `call-${toolName}`,
        state: 'output-error',
        input,
        errorText
      })

      const { unmount } = render(<ToolPartRenderer view={view} />)
      const trigger = await waitFor(() => screen.getByRole('button'))
      await user.click(trigger)
      const alert = await screen.findByRole('alert')
      expect(within(alert).getByText(errorText)).toBeVisible()
      unmount()
    }
  })

  it('dispatches completed web-search and mcp-fallback calls cleanly', () => {
    const webView = buildView({ ...FAMILY_PARTS[0].part, state: 'output-available' })
    const { rerender } = render(<ToolPartRenderer view={webView} />)
    expect(screen.getByText('cherry studio')).toBeInTheDocument()
    expect(screen.getByText('1 search results')).toBeInTheDocument()

    const mcpView = buildView({ ...FAMILY_PARTS[3].part, state: 'output-available' })
    rerender(<ToolPartRenderer view={mcpView} />)
    expect(screen.getByText(/lookup/)).toBeInTheDocument()
  })
})
