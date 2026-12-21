import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { ipcApi } from '@renderer/ipc'
import type { CherryMessagePart } from '@shared/data/types/message'
import { aiRequestSchemas } from '@shared/ipc/schemas/ai'

import { MessagePartsScopeProvider } from '../../blocks/MessagePartsContext'
import { ToolPartRenderer } from '../frame/ToolPartRenderer'
import MessageMcpTool from '../mcp/MessageMcpTool'
import { projectToolCall } from '../model/projectToolCall'
import type { ToolCallView, ToolExecutionState } from '../model/toolCallView'

const mockActions = vi.hoisted(() => vi.fn(() => ({})))
const mockTopicId = vi.hoisted(() => vi.fn<() => string | undefined>(() => undefined))
const mockIsToolAutoApproved = vi.hoisted(() => vi.fn(() => false))
const mockHighlightCode = vi.hoisted(() => vi.fn(async (code: string) => `<pre>${code}</pre>`))

vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  useOptionalMessageListActions: () => mockActions(),
  useOptionalMessageListTopicId: () => mockTopicId(),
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

function createMcpToolView(
  overrides: {
    id?: string
    serverName?: string
    toolName?: string
    input?: unknown
    rawOutput?: unknown
    execution?: ToolExecutionState
    approval?: ToolCallView['approval']
  } = {}
): ToolCallView {
  const serverName = overrides.serverName ?? 'CherryBrowser'
  const toolName = overrides.toolName ?? 'execute'
  const hasRawOutput = 'rawOutput' in overrides
  return {
    id: overrides.id ?? 'call-1',
    identity: {
      toolCallId: overrides.id ?? 'call-1',
      wireName: `${serverName}__${toolName}`,
      displayName: toolName,
      toolType: 'mcp',
      mcp: {
        serverId: serverName,
        serverName,
        toolName
      }
    },
    input: overrides.input ?? { url: 'https://example.com' },
    execution:
      overrides.execution ??
      (hasRawOutput
        ? { phase: 'done', output: { storage: 'inline', raw: overrides.rawOutput, isError: false } }
        : { phase: 'running' }),
    ...(overrides.approval ? { approval: overrides.approval } : {}),
    turnEnded: false
  }
}

