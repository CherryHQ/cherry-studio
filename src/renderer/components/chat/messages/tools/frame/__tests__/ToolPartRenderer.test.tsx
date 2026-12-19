import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type * as ReactI18next from 'react-i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { toolResultService } from '@renderer/services/aiTransport'
import { GENERATE_IMAGE_TOOL_NAME, KB_SEARCH_TOOL_NAME, WEB_SEARCH_TOOL_NAME } from '@shared/ai/builtinTools'
import type { CherryMessagePart } from '@shared/data/types/message'

import { BackgroundShellContext } from '../../../blocks/BackgroundShellContext'
import { MessagePartsScopeProvider, ToolPartScopeProvider } from '../../../blocks/MessagePartsContext'
import { SubagentStatusProvider } from '../../../blocks/SubagentStatusContext'
import { AskUserQuestionOptimisticInputProvider } from '../../agent/AskUserQuestionOptimisticContext'
import { projectToolCall } from '../../model/projectToolCall'
import { settleToolCallView, type ToolCallView } from '../../model/toolCallView'
import { ToolPartRenderer } from '../ToolPartRenderer'

const mockState = vi.hoisted(() => ({
  copyText: vi.fn(),
  notifyError: vi.fn(),
  openAgentToolFlow: vi.fn(),
  openArtifactFile: vi.fn(),
  topicId: undefined as string | undefined
}))

vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  useOptionalMessageListActions: () => ({
    copyText: mockState.copyText,
    notifyError: mockState.notifyError,
    openAgentToolFlow: mockState.openAgentToolFlow,
    openExternalUrl: vi.fn(),
    openArtifactFile: mockState.openArtifactFile
  }),
  useOptionalIsAgentToolFlowActive: () => () => false,
  useOptionalMessageListTopicId: () => mockState.topicId,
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
      if (key === 'message.tools.noData') return 'No data available for this tool'
      if (key === 'message.copy.failed') return 'Copy failed'
      if (key === 'common.copy') return 'Copy'
      if (key === 'common.next') return 'Next'
      if (key === 'common.previous') return 'Previous'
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
  },
  { family: 'plan', part: { type: 'dynamic-tool', toolName: 'TodoWrite', toolCallId: 'plan', input: { todos: [] } } }
]

beforeAll(() => {
  if (typeof CSSStyleSheet !== 'undefined' && typeof CSSStyleSheet.prototype.replaceSync !== 'function') {
    CSSStyleSheet.prototype.replaceSync = () => {}
  }
})

