import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import i18n from 'i18next'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import MessageMetaTool from '../meta/MessageMetaTool'
import { projectToolCall } from '../model/projectToolCall'
import type { ToolCallView } from '../model/toolCallView'

const mockActions = vi.hoisted(() => vi.fn(() => ({})))

vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  useOptionalMessageListActions: () => mockActions(),
  useOptionalMessageListTopicId: () => undefined
}))

vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({ setTimeoutTimer: vi.fn() })
}))

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({ highlightCode: vi.fn(async () => '') })
}))

function createMetaToolView(
  overrides: {
    name?: string
    input?: unknown
    output?: unknown
  } = {}
): ToolCallView {
  const name = overrides.name ?? 'tool_search'
  const raw = overrides.output !== undefined ? overrides.output : { tools: [] }
  return {
    id: 'meta-call-1',
    identity: {
      toolCallId: 'meta-call-1',
      wireName: name,
      displayName: name,
      toolType: 'builtin'
    },
    input: overrides.input ?? { query: 'browser', namespace: 'mcp:test' },
    execution: {
      phase: 'done',
      output: { storage: 'inline', raw, isError: false }
    },
    turnEnded: false
  }
}

let originalLanguage: string

beforeAll(async () => {
  originalLanguage = i18n.language
  await i18n.changeLanguage('zh-CN')
})

afterAll(async () => {
  await i18n.changeLanguage(originalLanguage)
})

describe('MessageMetaTool', () => {
  it('copies the original tool_invoke media using its archived part identity', async () => {
    const copyText = vi.fn()
    mockActions.mockReturnValue({ copyText })
    const ref = { topicId: 'agent-session:s', messageId: 'msg', toolCallId: 'call', partId: 'part' }
    const input = { name: 'capture', args: {} }
    const output = { content: [{ type: 'audio', mimeType: 'audio/wav', data: 'AQID' }] }
    vi.mocked(window.api.ipcApi.request).mockResolvedValueOnce({
      ok: true,
      data: { status: 'ready', purpose: 'full', output }
    })
    const view = projectToolCall({
      type: 'dynamic-tool',
      toolName: 'tool_invoke',
      toolCallId: ref.toolCallId,
      input,
      state: 'output-available',
      output: { content: [{ type: 'text', text: '[Audio: audio/wav]' }] },
      resultProviderMetadata: { cherry: { projectedToolMediaRef: ref } }
    })!
    render(<MessageMetaTool view={view} />)
    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    await waitFor(() => expect(copyText).toHaveBeenCalled())
    expect(JSON.parse(copyText.mock.lastCall![0])).toEqual({ args: input, response: output })
    expect(window.api.ipcApi.request).toHaveBeenCalledWith('ai.tool.get_result', { ...ref, purpose: 'full' })
  })

  it('keeps a lightweight copy action for completed tool payloads', async () => {
    const copyText = vi.fn()
    mockActions.mockReturnValue({ copyText })

    render(<MessageMetaTool view={createMetaToolView()} />)

    const copyButton = screen.getByRole('button', { name: '复制' })
    const triggerButton = screen.getByRole('button', { name: /tool_search/ })

    expect(copyButton.tagName).toBe('BUTTON')
    expect(triggerButton).not.toContainElement(copyButton)

    fireEvent.click(copyButton)

    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(expect.stringContaining('"query": "browser"'), {
        successMessage: '已复制'
      })
    })
    expect(screen.getByText('已复制')).toBeInTheDocument()
  })

  async function expandCard(name: RegExp) {
    fireEvent.click(screen.getByRole('button', { name }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-expanded', 'true')
    })
  }

  it('shows tools loaded by native Pi search instead of an empty result', async () => {
    render(<MessageMetaTool view={createMetaToolView({ output: { loaded: ['mcp__cherry_tools__web_search'] } })} />)
    await expandCard(/tool_search/)
    expect(await screen.findByText('mcp__cherry_tools__web_search')).toBeTruthy()
    expect(screen.queryByText('没有匹配的工具。')).toBeNull()
  })

  it('shows the native Code Mode script and its output', async () => {
    render(
      <MessageMetaTool
        view={createMetaToolView({
          name: 'codemode',
          input: { code: 'text(42)' },
          output: 'Script completed\n42'
        })}
      />
    )
    await expandCard(/codemode/)
    expect(await screen.findByText('text(42)')).toBeTruthy()
    expect(screen.getByText(/Script completed/)).toBeTruthy()
  })

  it('shows submitted code and execution output for canonical pi:codemode calls', async () => {
    const view: ToolCallView = {
      ...createMetaToolView({
        name: 'codemode',
        input: { description: 'Count source files', code: 'const n = 42\nreturn n' },
        output: { result: { count: 42 }, logs: ['scanned'] }
      }),
      canonical: {
        kind: 'custom',
        customType: 'pi:codemode',
        payload: { description: 'Count source files', code: 'const n = 42\nreturn n' },
        fallback: {
          kind: 'generic',
          name: 'codemode',
          title: 'Count source files',
          category: 'shell',
          blocks: [{ type: 'code', code: 'const n = 42\nreturn n', language: 'typescript' }]
        }
      }
    }
    render(<MessageMetaTool view={view} />)
    await expandCard(/codemode · Count source files/)
    expect(await screen.findByText(/const n = 42/)).toBeTruthy()
    expect(screen.getByText('scanned')).toBeTruthy()
    expect(screen.getByText(/"count": 42/)).toBeTruthy()
  })
})
