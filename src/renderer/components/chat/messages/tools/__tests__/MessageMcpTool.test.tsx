import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { McpToolResponse } from '@renderer/types/mcpTool'
import type { CherryMessagePart } from '@shared/data/types/message'

import { MessagePartsScopeProvider } from '../../blocks/MessagePartsContext'
import MessageMcpTool from '../mcp/MessageMcpTool'
import MessageTools from '../MessageTools'
import { buildToolResponseFromPart } from '../toolResponse'

const mockActions = vi.hoisted(() => vi.fn(() => ({})))
const mockIsToolAutoApproved = vi.hoisted(() => vi.fn(() => false))
const mockHighlightCode = vi.hoisted(() => vi.fn(async (code: string) => `<pre>${code}</pre>`))

vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  useOptionalMessageListActions: () => mockActions(),
  useOptionalMessageListTopicId: () => undefined,
  useOptionalMessageListUi: () => ({ isToolAutoApproved: mockIsToolAutoApproved }),
  useOptionalMessageListUiSelectors: () => ({ isToolAutoApproved: mockIsToolAutoApproved }),
  useMessageRenderConfig: () => ({ messageFont: 'sans-serif', fontSize: 14 })
}))

vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({ setTimeoutTimer: vi.fn() })
}))

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({ highlightCode: mockHighlightCode })
}))

vi.mock('@renderer/components/icons/CopyIcon', () => ({
  default: () => <span data-testid="copy-icon" />
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | { count: number }) => {
      if (key === 'message.tools.linksOmitted' && typeof fallback === 'object') return `Omitted: ${fallback.count}`
      if (key === 'agent.toolPermission.decisionDenied') return 'Denied'
      return typeof fallback === 'string' ? fallback : key
    }
  }),
  initReactI18next: { type: '3rdParty', init: vi.fn() }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })
  }
}))

const createMcpToolResponse = (overrides: Partial<McpToolResponse> = {}): McpToolResponse => ({
  id: 'call-1',
  tool: {
    id: 'CherryBrowser__execute',
    name: 'execute',
    type: 'mcp',
    serverId: 'CherryBrowser',
    serverName: 'CherryBrowser',
    inputSchema: { type: 'object', properties: {}, required: [] }
  },
  arguments: { url: 'https://example.com' },
  status: 'pending',
  response: undefined,
  toolCallId: 'call-1',
  ...overrides
})