describe('ToolPartRenderer', () => {
  it.each([{ error: 'Provider unavailable', retryable: true }, 'Provider unavailable'])(
    'keeps a batch failure visible once for %j',
    async (output) => {
      const view = buildView({
        type: 'tool-web_fetch',
        toolName: 'web_fetch',
        toolCallId: 'batch',
        state: 'output-available',
        input: { urls: ['https://a.org', 'https://b.org'] },
        output
      })
      render(<ToolPartRenderer view={view} />)
      await userEvent.setup().click(await screen.findByRole('button', { name: /webFetch/ }, { timeout: 8000 }))
      expect(screen.getByText('Provider unavailable')).toBeVisible()
      expect(screen.getAllByRole('link')).toHaveLength(2)
    }
  )

  it('uses the destination of a redirect without exposing a query in a fallback title', async () => {
    const url = 'https://example.org/?private=hidden'
    const view = buildView({
      type: 'tool-web_fetch',
      toolName: 'web_fetch',
      toolCallId: 'redirect',
      state: 'output-available',
      input: { url },
      output: [{ url: 'https://target.org', title: url, content: 'Destination', webProviderId: 'firecrawl' }]
    })
    const { container } = render(<ToolPartRenderer view={view} />)
    await waitFor(() => expect(container.querySelector('[data-provider-mark="firecrawl"]')).toBeInTheDocument())
    expect(await screen.findByRole('link', { name: 'target.org' })).toHaveAttribute('href', 'https://target.org')
    expect(screen.queryByText(/hidden/)).toBeNull()
  })

  it('counts a redirect once and keeps the failed URL in its original slot in a partial batch', async () => {
    const source = 'https://docs.example/start?token=private'
    const destination = 'https://docs.example/guide'
    const failed = 'https://offline.example/'
    const view = buildView({
      type: 'tool-web_fetch',
      toolName: 'web_fetch',
      toolCallId: 'partial-redirect',
      state: 'output-available',
      input: { urls: [source, failed] },
      output: [{ id: 1, sourceUrlIndex: 0, url: destination, title: source, content: 'Guide' }]
    })
    render(<ToolPartRenderer view={view} />)
    const button = await screen.findByRole('button', { name: /webFetch/ })
    expect(button).toHaveAccessibleName(/webFetch.*2/)
    await userEvent.setup().click(button)
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([destination, failed])
    expect(screen.getByText('Guide')).toBeVisible()
    expect(screen.queryByText(/private/)).toBeNull()
  })

  it('keeps both extracts when distinct requests redirect to the same page', async () => {
    const url = 'https://docs.example/guide'
    const view = buildView({
      type: 'tool-web_fetch',
      toolName: 'web_fetch',
      toolCallId: 'shared-destination',
      state: 'output-available',
      input: { urls: ['https://docs.example/a', 'https://docs.example/b'] },
      output: [
        { sourceUrlIndex: 0, url, content: 'First extract' },
        { sourceUrlIndex: 1, url, content: 'Second extract' }
      ]
    })
    render(<ToolPartRenderer view={view} />)
    await userEvent.setup().click(await screen.findByRole('button', { name: /webFetch.*2/ }))
    expect(screen.getByText('First extract')).toBeVisible()
    expect(screen.getByText('Second extract')).toBeVisible()
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([url, url])
  })

  it('preserves ACP text blocks when no structured page is returned', async () => {
    const view = buildView({
      type: 'tool-web_fetch',
      toolName: 'web_fetch',
      toolCallId: 'acp',
      state: 'output-available',
      input: { url: 'https://example.org' },
      output: [{ type: 'text', text: 'ACP page' }]
    })
    render(<ToolPartRenderer view={view} />)
    await userEvent.setup().click(await screen.findByRole('button'))
    expect(screen.getByText('ACP page')).toBeVisible()
  })

  it('opens each fetched page separately and never prints credentials, query values or JSON receipts', async () => {
    const url = 'https://example.org/doc?secret=hidden'
    const view = buildView({
      type: 'tool-web_fetch',
      toolName: 'web_fetch',
      toolCallId: 'fetch',
      state: 'output-available',
      input: { urls: [url, 'https://second.example/'] },
      output: [{ id: 1, title: 'Reference', url, content: 'Short extract' }]
    })
    render(<ToolPartRenderer view={view} />)
    await userEvent.setup().click(await screen.findByRole('button', {}, { timeout: 8000 }))
    expect(await screen.findByText('Short extract')).toBeVisible()
    expect(screen.getByRole('link', { name: /Reference/ })).toHaveAttribute('href', url)
    expect(screen.getByText(/second.example/)).toBeVisible()
    expect(screen.queryByText(/hidden/)).toBeNull()
  })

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

  it('identifies a denied Pi write without offering to open the file or showing its contents', () => {
    const filePath = '/workspace/qa-permission.txt'
    const view = buildView({
      type: 'dynamic-tool',
      toolName: 'write',
      toolCallId: 'denied-write',
      state: 'output-denied',
      approval: { id: 'deny-write', approved: false, reason: 'Not requested' },
      input: { path: filePath, content: 'private draft' },
      callProviderMetadata: {
        cherry: { transport: 'pi-agent', canonicalTool: { kind: 'write', rawName: 'write', filePath } }
      }
    })

    render(<ToolPartRenderer view={view} />)
    expect(screen.getByText('qa-permission.txt')).toBeVisible()
    expect(screen.getByText('Not requested')).toBeVisible()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('private draft')
  })

  it.each([
    ["printf '%s' 'hello  world'\necho second", "printf '%s' 'hello  world'…"],
    ["echo 'a  b' && " + 'x'.repeat(180), "echo 'a  b'…"],
    ['sleep 35', 'sleep 35']
  ])('preserves the denied Bash command %j in the title and expanded row', async (command, summary) => {
    const user = userEvent.setup()
    const view = buildView({
      type: 'dynamic-tool',
      toolName: 'bash',
      toolCallId: 'denied-shell',
      state: 'output-denied',
      approval: { id: 'deny-shell', approved: false },
      input: { command },
      callProviderMetadata: {
        cherry: { transport: 'pi-agent', canonicalTool: { kind: 'shell', rawName: 'bash', command } }
      }
    })

    render(<ToolPartRenderer view={view} />)
    const preview = screen.getByTestId('tool-command-preview')
    expect.soft(preview.title).toBe(command)
    expect.soft(preview.textContent).toBe(summary)
    expect(preview).toHaveClass('whitespace-pre')
    expect(preview).not.toHaveClass('truncate')
    expect(screen.queryByTestId('tool-command-full')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Bash/ }))
    const full = await screen.findByTestId('tool-command-full')
    expect(full).toBeVisible()
    expect(full.textContent).toBe(command)
    expect(full).toHaveClass('whitespace-pre-wrap')
    expect(screen.getByTestId('tool-status-badge-denied')).toHaveTextContent('Denied')
  })

  it.each(['command', 'cmd', 'CommandLine', 'code'])('restores whitespace from denied ACP input.%s', async (key) => {
    const user = userEvent.setup()
    const command = "\n  printf '%s' 'hello  world'  \necho second  \n"
    const view = buildView({
      type: 'dynamic-tool',
      toolName: 'Bash',
      toolCallId: 'denied-acp-shell',
      state: 'approval-responded',
      approval: { id: 'deny-acp-shell', approved: false },
      input: { [key]: command },
      callProviderMetadata: {
        cherry: { transport: 'acp', canonicalTool: { kind: 'shell', command: command.trim() } }
      }
    })

    render(<ToolPartRenderer view={view} />)
    const preview = screen.getByTestId('tool-command-preview')
    expect.soft(preview.title).toBe(command)
    expect.soft(preview.textContent).toBe("  printf '%s' 'hello  world'  …")
    await user.click(screen.getByRole('button', { name: /Bash/ }))
    expect((await screen.findByTestId('tool-command-full')).textContent).toBe(command)
  })

  it('keeps the arguments of a denied ACP terminal command when input.command is only the executable', async () => {
    const user = userEvent.setup()
    const command = "sh -c 'echo '\\''a  b'\\'''"
    const view = buildView({
      type: 'dynamic-tool',
      toolName: 'Terminal',
      toolCallId: 'denied-terminal',
      state: 'output-denied',
      approval: { id: 'deny-terminal', approved: false },
      input: { command: 'sh', args: ['-c', "echo 'a  b'"] },
      callProviderMetadata: {
        cherry: { transport: 'acp', canonicalTool: { kind: 'shell', rawName: 'Terminal', command } }
      }
    })

    render(<ToolPartRenderer view={view} />)
    const preview = screen.getByTestId('tool-command-preview')
    expect(preview.title).toBe(command)
    expect(preview.textContent).toBe(command)
    await user.click(screen.getByRole('button', { name: /Bash/ }))
    expect((await screen.findByTestId('tool-command-full')).textContent).toBe(command)
  })

  it('shows the task identifier in a completed BashOutput history row', async () => {
    const view = buildView({
      type: 'dynamic-tool',
      toolName: 'BashOutput',
      toolCallId: 'shell-output',
      state: 'output-available',
      input: { bash_id: 'bash-task-1' },
      output: 'done',
      callProviderMetadata: {
        cherry: { canonicalTool: { kind: 'shell_output', bashId: 'bash-task-1' } }
      }
    })

    render(<ToolPartRenderer view={view} />)
    expect(await screen.findByText('bash-task-1')).toBeVisible()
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

  it('keeps an explicitly linked background command live after turn settlement', async () => {
    const view = settleToolCallView(
      buildView({
        type: 'tool-Bash',
        toolName: 'Bash',
        toolCallId: 'long',
        state: 'input-available',
        input: { command: 'sleep 60' }
      })
    )
    const { rerender } = render(
      <BackgroundShellContext value={new Set(['long'])}>
        <ToolPartRenderer view={view} />
      </BackgroundShellContext>
    )
    expect(await screen.findByText('message.tools.agent_background', {}, { timeout: 8000 })).toBeVisible()
    expect(screen.queryByText('Cancelled')).toBeNull()
    rerender(
      <BackgroundShellContext value={new Set(['other'])}>
        <ToolPartRenderer view={view} />
      </BackgroundShellContext>
    )
    expect(screen.getByTestId('tool-call-aborted-row')).toBeInTheDocument()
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
      if (toolName !== 'Write') await user.click(await screen.findByRole('button'))
      const alert = await screen.findByRole('alert')
      expect(within(alert).getByText(errorText)).toBeVisible()
      unmount()
    }
  })

  it('uses the recorded web service and drops the mark for mixed or legacy results', async () => {
    const result = { id: 1, title: 'Exa', url: 'https://exa.ai', content: 'docs' }
    const search = (output: unknown) => buildView({ ...FAMILY_PARTS[0].part, state: 'output-available', output })
    const { container, rerender } = render(
      <ToolPartRenderer view={search([{ ...result, webProviderId: 'exa-mcp' }])} />
    )
    await waitFor(() => expect(container.querySelector('[data-provider-mark="exa"]')).toBeInTheDocument())
    for (const output of [
      [result],
      [
        { ...result, webProviderId: 'exa' },
        { ...result, id: 2, webProviderId: 'jina' }
      ]
    ]) {
      rerender(<ToolPartRenderer view={search(output)} />)
      expect(container.querySelector('[data-provider-mark]')).toBeNull()
      expect(screen.getByText('cherry studio')).toBeVisible()
    }
  })

  it('keeps a renamed MCP connector across execution states without branding a namesake', async () => {
    const mcp = (state: string, serverName: string, connector?: string) =>
      buildView({
        ...FAMILY_PARTS[3].part,
        state,
        toolMetadata: { cherry: { tool: { type: 'mcp', serverId: 'server', name: 'lookup', serverName, connector } } },
        output:
          state === 'output-available'
            ? { content: [], metadata: { type: 'mcp', serverName, name: 'lookup', connector: 'exa' } }
            : undefined
      })
    const { container, rerender } = render(<ToolPartRenderer view={mcp('input-available', 'Research', 'tavily')} />)
    await waitFor(() => expect(container.querySelector('[data-provider-mark="tavily"]')).toBeInTheDocument())
    rerender(<ToolPartRenderer view={mcp('output-available', 'Research', 'tavily')} />)
    expect(container.querySelector('[data-provider-mark="tavily"]')).toBeInTheDocument()
    rerender(<ToolPartRenderer view={mcp('output-available', 'Tavily')} />)
    expect(container.querySelector('[data-provider-mark]')).toBeNull()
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

  it('renders canonical generic tool calls and completed provider history through ToolPartRenderer', async () => {
    const user = userEvent.setup()
    const canonicalView = buildView({
      type: 'dynamic-tool',
      toolCallId: 'acp-edit',
      toolName: 'Edit example',
      state: 'input-available',
      input: { path: '/example' },
      callProviderMetadata: {
        cherry: {
          canonicalTool: { kind: 'generic', title: 'Edit example', category: 'file' }
        }
      }
    })
    const { rerender } = render(<ToolPartRenderer view={canonicalView} />)
    expect(await screen.findByText('Edit example')).toBeVisible()

    const providerView = buildView({
      type: 'dynamic-tool',
      toolName: 'deepseek_search',
      toolCallId: 'imported-search',
      state: 'output-available',
      input: { queries: ['Original question'] },
      output: { status: 'FINISHED', results: [], snippet: 'Original evidence' },
      callProviderMetadata: { cherry: { tool: { type: 'provider' } } }
    })
    rerender(<ToolPartRenderer view={providerView} />)
    await user.click(await screen.findByRole('button', { name: /deepseek_search/ }))
    expect(await screen.findByText(/Original question/)).toBeVisible()
    expect(screen.getByText('Original evidence')).toBeVisible()
    expect(screen.getByText('FINISHED')).toBeVisible()
  })

  it('renders Codex canonical webSearch URL results and uppercase WebSearch results through ToolPartRenderer', async () => {
    const user = userEvent.setup()
    const codexSearchView = buildView({
      type: 'dynamic-tool',
      toolName: 'webSearch',
      toolCallId: 'ws-codex-1',
      state: 'output-available',
      input: { query: 'cherry studio acp' },
      output: { results: [{ url: 'https://example.test' }] },
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'web_search',
            title: 'Web search',
            query: 'cherry studio acp',
            status: 'completed',
            output: { results: [{ url: 'https://example.test' }] }
          }
        }
      }
    })
    const { unmount } = render(<ToolPartRenderer view={codexSearchView} />)
    await user.click(await screen.findByRole('button', { name: /cherry studio acp/ }))
    const codexLink = await screen.findByRole('link')
    expect(codexLink).toHaveAttribute('href', 'https://example.test')
    unmount()

    const uppercaseWebSearchView = buildView({
      type: 'dynamic-tool',
      toolName: 'WebSearch',
      toolCallId: 'ws-upper-1',
      state: 'output-available',
      input: { query: 'codebuddy search' },
      output: 'Top result snippet from uppercase WebSearch'
    })
    render(<ToolPartRenderer view={uppercaseWebSearchView} />)
    await user.click(await screen.findByRole('button', { name: /codebuddy search/ }))
    expect(await screen.findByText('Top result snippet from uppercase WebSearch')).toBeVisible()
  })

  it('preserves pending AskUserQuestion interactions after turn settlement and shows optimistic answers', async () => {
    const pendingQuestion = buildView({
      type: 'dynamic-tool',
      toolName: 'AskUserQuestion',
      toolCallId: 'call-bg-question',
      state: 'approval-requested',
      input: {
        questions: [{ question: 'Deploy target?', header: 'Target', options: [{ label: 'Prod' }], multiSelect: false }]
      },
      approval: { id: 'appr-bg-question' }
    })
    const settled = settleToolCallView(pendingQuestion)
    expect(settled.execution.phase).toBe('awaiting-approval')

    const { rerender } = render(<ToolPartRenderer view={settled} />)
    expect(screen.queryByTestId('tool-call-aborted-row')).not.toBeInTheDocument()
    expect(screen.queryByText('Cancelled')).not.toBeInTheDocument()
    expect(screen.queryByText('Deploy target?')).not.toBeInTheDocument()

    rerender(
      <AskUserQuestionOptimisticInputProvider
        value={{
          'call-bg-question': {
            questions: [
              { question: 'Deploy target?', header: 'Target', options: [{ label: 'Prod' }], multiSelect: false }
            ],
            answers: { 'Deploy target?': 'Prod' }
          }
        }}>
        <ToolPartRenderer view={settled} />
      </AskUserQuestionOptimisticInputProvider>
    )
    expect(await screen.findByText(/agent\.askUserQuestion\.answered/)).toBeInTheDocument()
    expect(screen.queryByText('Cancelled')).not.toBeInTheDocument()
  })

  it('resolves completed SubagentStatusContext status and flow navigation on settled Agent launches and preserves ACP turnEnded', async () => {
    const user = userEvent.setup()
    mockState.openAgentToolFlow.mockClear()

    const agentLaunchPart: CherryMessagePart = {
      type: 'dynamic-tool',
      toolName: 'Agent',
      toolCallId: 'spawn-settled-1',
      state: 'input-available',
      input: { description: 'Audit runtime', prompt: 'Audit runtime' }
    } as unknown as CherryMessagePart
    const completedChildEvent: CherryMessagePart = {
      type: 'data-agent-task-event',
      data: {
        toolUseId: 'spawn-settled-1',
        taskId: 'child-1',
        status: 'completed',
        title: 'Audit runtime'
      }
    } as unknown as CherryMessagePart

    const settledLaunchView = settleToolCallView(projectToolCall(agentLaunchPart)!)
    render(
      <SubagentStatusProvider
        messageIds={['msg-parent']}
        rows={{ 'msg-parent': [agentLaunchPart, completedChildEvent] }}>
        <ToolPartRenderer view={settledLaunchView} />
      </SubagentStatusProvider>
    )

    const flowButton = await screen.findByRole('button', { name: /Audit runtime/ })
    expect(screen.queryByTestId('tool-call-aborted-row')).not.toBeInTheDocument()
    expect(screen.queryByText('Cancelled')).not.toBeInTheDocument()
    await user.click(flowButton)
    expect(mockState.openAgentToolFlow).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: 'spawn-settled-1', title: 'Audit runtime' })
    )

    const acpTurnEndedView = settleToolCallView(
      buildView({
        type: 'dynamic-tool',
        toolName: 'Bash',
        toolCallId: 'acp-turn-ended-1',
        state: 'input-available',
        input: { command: 'echo pending' },
        callProviderMetadata: {
          cherry: {
            canonicalTool: { kind: 'shell', title: 'Shell', command: 'echo pending', turnEnded: true }
          }
        }
      })
    )
    const { container } = render(<ToolPartRenderer view={acpTurnEndedView} />)
    expect(await screen.findByText('local_agents.tool_result_unknown')).toBeInTheDocument()
    expect(container.querySelector('.animate-spin')).toBeNull()
  })

  it('keeps ClickableFilePath as a focusable sibling outside disclosure button and emits :line once in GrepTool', async () => {
    const user = userEvent.setup()
    mockState.openArtifactFile.mockClear()

    const readView = buildView({
      type: 'dynamic-tool',
      toolName: 'Read',
      toolCallId: 'call-read-sibling',
      state: 'output-available',
      input: { file_path: '/repo/example.ts', offset: 12, limit: 5 },
      output: 'const visibleReadToken = 1'
    })
    const { unmount } = render(<ToolPartRenderer view={readView} />)
    const fileLink = await screen.findByRole('link', { name: /example\.ts/ })
    expect(fileLink).toHaveAttribute('tabindex', '0')
    expect(screen.queryByRole('button')).toBeNull()
    await user.click(fileLink)
    expect(mockState.openArtifactFile).toHaveBeenCalledWith('/repo/example.ts', { line: 12 })
    expect(screen.queryByText(/visibleReadToken/)).toBeNull()
    unmount()

    const grepView = buildView({
      type: 'dynamic-tool',
      toolName: 'Grep',
      toolCallId: 'call-grep-lines',
      state: 'output-available',
      input: { pattern: 'match', path: '/repo' },
      output: ['/repo/file.ts:42:match', String.raw`C:\repo\winApp.ts:42:match`].join('\n')
    })
    render(<ToolPartRenderer view={grepView} />)
    const grepTrigger = await screen.findByRole('button')
    await user.click(grepTrigger)
    const grepBody = await screen.findByTestId('collapse-content-Grep')
    await waitFor(() => {
      expect(grepBody).toBeVisible()
      const grepLinks = within(grepBody).getAllByRole('link')
      expect(grepLinks[0]).toHaveTextContent('/repo/file.ts:42')
      expect(grepLinks[1]).toHaveTextContent('C:\\repo\\winApp.ts:42')
      expect(grepLinks[0].closest('[data-testid="context-menu"]')?.parentElement?.lastChild?.textContent).toBe(':match')
      expect(grepLinks[1].closest('[data-testid="context-menu"]')?.parentElement?.lastChild?.textContent).toBe(':match')
      expect(grepBody.textContent).not.toContain(':42:42')
    })
  })
})