describe('MessageMcpTool', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected renderer fetch'))
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (_route, input) => ({
      ok: true,
      data: (input as { imageHint: boolean }).imageHint ? 'data:image/png;base64,aW1hZ2U=' : null
    }))
    mockActions.mockReturnValue({ abortTool: vi.fn() })
    mockTopicId.mockReturnValue(undefined)
    mockIsToolAutoApproved.mockReturnValue(false)
  })

  afterEach(() => {
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  it('keeps a lightweight copy action for completed tool payloads', async () => {
    const copyText = vi.fn()
    mockActions.mockReturnValue({ copyText })

    render(<MessageMcpTool view={createMcpToolView({ rawOutput: { content: [{ type: 'text', text: 'ok' }] } })} />)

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

  const ref = { topicId: 'topic', messageId: 'message', toolCallId: 'call' }
  const text = { type: 'text', text: 'Screenshot' }
  const image = {
    type: 'image',
    mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
  }
  const uri = 'cherry-media://tool-result/topic/message/call/0'
  const preview = {
    isError: false,
    content: [text, { type: 'resource_link', uri, name: 'image', mimeType: image.mimeType }]
  }
  const full = { isError: false, content: [text, image] }
  const missing = {
    isError: false,
    content: [text, { type: 'image_ref', fileEntryId: 'fe-img', mimeType: image.mimeType, bytes: 69 }]
  }

  it('copies each duplicate call with its own input and full result', async () => {
    const user = userEvent.setup()
    const copyText = vi.fn()
    mockActions.mockReturnValue({ copyText })
    const first = { isError: false, content: [{ type: 'text', text: 'A' }] }
    const base = {
      type: 'dynamic-tool',
      toolName: 'mcp__example__lookup',
      toolCallId: ref.toolCallId,
      state: 'output-available'
    } as const
    const one = projectToolCall({ ...base, input: { step: 1 }, output: first })!
    const two = projectToolCall({
      ...base,
      input: { step: 2 },
      output: preview,
      resultProviderMetadata: { cherry: { projectedToolMediaRef: { ...ref, partIndex: 1, partDigest: 'digest-B' } } }
    })!
    const request = vi.mocked(window.api.ipcApi.request)
    request.mockImplementation(async (_, input) => {
      const parsed = aiRequestSchemas['ai.tool.get_result'].input.parse(input)
      return {
        ok: true,
        data: {
          status: 'ready',
          purpose: 'full',
          output: parsed.partIndex === 1 && parsed.partDigest === 'digest-B' ? full : first
        }
      }
    })
    render(
      <>
        <MessageMcpTool view={one} />
        <MessageMcpTool view={two} />
      </>
    )
    const buttons = screen.getAllByRole('button', { name: 'common.copy' })
    await user.click(buttons[0])
    expect(JSON.parse(copyText.mock.lastCall![0])).toEqual({ params: { step: 1 }, response: first })
    expect(request).not.toHaveBeenCalledWith('ai.tool.get_result', expect.anything())
    await user.click(buttons[1])
    await waitFor(() => expect(copyText).toHaveBeenCalledTimes(2))
    expect(JSON.parse(copyText.mock.lastCall![0])).toEqual({ params: { step: 2 }, response: full })
    expect(request).toHaveBeenCalledWith('ai.tool.get_result', {
      ...ref,
      partIndex: 1,
      partDigest: 'digest-B',
      purpose: 'full'
    })
  })

  it('copies only the original input and preview when a shifted Chat slot is unavailable', async () => {
    const copyText = vi.fn()
    mockActions.mockReturnValue({ copyText })
    const stale = { ...ref, partIndex: 1, partDigest: 'digest-A' }
    const view = projectToolCall({
      type: 'dynamic-tool',
      toolName: 'mcp__example__lookup',
      toolCallId: ref.toolCallId,
      input: { id: 'A' },
      state: 'output-available',
      output: preview,
      resultProviderMetadata: { cherry: { projectedToolMediaRef: stale } }
    })!
    const request = vi.mocked(window.api.ipcApi.request)
    request.mockResolvedValue({ ok: true, data: { status: 'unavailable' } })
    render(<MessageMcpTool view={view} />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'common.copy' }))
    await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1))
    expect(request).toHaveBeenCalledWith('ai.tool.get_result', { ...stale, purpose: 'full' })
    expect(JSON.parse(copyText.mock.lastCall![0])).toEqual({ params: { id: 'A' }, response: preview })
  })

  it.each([
    { state: 'ready', response: full },
    { state: 'missing image', response: missing },
    { state: 'unavailable', response: preview },
    { state: 'IPC failure', response: preview }
  ])('previews an archived image and copies the best available result ($state)', async ({ state, response }) => {
    const user = userEvent.setup()
    const copyText = vi.fn()
    mockActions.mockReturnValue({ copyText })
    const input = { query: 'sample' }
    const view = projectToolCall({
      type: 'dynamic-tool',
      toolName: 'mcp__example__lookup',
      toolCallId: ref.toolCallId,
      input,
      state: 'output-available',
      output: preview,
      resultProviderMetadata: { cherry: { projectedToolMediaRef: ref } }
    })!
    render(<MessageMcpTool view={view} />)
    await user.click(screen.getByRole('button', { name: /lookup/ }))
    expect(await screen.findByRole('img')).toHaveAttribute('src', uri)
    const request = vi.mocked(window.api.ipcApi.request)
    expect(request).not.toHaveBeenCalledWith('ai.tool.get_result', expect.anything())
    if (state === 'IPC failure') request.mockRejectedValue(new Error('offline'))
    else
      request.mockResolvedValue({
        ok: true,
        data:
          state === 'unavailable' ? { status: 'unavailable' } : { status: 'ready', purpose: 'full', output: response }
      })
    await user.click(screen.getByRole('button', { name: 'common.copy' }))
    await waitFor(() => expect(copyText).toHaveBeenCalled())
    expect(JSON.parse(copyText.mock.lastCall![0])).toEqual({ params: input, response })
    expect(request).toHaveBeenCalledWith('ai.tool.get_result', { ...ref, purpose: 'full' })
  })

  it.each([full, { content: [text] }, preview])(
    'copies unmarked inline content without fetching a result (%#)',
    async (rawOutput) => {
      const copyText = vi.fn()
      mockActions.mockReturnValue({ copyText })
      render(<MessageMcpTool view={createMcpToolView({ rawOutput })} />)
      await userEvent.setup().click(screen.getByRole('button', { name: 'common.copy' }))
      expect(JSON.parse(copyText.mock.lastCall![0]).response).toEqual(rawOutput)
      expect(window.api.ipcApi.request).not.toHaveBeenCalledWith('ai.tool.get_result', expect.anything())
    }
  )

  it('copies the full legacy deferred image', async () => {
    const copyText = vi.fn()
    mockActions.mockReturnValue({ copyText })
    const output = { content: [{ ...image, data: 'AAAA'.repeat(9000) }] }
    vi.mocked(window.api.ipcApi.request).mockResolvedValue({
      ok: true,
      data: { status: 'ready', purpose: 'full', output }
    })
    render(<MessageMcpTool view={createMcpToolView({ rawOutput: { $deferredToolResult: ref } })} />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'common.copy' }))
    expect(JSON.parse(copyText.mock.lastCall![0]).response).toEqual(output)
  })

  it.each([false, true])('shows plain response text and only copies raw output (deferred: %s)', async (deferred) => {
    const { act } = await import('@testing-library/react')
    const copyText = vi.fn()
    mockActions.mockReturnValue({ copyText })
    const ref = { topicId: 'topic', messageId: 'message', toolCallId: 'call' }
    const raw = { isError: true, content: [{ type: 'text', text: 'Original error' }] }
    const input = { query: 'sample' }
    const view = projectToolCall({
      type: 'dynamic-tool',
      toolName: 'mcp__example__lookup',
      toolCallId: ref.toolCallId,
      input,
      state: 'output-error',
      errorText: 'Original error',
      ...(deferred ? { resultProviderMetadata: { cherry: { deferredToolOutput: { $deferredToolResult: ref } } } } : {})
    })!
    vi.mocked(window.api.ipcApi.request).mockResolvedValue({
      ok: true,
      data: { status: 'ready', purpose: 'full', output: raw }
    })
    const text = 'Explanation\n- <details>'
    vi.useFakeTimers()
    try {
      render(<MessageMcpTool view={view} responseText={text} />)
      fireEvent.click(screen.getByRole('button', { name: /lookup/ }))
      // Flush each effect before advancing the next timer for mount, reveal and highlighting.
      for (const delay of [40, 220, 500]) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(delay)
        })
      }
      expect(mockHighlightCode).not.toHaveBeenCalled()
      const heading = screen.getByText('message.tools.sections.response')
      const section = heading.parentElement!
      expect(within(section).getByText((_, node) => node?.textContent === text)).toBeVisible()
      expect(screen.queryByText('Original error')).not.toBeInTheDocument()
      expect(window.api.ipcApi.request).not.toHaveBeenCalledWith('ai.tool.get_result', expect.anything())
      fireEvent.click(screen.getByRole('button', { name: 'common.copy' }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(JSON.parse(copyText.mock.lastCall![0])).toEqual({ params: input, response: raw })
      if (deferred)
        expect(window.api.ipcApi.request).toHaveBeenCalledWith('ai.tool.get_result', { ...ref, purpose: 'full' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a custom rejection reason visible in MCP tool history', () => {
    render(
      <MessageMcpTool
        view={createMcpToolView({
          execution: { phase: 'denied', reason: 'Use the read-only endpoint instead' },
          approval: { approved: false, reason: 'Use the read-only endpoint instead' }
        })}
      />
    )

    expect(screen.getByText('Denied')).toBeInTheDocument()
    expect(screen.getByText('Use the read-only endpoint instead')).toBeInTheDocument()
  })

  it('shows the model-facing denial wording when the user gave no reason', () => {
    render(
      <MessageMcpTool
        view={createMcpToolView({
          execution: { phase: 'denied' },
          approval: { approved: false }
        })}
      />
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
        view={createMcpToolView({
          rawOutput: {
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
    const view = createMcpToolView({
      serverName: '@cherry/dify-knowledge',
      toolName: 'list_knowledges',
      rawOutput: { content: [{ type: 'text', text }] }
    })
    const { container } = render(<MessageMcpTool view={view} />)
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
      <MessageMcpTool view={createMcpToolView({ rawOutput: { content: [{ type: 'text', text }] } })} />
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
    render(<MessageMcpTool view={createMcpToolView({ rawOutput: { content: [{ type: 'text', text }] } })} />)

    await user.click(screen.getByRole('button', { name: /CherryBrowser : execute/ }))

    expect(await screen.findByText(/END_50000/)).toBeVisible()
    expect(screen.queryByText(/message\.tools\.truncated/)).toBeNull()
    expect(mockHighlightCode).toHaveBeenCalledWith(text, 'json')
  })

  it('shows an image and its summary from a completed Agent MCP part without result metadata', async () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT9sAAAAASUVORK5CYII='
    const view = projectToolCall({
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
    } as unknown as CherryMessagePart)
    if (!view) throw new Error('Expected ToolCallView')

    render(<ToolPartRenderer view={view} />)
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
        view={createMcpToolView({ rawOutput: [{ type: 'audio', data: 'YXVkaW8=', mimeType: 'audio/wav' }] })}
      />
    )

    await userEvent.setup().click(screen.getByRole('button', { name: /CherryBrowser : execute/ }))
    await waitFor(() => expect(container).toHaveTextContent('"mimeType": "audio/wav"'))
  })

  it('previews links in MCP text and resource blocks without displaying their JSON', async () => {
    const user = userEvent.setup()
    render(
      <MessageMcpTool
        view={createMcpToolView({
          rawOutput: {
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
    render(<MessageMcpTool view={createMcpToolView({ rawOutput: 'https://example.com/result.webp' })} />)
    await user.click(screen.getByRole('button', { name: /CherryBrowser : execute/ }))
    expect(await screen.findByRole('img')).toHaveAttribute('src', 'data:image/png;base64,aW1hZ2U=')
    expect(screen.queryByText('"https://example.com/result.webp"')).not.toBeInTheDocument()
  })

  it('previews a large URL array inside an MCP text block without exceeding the argument limit', async () => {
    const user = userEvent.setup()
    const urls = Array.from({ length: 200000 }, (_, index) => `https://example.com/large-mcp/${index}`)
    render(
      <MessageMcpTool
        view={createMcpToolView({ rawOutput: { content: [{ type: 'text', text: JSON.stringify(urls) }] } })}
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
        view={createMcpToolView({
          rawOutput: {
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
        <MessageMcpTool view={createMcpToolView({ execution: { phase: 'awaiting-approval' } })} />
      </MessagePartsScopeProvider>
    )

    expect(container.firstChild).toBeNull()
  })

  it('renders live detached MCP task status bar, updates via DataApi, and cancels on click', async () => {
    const user = userEvent.setup()
    const listeners = new Map<string, Set<(data: unknown) => void>>()
    const defaultQueryImpl = mockUseQuery.getMockImplementation()
    let currentDetail: any = {
      id: 'task-42',
      serverId: 'srv-docs',
      serverName: 'Docs MCP',
      remoteTaskId: 'rem-42',
      toolName: 'ocr_pdf',
      agentId: null,
      sessionId: 'sess-1',
      topicId: null,
      status: 'working',
      statusMessage: 'Page 2 of 10',
      pollIntervalMs: 1000,
      ttlMs: 30000,
      expiresAt: null,
      detached: true,
      questionDigest: null,
      pendingInputRequests: null,
      result: null,
      errorText: null,
      createdAt: 1,
      updatedAt: 1
    }
    try {
      mockUseQuery.mockImplementation((path: any) => {
        const [, bump] = useState(0)
        if (path === '/mcp-tasks/:id') {
          return {
            data: currentDetail,
            isLoading: false,
            isRefreshing: false,
            error: undefined,
            refetch: vi.fn(async () => {
              bump((n) => n + 1)
              return currentDetail
            }),
            mutate: vi.fn()
          }
        }
        return defaultQueryImpl ? defaultQueryImpl(path) : ({ data: undefined, isLoading: false } as any)
      })
      vi.spyOn(dataApiService, 'get').mockImplementation(async (path: string) =>
        path === '/mcp-tasks/task-42' ? currentDetail : null
      )
      const requestSpy = vi.spyOn(ipcApi, 'request').mockImplementation(async (route: string) => {
        if (route === 'mcp.task.cancel') return true
        return null
      })
      vi.spyOn(ipcApi, 'on').mockImplementation((event, callback) => {
        const handlers = listeners.get(event) ?? new Set()
        handlers.add(callback)
        listeners.set(event, handlers)
        return () => handlers.delete(callback)
      })

      render(
        <MessageMcpTool
          view={createMcpToolView({
            serverName: 'Docs MCP',
            toolName: 'ocr_pdf',
            rawOutput: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    mcpTask: {
                      taskId: 'task-42',
                      serverName: 'Docs MCP',
                      toolName: 'ocr_pdf',
                      status: 'working',
                      statusMessage: 'Working in background',
                      detached: true
                    }
                  })
                }
              ]
            }
          })}
        />
      )

      const statusBar = await screen.findByTestId('detached-mcp-task-task-42')
      expect(statusBar).toBeInTheDocument()
      await waitFor(() => expect(screen.getByText('Page 2 of 10')).toBeInTheDocument())

      await user.click(within(statusBar).getByRole('button', { name: 'settings.mcp.tasks.cancel' }))
      expect(requestSpy).toHaveBeenCalledWith('mcp.task.cancel', { taskId: 'task-42' })

      currentDetail = {
        ...currentDetail,
        status: 'completed',
        statusMessage: 'Done 10/10'
      }
      await act(async () => {
        MockUseDataApiUtils.emitDataChange([
          { endpoint: '/mcp-tasks/:id', routeParams: { id: 'task-42' }, entityIds: ['task-42'] }
        ])
      })
      expect(screen.getByText('Done 10/10')).toBeInTheDocument()
    } finally {
      if (defaultQueryImpl) mockUseQuery.mockImplementation(defaultQueryImpl)
      MockUseDataApiUtils.resetMocks()
    }
  })

  it('filters mcp.tool.call_progress status updates by topicId when scoped', async () => {
    const listeners = new Map<string, Set<(data: unknown) => void>>()
    vi.spyOn(ipcApi, 'on').mockImplementation((event, callback) => {
      const handlers = listeners.get(event) ?? new Set()
      handlers.add(callback)
      listeners.set(event, handlers)
      return () => handlers.delete(callback)
    })
    mockTopicId.mockReturnValue('topic-A')

    render(<MessageMcpTool view={createMcpToolView({ id: 'shared-call-1', serverName: 'Docs', toolName: 'ocr' })} />)

    await act(async () => {
      listeners
        .get('mcp.tool.call_progress')
        ?.forEach((fn) =>
          fn({ callId: 'shared-call-1', topicId: 'topic-B', progress: -1, statusMessage: 'Leak from B' })
        )
    })
    expect(screen.queryByText(/Leak from B/)).not.toBeInTheDocument()

    await act(async () => {
      listeners
        .get('mcp.tool.call_progress')
        ?.forEach((fn) =>
          fn({ callId: 'shared-call-1', topicId: 'topic-A', progress: -1, statusMessage: 'Own topic A' })
        )
    })
    expect(screen.getByText(/Own topic A/)).toBeInTheDocument()
  })
})