describe('MessageMcpTool', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected renderer fetch'))
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (_route, input) => ({
      ok: true,
      data: (input as { imageHint: boolean }).imageHint ? 'data:image/png;base64,aW1hZ2U=' : null
    }))
    // An abort handler is available, so the removed v1 ActionsBar *would* have
    // rendered its destructive abort button — making the absence assertion meaningful.
    mockActions.mockReturnValue({ abortTool: vi.fn() })
    mockIsToolAutoApproved.mockReturnValue(false)
  })

  afterEach(() => {
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  it('keeps a lightweight copy action for completed tool payloads', async () => {
    const copyText = vi.fn()
    mockActions.mockReturnValue({ copyText })

    render(
      <MessageMcpTool
        toolResponse={createMcpToolResponse({
          status: 'done',
          response: { content: [{ type: 'text', text: 'ok' }] }
        })}
      />
    )

    const copyButton = screen.getByRole('button', { name: 'common.copy' })
    const triggerButton = screen.getByRole('button', { name: /CherryBrowser : execute/ })

    expect(copyButton.tagName).toBe('BUTTON')
    expect(triggerButton).not.toContainElement(copyButton)

    fireEvent.click(copyButton)

    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(expect.stringContaining('"url": "https://example.com"'), {
        successMessage: 'message.copied'
      })
    })
  })

  it('keeps a custom rejection reason visible in MCP tool history', () => {
    render(
      <MessageMcpTool
        toolResponse={createMcpToolResponse({
          status: 'cancelled',
          approval: { approved: false, reason: 'Use the read-only endpoint instead' }
        })}
      />
    )

    expect(screen.getByText('Denied')).toBeInTheDocument()
    expect(screen.getByText('Use the read-only endpoint instead')).toBeInTheDocument()
  })

  it('shows the model-facing denial wording when the user gave no reason', () => {
    render(
      <MessageMcpTool toolResponse={createMcpToolResponse({ status: 'cancelled', approval: { approved: false } })} />
    )

    expect(screen.getByText('Denied')).toBeInTheDocument()
    expect(
      screen.getByText(
        "The user doesn't want to proceed with this tool use. The tool use was rejected (it did not run). Wait for the user's instructions instead of retrying it."
      )
    ).toBeInTheDocument()
  })

  it('renders structured tool output that is not an MCP content envelope', async () => {
    const { container } = render(
      <MessageMcpTool
        toolResponse={createMcpToolResponse({
          status: 'done',
          response: {
            status: 'ready',
            tools: [{ name: 'lark-cli', installedVersion: '1.0.77' }]
          }
        })}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: /CherryBrowser : execute/ }))

    await waitFor(() => {
      expect(container.textContent).toContain('"status": "ready"')
      expect(container.textContent).toContain('"installedVersion": "1.0.77"')
    })
  })

  it('keeps all 200 Dify knowledge bases readable in one expansion', async () => {
    const user = userEvent.setup()
    const ids = Array.from({ length: 200 }, (_, index) => `KB-${String(index + 1).padStart(3, '0')}`)
    const description =
      'This knowledge base contains onboarding guides, product documentation, and troubleshooting notes for the support team. ' +
      'It includes procedures for account setup, answers to common customer questions, and examples from resolved support requests. ' +
      'The team reviews these materials regularly and links each procedure to its source documents.'
    const entries = ids.map((id) => `- **Knowledge Base ${id.slice(3)}** (ID: ${id})\n  ${description}`)
    const text = `### Available Knowledge Bases:\n\n${entries.join('\n')}`
    const toolResponse = createMcpToolResponse({
      status: 'done',
      response: { content: [{ type: 'text', text }] }
    })
    const { container } = render(
      <MessageMcpTool
        toolResponse={{
          ...toolResponse,
          tool: { ...toolResponse.tool, serverName: '@cherry/dify-knowledge', name: 'list_knowledges' }
        }}
      />
    )
    const trigger = screen.getByRole('button', { name: /@cherry\/dify-knowledge : list_knowledges/ })

    await user.click(trigger)

    expect(await screen.findByText('message.tools.sections.response')).toBeVisible()
    expect(container.textContent?.match(/KB-\d{3}/g)).toEqual(ids)
    expect(screen.queryByText(/message\.tools\.truncated/)).toBeNull()
    expect(mockHighlightCode).not.toHaveBeenCalled()

    await user.click(trigger)

    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText(/KB-200/)).not.toBeInTheDocument()
  })

  it('renders the full 50,001-character inline result without syntax highlighting', async () => {
    const user = userEvent.setup()
    const text = 'a'.repeat(49_992) + 'END_50001'
    const { container } = render(
      <MessageMcpTool
        toolResponse={createMcpToolResponse({ status: 'done', response: { content: [{ type: 'text', text }] } })}
      />
    )

    await user.click(screen.getByRole('button', { name: /CherryBrowser : execute/ }))

    expect(await screen.findByText('message.tools.sections.response')).toBeVisible()
    expect(container.textContent?.endsWith('END_50001')).toBe(true)
    expect(container.textContent?.includes(text)).toBe(true)
    expect(screen.queryByText(/message\.tools\.truncated/)).toBeNull()
    expect(mockHighlightCode).not.toHaveBeenCalled()
  })

  it('keeps syntax highlighting for a 50,000-character inline result', async () => {
    const user = userEvent.setup()
    const text = 'b'.repeat(49_991) + 'END_50000'
    render(
      <MessageMcpTool
        toolResponse={createMcpToolResponse({ status: 'done', response: { content: [{ type: 'text', text }] } })}
      />
    )

    await user.click(screen.getByRole('button', { name: /CherryBrowser : execute/ }))

    expect(await screen.findByText(/END_50000/)).toBeVisible()
    expect(screen.queryByText(/message\.tools\.truncated/)).toBeNull()
    expect(mockHighlightCode).toHaveBeenCalledWith(text, 'json')
  })

  it('shows an image and its summary from a completed Agent MCP part without result metadata', async () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT9sAAAAASUVORK5CYII='
    const toolResponse = buildToolResponseFromPart({
      type: 'dynamic-tool',
      toolCallId: 'call-image',
      toolName: 'mcp__images__generate',
      state: 'output-available',
      input: {},
      output: {
        content: [
          { type: 'text', text: 'Image generated' },
          { type: 'image', data: png, mimeType: 'image/png' }
        ]
      }
    })
    if (toolResponse?.tool.type !== 'mcp') throw new Error('Expected an MCP tool')

    render(<MessageTools toolResponse={toolResponse} />)
    await userEvent.setup().click(screen.getByRole('button', { name: /images : generate/ }))

    expect(await screen.findByRole('img', { name: 'message.tools.output_image_alt' })).toHaveAttribute(
      'src',
      `data:image/png;base64,${png}`
    )
    expect(await screen.findByText('Image generated')).toBeVisible()
  })

  it('keeps the JSON preview for unwrapped results containing audio', async () => {
    const { container } = render(
      <MessageMcpTool
        toolResponse={createMcpToolResponse({
          status: 'done',
          response: [{ type: 'audio', data: 'YXVkaW8=', mimeType: 'audio/wav' }]
        })}
      />
    )

    await userEvent.setup().click(screen.getByRole('button', { name: /CherryBrowser : execute/ }))
    await waitFor(() => expect(container).toHaveTextContent('"mimeType": "audio/wav"'))
  })

  it('previews links in MCP text and resource blocks without displaying their JSON', async () => {
    const user = userEvent.setup()
    render(
      <MessageMcpTool
        toolResponse={createMcpToolResponse({
          status: 'done',
          response: {
            content: [
              { type: 'text', text: '"https://example.com/result.png?signature=abc"' },
              { type: 'text', text: 'https://example.com/docs' },
              {
                type: 'resource_link',
                uri: 'https://example.com/download?id=1',
                name: 'Generated image',
                mimeType: 'image/webp'
              }
            ]
          }
        })}
      />
    )
    await user.click(screen.getByRole('button', { name: /CherryBrowser : execute/ }))

    expect(await screen.findByRole('img', { name: 'Generated image' })).toHaveAttribute(
      'src',
      'data:image/png;base64,aW1hZ2U='
    )
    expect(await screen.findByRole('img', { name: 'message.tools.sections.output' })).toHaveAttribute(
      'src',
      'data:image/png;base64,aW1hZ2U='
    )
    expect(screen.getByRole('link', { name: 'https://example.com/docs' })).toHaveAttribute(
      'href',
      'https://example.com/docs'
    )
    expect(screen.queryByText('"https://example.com/result.png?signature=abc"')).not.toBeInTheDocument()
  })

  it('previews a direct URL result outside an MCP envelope', async () => {
    const user = userEvent.setup()
    render(
      <MessageMcpTool
        toolResponse={createMcpToolResponse({ status: 'done', response: 'https://example.com/result.webp' })}
      />
    )
    await user.click(screen.getByRole('button', { name: /CherryBrowser : execute/ }))
    expect(await screen.findByRole('img')).toHaveAttribute('src', 'data:image/png;base64,aW1hZ2U=')
    expect(screen.queryByText('"https://example.com/result.webp"')).not.toBeInTheDocument()
  })
  it('previews a large URL array inside an MCP text block without exceeding the argument limit', async () => {
    const user = userEvent.setup()
    const urls = Array.from({ length: 200000 }, (_, index) => `https://example.com/large-mcp/${index}`)
    render(
      <MessageMcpTool
        toolResponse={createMcpToolResponse({
          status: 'done',
          response: { content: [{ type: 'text', text: JSON.stringify(urls) }] }
        })}
      />
    )
    await user.click(screen.getByRole('button', { name: /CherryBrowser : execute/ }))
    expect(await screen.findByText('Omitted: 199980')).toBeInTheDocument()
    expect(screen.getAllByRole('link')).toHaveLength(20)
    expect(screen.getByRole('link', { name: urls[0] })).toHaveAttribute('href', urls[0])
    expect(screen.getByRole('link', { name: urls[19] })).toHaveAttribute('href', urls[19])
    expect(screen.queryByRole('link', { name: urls[20] })).not.toBeInTheDocument()
  })

  it('caps previews across MCP blocks and reports the omitted count', async () => {
    const user = userEvent.setup()
    render(
      <MessageMcpTool
        toolResponse={createMcpToolResponse({
          status: 'done',
          response: {
            content: Array.from({ length: 25 }, (_, index) => ({
              type: 'resource_link',
              name: `Link ${index}`,
              uri: `https://example.com/capped/${index}`,
              mimeType: 'text/html'
            }))
          }
        })}
      />
    )
    await user.click(screen.getByRole('button', { name: /CherryBrowser : execute/ }))
    expect(await screen.findByText('Omitted: 5')).toBeInTheDocument()
    expect(screen.getAllByRole('link')).toHaveLength(20)
    expect(screen.queryByRole('link', { name: 'Link 20' })).not.toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('hides the tool card while its scoped tool part is awaiting approval', () => {
    const part: CherryMessagePart = {
      type: 'dynamic-tool',
      toolName: 'mcp__CherryBrowser__execute',
      toolCallId: 'call-1',
      state: 'approval-requested',
      approval: { id: 'approval-1' },
      input: { url: 'https://example.com' }
    } as never

    const { container } = render(
      <MessagePartsScopeProvider messageId="message-1" parts={[part]}>
        <MessageMcpTool toolResponse={createMcpToolResponse({ status: 'pending', toolCallId: 'call-1' })} />
      </MessagePartsScopeProvider>
    )

    expect(container.firstChild).toBeNull()
  })
})