describe('deferred tool disclosure via ToolPartRenderer', () => {
  const ref = { topicId: 'lazy-topic', messageId: 'lazy-message', toolCallId: 'lazy-call' }
  const readPurpose = (input: unknown) =>
    input && typeof input === 'object' && 'purpose' in input ? input.purpose : undefined
  let releaseTopic: () => void

  const buildMcpPart = (overrides: Record<string, unknown> = {}) =>
    ({
      type: 'dynamic-tool',
      toolName: 'execute',
      toolCallId: ref.toolCallId,
      input: { command: 'show' },
      state: 'output-available',
      output: { $deferredToolResult: ref },
      callProviderMetadata: {
        cherry: {
          tool: {
            id: 'server__execute',
            name: 'execute',
            type: 'mcp',
            serverId: 'server',
            serverName: 'Server'
          }
        }
      },
      ...overrides
    }) as unknown as Record<string, unknown>

  beforeEach(() => {
    mockState.topicId = ref.topicId
    releaseTopic = toolResultService.retainTopic(ref.topicId)
    vi.clearAllMocks()
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (_route, input) => ({
      ok: true,
      data:
        readPurpose(input) === 'preview'
          ? { status: 'ready', purpose: 'preview', output: {}, truncated: false }
          : { status: 'ready', purpose: 'text-range', text: 'Bounded result page', nextCursor: 262144 }
    }))
  })

  afterEach(() => {
    releaseTopic()
    mockState.topicId = undefined
  })

  it('reads no collapsed result, loads a bounded range on expansion and releases details on close', async () => {
    const user = userEvent.setup()
    const rawPart = buildMcpPart()
    const view = buildView(rawPart)
    const part = rawPart as unknown as CherryMessagePart
    const tree = (text: string) => (
      <MessagePartsScopeProvider messageId={ref.messageId} parts={[part, { type: 'text', text }]}>
        <ToolPartScopeProvider messageId={ref.messageId} part={part}>
          <ToolPartRenderer view={view} />
        </ToolPartScopeProvider>
      </MessagePartsScopeProvider>
    )
    const { rerender } = render(tree('first token'))
    expect(window.api.ipcApi.request).not.toHaveBeenCalled()
    const header = screen.getByRole('button', { name: /Server : execute/ })
    await user.click(header)
    expect(await screen.findByText('Bounded result page')).toBeVisible()
    expect(window.api.ipcApi.request).toHaveBeenCalledWith('ai.tool.get_result', {
      ...ref,
      purpose: 'text-range',
      cursor: 0
    })
    rerender(tree('streamed sibling text'))
    expect(screen.getByText('Bounded result page')).toBeVisible()
    await user.click(header)
    await waitFor(() => expect(screen.queryByText('Bounded result page')).not.toBeInTheDocument())
    expect(header).toHaveAttribute('aria-expanded', 'false')
  })

  it('keeps completed execution status when detail loading fails', async () => {
    vi.mocked(window.api.ipcApi.request).mockResolvedValue({ ok: false, error: { message: 'Read failed' } })
    const user = userEvent.setup()
    render(<ToolPartRenderer view={buildView(buildMcpPart())} />)
    await user.click(screen.getByRole('button', { name: /Server : execute/ }))
    expect(await screen.findByText('No data available for this tool')).toBeVisible()
    expect(screen.getByText('Completed')).toBeVisible()
  })

  it('copies the latest full result explicitly while the card is collapsed', async () => {
    vi.mocked(window.api.ipcApi.request).mockResolvedValue({
      ok: true,
      data: { status: 'ready', purpose: 'full', output: 'Complete result beyond preview' }
    })
    const user = userEvent.setup()
    render(<ToolPartRenderer view={buildView(buildMcpPart())} />)
    await user.click(screen.getByRole('button', { name: 'Copy' }))
    await waitFor(() =>
      expect(mockState.copyText).toHaveBeenCalledWith(
        expect.stringContaining('Complete result beyond preview'),
        expect.anything()
      )
    )
    expect(window.api.ipcApi.request).toHaveBeenCalledWith('ai.tool.get_result', { ...ref, purpose: 'full' })
  })

  it('copies the complete meta-tool result rather than its bounded preview and handles unavailable errors', async () => {
    const output = { text: 'x'.repeat(64_012) + 'COMPLETE_END' }
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (_route, input) => ({
      ok: true,
      data:
        readPurpose(input) === 'full'
          ? { status: 'ready', purpose: 'full', output }
          : { status: 'ready', purpose: 'preview', output: { text: 'x'.repeat(8192) }, truncated: true }
    }))
    const user = userEvent.setup()
    const metaPart = {
      type: 'dynamic-tool',
      toolName: 'tool_invoke',
      toolCallId: ref.toolCallId,
      input: { name: 'read', params: { path: 'large.txt' } },
      state: 'output-available',
      output: { $deferredToolResult: ref },
      callProviderMetadata: { cherry: { tool: { type: 'builtin' } } }
    }
    const { rerender } = render(<ToolPartRenderer view={buildView(metaPart)} />)
    await screen.findByRole('button', { name: /tool_invoke/ })
    expect(vi.mocked(window.api.ipcApi.request).mock.calls.some(([, input]) => readPurpose(input) === 'full')).toBe(
      false
    )
    await user.click(screen.getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(mockState.copyText).toHaveBeenCalled())
    expect(JSON.parse(mockState.copyText.mock.calls[0][0])).toEqual({
      args: { name: 'read', params: { path: 'large.txt' } },
      response: output
    })

    mockState.copyText.mockClear()
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (_route, input) => ({
      ok: true,
      data:
        readPurpose(input) === 'full'
          ? { status: 'unavailable' }
          : { status: 'ready', purpose: 'preview', output: { text: 'Only a preview' }, truncated: true }
    }))
    rerender(<ToolPartRenderer view={buildView({ ...metaPart, toolCallId: 'lazy-call-2' })} />)
    await user.click(await screen.findByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(mockState.notifyError).toHaveBeenCalledWith('Copy failed'))
    expect(mockState.copyText).not.toHaveBeenCalled()
  })

  it('loads an owned image preview and resets a paged viewer when invalidation arrives', async () => {
    const uri = 'cherry-media://tool-result/lazy-topic/lazy-message/lazy-call/0'
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (_route, input) => ({
      ok: true,
      data:
        readPurpose(input) === 'preview'
          ? {
              status: 'ready',
              purpose: 'preview',
              output: { content: [{ type: 'resource_link', uri, name: 'image', mimeType: 'image/png' }] },
              truncated: false
            }
          : { status: 'ready', purpose: 'text-range', text: 'Bounded raw image details', nextCursor: 262144 }
    }))
    const user = userEvent.setup()
    render(<ToolPartRenderer view={buildView(buildMcpPart())} />)
    await user.click(screen.getByRole('button', { name: /Server : execute/ }))
    expect(await screen.findByRole('img')).toHaveAttribute('src', uri)
    expect(await screen.findByText('Bounded raw image details')).toBeVisible()

    vi.mocked(window.api.ipcApi.request).mockResolvedValueOnce({
      ok: true,
      data: { status: 'ready', purpose: 'text-range', text: 'Second old page' }
    })
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Second old page')).toBeVisible()
    vi.mocked(window.api.ipcApi.request).mockResolvedValue({
      ok: true,
      data: { status: 'ready', purpose: 'text-range', text: 'Replacement first page' }
    })
    act(() => toolResultService.invalidate(ref))
    expect(await screen.findByText('Replacement first page')).toBeVisible()
    expect(screen.queryByText('Second old page')).not.toBeInTheDocument()
  })
})

