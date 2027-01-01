import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { CompactLivePreviewContext } from '../../hooks/useMessageDisclosureState'
import MessageMetaTool from '../meta/MessageMetaTool'
import type { ToolCallView } from '../model/toolCallView'

const mockActions = vi.hoisted(() => vi.fn(() => ({})))

vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  useOptionalMessageFileActions: () => undefined,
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

  it.each([
    {
      label: 'arguments with the first path',
      input: { arguments: { path: '/work/notes/first.md' } },
      expectedPath: '/work/notes/first.md',
      ignoredPath: undefined
    },
    {
      label: 'arguments with the second path',
      input: { arguments: { path: '/work/notes/second.md' } },
      expectedPath: '/work/notes/second.md',
      ignoredPath: undefined
    },
    {
      label: 'the params alias',
      input: { params: { path: '/work/notes/alias.md' } },
      expectedPath: '/work/notes/alias.md',
      ignoredPath: undefined
    },
    {
      label: 'arguments taking precedence over params',
      input: {
        arguments: { path: '/work/notes/actual.md' },
        params: { path: '/work/notes/ignored.md' }
      },
      expectedPath: '/work/notes/actual.md',
      ignoredPath: '/work/notes/ignored.md'
    },
    {
      label: 'empty arguments taking precedence over params',
      input: { arguments: {}, params: { path: '/work/notes/unused.md' } },
      expectedPath: undefined,
      ignoredPath: '/work/notes/unused.md'
    }
  ])('shows the executed input and output for $label after remount', async ({ input, expectedPath, ignoredPath }) => {
    const user = userEvent.setup()
    const savedView = JSON.stringify(
      createMetaToolView({
        name: 'tool_invoke',
        input: { name: 'notes__read_file', ...input },
        output: { content: [{ type: 'text', text: 'Work note contents' }] }
      })
    )

    for (let mount = 0; mount < 2; mount += 1) {
      const { unmount } = render(<MessageMetaTool view={JSON.parse(savedView)} />)
      await user.click(screen.getByRole('button', { name: /tool_invoke/ }))

      if (expectedPath) expect(await screen.findByText(expectedPath)).toBeVisible()
      if (ignoredPath) expect(screen.queryByText(ignoredPath)).not.toBeInTheDocument()
      expect(screen.getByText(/Work note contents/)).toBeVisible()
      unmount()
    }
  })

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

  it('stays single-line while in flight inside CompactLivePreviewContext and opens on click', async () => {
    const view: ToolCallView = {
      ...createMetaToolView({
        name: 'codemode',
        input: { code: 'console.log("running")' }
      }),
      execution: { phase: 'running' }
    }
    render(
      <CompactLivePreviewContext value={true}>
        <MessageMetaTool view={view} />
      </CompactLivePreviewContext>
    )
    const trigger = screen.getByRole('button', { name: /codemode/ })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText(/console\.log/)).toBeNull()

    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(await screen.findByText(/console\.log/)).toBeTruthy()
  })

  it('promotes user-audience multimedia outside tool_invoke and renders remaining resources cleanly in the expanded body', async () => {
    const view = createMetaToolView({
      name: 'tool_invoke',
      input: { name: 'workspace__config', arguments: { action: 'add_channel', type: 'wechat' } },
      output: {
        content: [
          { type: 'text', text: 'Scan QR with WeChat.' },
          { type: 'image', data: 'UE5HREFUQQ==', mimeType: 'image/png', annotations: { audience: ['user'] } },
          { type: 'audio', data: 'UklGRg==', mimeType: 'audio/wav', annotations: { audience: ['user'] } },
          {
            type: 'resource',
            resource: { uri: 'file:///tmp/auth.pdf', mimeType: 'application/pdf', blob: 'JVBERi0xLjQ=' }
          }
        ]
      }
    })
    const { container } = render(<MessageMetaTool view={view} />)

    // User-audience image & audio render standalone below the collapsed tool_invoke row.
    expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,UE5HREFUQQ==')
    expect(screen.queryByRole('link', { name: i18n.t('common.download') })).toBeNull()
    await vi.waitFor(() => expect(container.querySelector('audio')).toBeTruthy())

    // Expanding shows clean text + PDF attachment without duplicating the promoted image or leaking base64.
    await expandCard(/tool_invoke · workspace__config/)
    expect(await screen.findByText('Scan QR with WeChat.')).toBeTruthy()
    expect(screen.getByRole('link', { name: i18n.t('common.download') })).toHaveAttribute('download', 'auth.pdf')
    expect(screen.getAllByRole('img')).toHaveLength(1)
    expect(screen.queryByText(/UE5HREFUQQ==/)).toBeNull()
  })

  it('requests full original binary MCP payload when copying a projected tool_invoke result', async () => {
    const copyText = vi.fn()
    mockActions.mockReturnValue({ copyText, notifyError: vi.fn() })
    const fullOutput = {
      content: [{ type: 'audio', data: 'UklGRg==', mimeType: 'audio/wav' }]
    }
    const ipcRequest = vi.spyOn(window.api.ipcApi, 'request').mockResolvedValueOnce({
      ok: true,
      data: { status: 'ready', purpose: 'full', output: fullOutput }
    })

    const view = createMetaToolView({
      name: 'tool_invoke',
      input: { name: 'ext_tts__speak', arguments: { text: 'hello' } },
      output: {
        content: [
          {
            type: 'resource_link',
            uri: 'cherry-media://tool-result/topic-9/msg-9/meta-call-1/blob/0?part=p9',
            name: 'audio',
            mimeType: 'audio/wav'
          }
        ]
      }
    })
    render(<MessageMetaTool view={view} />)

    fireEvent.click(screen.getByRole('button', { name: '复制' }))

    await waitFor(() => {
      expect(ipcRequest).toHaveBeenCalledWith('ai.tool.get_result', {
        topicId: 'topic-9',
        messageId: 'msg-9',
        toolCallId: 'meta-call-1',
        partId: 'p9',
        purpose: 'full'
      })
      expect(copyText).toHaveBeenCalledTimes(1)
    })
    const copied = JSON.parse(copyText.mock.lastCall![0]) as { response: typeof fullOutput }
    expect(copied.response).toEqual(fullOutput)
    ipcRequest.mockRestore()
  })
})