describe('plan failure feedback', () => {
  const failure = {
    type: 'dynamic-tool',
    toolCallId: 'plan',
    state: 'output-error',
    input: {},
    errorText: 'Cannot save'
  }
  it.each(['todo_write', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'])(
    'labels canonical %s errors',
    (toolName) => {
      const canonicalTool = toolName.startsWith('Task')
        ? { kind: 'task_control', action: toolName.slice(4).toLowerCase(), rawName: toolName }
        : { kind: 'todo_write', todos: [], rawName: toolName }
      const view = buildView({ ...failure, toolName, callProviderMetadata: { cherry: { canonicalTool } } })
      render(<ToolPartRenderer view={view} />)
      expect(screen.getByText(toolName)).toBeVisible()
      expect(screen.getByText('Failed')).toBeVisible()
      expect(screen.getByRole('alert')).toHaveTextContent('Cannot save')
    }
  )
  it.each(['TodoWrite', 'TaskCreate', 'TaskUpdate'])('labels legacy %s errors', (toolName) => {
    render(<ToolPartRenderer view={buildView({ ...failure, toolName })} />)
    expect(screen.getByText(toolName)).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent('Cannot save')
  })
  it.each([
    {
      toolName: 'TodoWrite',
      canonicalTool: { kind: 'todo_write', todos: [] },
      output: { isError: true, content: 'Cannot save' }
    },
    {
      toolName: 'TaskUpdate',
      canonicalTool: { kind: 'task_control', action: 'update', status: 'failed' },
      output: { error: 'Cannot save' }
    },
    {
      toolName: 'TaskUpdate',
      canonicalTool: { kind: 'task_control', action: 'update' },
      output: { success: false, error: 'Cannot save' }
    },
    {
      toolName: 'TaskUpdate',
      canonicalTool: { kind: 'task_control', action: 'update' },
      output: { success: false, content: 'Task unavailable' },
      expected: 'Task unavailable'
    }
  ])('shows $toolName result errors for $output', ({ toolName, canonicalTool, output, expected = 'Cannot save' }) => {
    const view = buildView({
      type: 'dynamic-tool',
      toolName,
      toolCallId: 'plan',
      state: 'output-available',
      input: {},
      output,
      callProviderMetadata: { cherry: { canonicalTool } }
    })
    render(<ToolPartRenderer view={view} />)
    expect(screen.getByText(toolName)).toBeVisible()
    expect(screen.getByText('Failed')).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent(expected)
  })
  it('discloses builtin todo_write errors without canonical metadata', async () => {
    const user = userEvent.setup()
    render(<ToolPartRenderer view={buildView({ ...failure, type: 'tool-todo_write' })} />)
    await user.click(screen.getByRole('button'))
    expect(await screen.findByText(/Cannot save/)).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
  it('discloses builtin todo_write provider errors without inline output', async () => {
    const user = userEvent.setup()
    const view = buildView({
      type: 'tool-todo_write',
      toolCallId: 'plan',
      state: 'output-available',
      input: {},
      output: { isError: true, metadata: { type: 'provider' }, error: 'Cannot save' }
    })
    render(<ToolPartRenderer view={view} />)
    await user.click(screen.getByRole('button'))
    expect(screen.getByText('Failed')).toBeVisible()
    expect(within(await screen.findByRole('alert')).getByText('Cannot save')).toBeVisible()
  })
})
