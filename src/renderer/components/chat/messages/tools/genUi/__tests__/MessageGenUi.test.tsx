import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import layout from '@cherrystudio/gen-ui-protocol/fixtures/layout.json'
import tasks from '@cherrystudio/gen-ui-protocol/fixtures/tasks.json'
import { invalidateCachedMessageUiStates } from '@renderer/services/messageUiStateCache'
import type { CherryMessagePart } from '@shared/data/types/message'

import { MessagePartsScopeProvider } from '../../../blocks/MessagePartsContext'
import { ToolPartRenderer } from '../../frame/ToolPartRenderer'
import { projectToolCall } from '../../model/projectToolCall'
import type { ToolCallView, ToolExecutionState } from '../../model/toolCallView'
import { projectGenUiPartForCopy } from '../genUiToolParts'

const list = vi.hoisted(() => ({
  sendMessage: undefined as ((text: string) => Promise<boolean>) | undefined,
  resolvePath: undefined as ((path: string) => string) | undefined,
  copyText: vi.fn(),
  generating: false
}))
vi.mock('../../../MessageListProvider', () => ({
  useOptionalMessageListActions: () => ({
    copyText: list.copyText,
    sendMessage: list.sendMessage,
    resolvePath: list.resolvePath
  }),
  useOptionalMessageListGenerating: () => list.generating,
  useOptionalMessageListUi: () => ({}),
  useOptionalMessageListUiSelectors: () => ({}),
  useOptionalMessageListTopicId: () => 'topic',
  useMessageRenderConfig: () => ({ messageFont: 'sans-serif', fontSize: 14 })
}))
vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({ highlightCode: vi.fn(async (code: string) => `<pre>${code}</pre>`) })
}))

const elements = [
  { id: 'root', type: 'Stack', props: {}, children: ['city', 'go'] },
  { id: 'city', type: 'Input', props: { name: 'city', label: 'City', required: true } },
  { id: 'go', type: 'Button', props: { label: 'Find hotels', message: 'Find hotels in {city}' } }
]

let nextId = 0
const genUiCall = (
  overrides: {
    id?: string
    input?: unknown
    mcp?: ToolCallView['identity']['mcp']
    execution?: ToolExecutionState
  } = {}
): ToolCallView => {
  const id = overrides.id ?? `call-${++nextId}`
  return {
    id,
    identity: {
      toolCallId: id,
      wireName: overrides.mcp ? `${overrides.mcp.serverId}__render_ui` : 'render_ui',
      displayName: 'render_ui',
      toolType: overrides.mcp ? 'mcp' : 'builtin',
      ...(overrides.mcp ? { mcp: overrides.mcp } : {})
    },
    input: overrides.input ?? { elements },
    execution: overrides.execution ?? { phase: 'done', output: { storage: 'inline', raw: 'ok', isError: false } },
    turnEnded: false
  }
}

const inMessage = (view: ToolCallView, messageId = 'message-1') => (
  <MessagePartsScopeProvider messageId={messageId} parts={[]}>
    <ToolPartRenderer view={view} />
  </MessagePartsScopeProvider>
)

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  list.sendMessage = vi.fn(async () => true)
  list.resolvePath = undefined
  list.generating = false
})

describe('render_ui in a message', () => {
  it('replays and copies saved content offline without reviving a pasted Worker binding', async ({
    onTestFinished
  }) => {
    const worker = vi.fn()
    const previous = globalThis.Worker
    vi.stubGlobal('Worker', worker)
    onTestFinished(() => {
      vi.stubGlobal('Worker', previous)
    })
    const part = {
      type: 'tool-render_ui',
      toolCallId: 'saved',
      state: 'output-available',
      output: {},
      input: {
        mountId: 'old-mount',
        revision: 1,
        frame: 2,
        events: [{ id: 'open', eventId: 1 }],
        elements: [
          { type: 'Text', id: 'result', props: { text: 'Saved review' } },
          { type: 'Button', id: 'open', props: { label: 'Open review', actionRef: 'old-mount/1/2/1' } }
        ]
      }
    } as const
    const original = JSON.stringify(part)
    render(inMessage(projectToolCall(part)!))
    expect(screen.getByText('Saved review')).toBeVisible()
    const button = screen.getByRole('button', { name: 'Open review' })
    expect(button).toBeDisabled()
    await userEvent.setup().click(button)
    const copy = projectGenUiPartForCopy(part)
    expect(copy).toMatchObject({ type: 'text', text: expect.stringContaining('Saved review') })
    expect(JSON.stringify(copy)).not.toContain('old-mount')
    expect(JSON.stringify(part)).toBe(original)
    expect(list.sendMessage).not.toHaveBeenCalled()
    expect(worker).not.toHaveBeenCalled()
  })

  it('sorts and filters corrected chat rows locally and sends only the clicked message', async () => {
    const user = userEvent.setup()
    const input = {
      elements: tasks.elements.map((node) =>
        node.type === 'Button' ? { ...node, props: { label: node.props.label, message: node.props.label } } : node
      )
    }
    const part = {
      type: 'tool-render_ui',
      toolCallId: 'good',
      state: 'output-available',
      input,
      output: { rendered: true }
    } as const
    render(inMessage(projectToolCall(part)!))
    await user.click(screen.getByRole('button', { name: 'Seconds' }))
    expect(screen.getAllByRole('row')[1]).toHaveTextContent('Test')
    await user.click(screen.getByRole('radio', { name: 'Failed' }))
    expect(screen.getAllByRole('row')).toHaveLength(2)
    expect(screen.getAllByRole('row')[1]).toHaveTextContent('Build')
    expect(list.sendMessage).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Open build' }))
    expect(list.sendMessage).toHaveBeenCalledExactlyOnceWith('Open build')
  })

  it('keeps the composite button title uncollapsed across remounts and sends on Enter', async () => {
    const user = userEvent.setup()
    const part = {
      type: 'tool-render_ui',
      toolCallId: 'layout-remount',
      state: 'output-available',
      input: layout,
      output: { rendered: true }
    } as const
    const first = render(inMessage(projectToolCall(part)!))
    first.unmount()

    render(inMessage(projectToolCall(part)!))
    const button = screen.getByRole('button', { name: 'Review #42, Restore the widget label, checks failed' })
    const title = within(button).getByText('Restore the widget label')
    // Regression #31268: basis-0 with overflow:hidden collapses vertical flex title height to 0.
    expect(title).toHaveClass('line-clamp-2', 'grow', 'basis-auto')
    expect(title).not.toHaveClass('basis-0')
    expect(within(button).getByText('#42')).toBeVisible()
    expect(within(button).getByText('Checks failed')).toBeVisible()
    button.focus()
    await user.keyboard('{Enter}')
    expect(list.sendMessage).toHaveBeenCalledExactlyOnceWith('Open the review for #42')
  })

  it('sends the filled Button message as the next user message', async () => {
    const user = userEvent.setup()
    render(<ToolPartRenderer view={genUiCall()} />)

    await user.type(screen.getByRole('textbox', { name: 'City' }), 'Kyoto')
    await user.click(screen.getByRole('button', { name: 'Find hotels' }))

    expect(list.sendMessage).toHaveBeenCalledWith('Find hotels in Kyoto')
  })

  it('sends once while the first click is still being sent', async () => {
    const user = userEvent.setup()
    const { promise, resolve: finish } = Promise.withResolvers<boolean>()
    list.sendMessage = vi.fn(() => promise)
    render(<ToolPartRenderer view={genUiCall()} />)
    await user.type(screen.getByRole('textbox', { name: 'City' }), 'Kyoto')

    await user.click(screen.getByRole('button', { name: 'Find hotels' }))
    await user.click(screen.getByRole('button', { name: 'Find hotels' }))
    expect(list.sendMessage).toHaveBeenCalledTimes(1)

    finish(true)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Find hotels' })).toBeEnabled())
  })

  it.each([
    ['a reply is generating', () => (list.generating = true)],
    ['the list cannot send', () => (list.sendMessage = undefined)]
  ])('disables input while %s', (_case, arrange) => {
    arrange()
    render(<ToolPartRenderer view={genUiCall()} />)

    expect(screen.getByRole('textbox', { name: 'City' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Find hotels' })).toBeDisabled()
  })

  it('restores an unsent draft when the message mounts again', async () => {
    const user = userEvent.setup()
    const call = genUiCall()
    const first = render(inMessage(call))
    await user.type(screen.getByRole('textbox', { name: 'City' }), 'Oslo')
    first.unmount()

    render(inMessage(call))
    expect(screen.getByRole('textbox', { name: 'City' })).toHaveValue('Oslo')
  })

  it('keeps drafts apart when two messages reuse a tool call id', async () => {
    const user = userEvent.setup()
    const call = genUiCall({ id: 'call_0' })
    const first = render(inMessage(call, 'message-a'))
    await user.type(screen.getByRole('textbox', { name: 'City' }), 'Oslo')
    first.unmount()

    render(inMessage(call, 'message-b'))
    expect(screen.getByRole('textbox', { name: 'City' })).toHaveValue('')
  })

  it.each([
    {
      type: 'Chart',
      start: '{"type":"bar","height":"l',
      chunks: ['g"', ',"title":"Revenue"', ',"categories":[', '"Q1"],"series":[{"name":"Sales","values":[42'],
      end: ']}]}',
      size: 'h-80',
      name: 'Revenue'
    },
    {
      type: 'Image',
      start: '{"aspect":"square","size":"thumb',
      chunks: ['nail"', ',"src":"https://exam', 'ple.org/map.png"'],
      end: ',"alt":"Map"}',
      size: 'size-16',
      name: 'Map'
    }
  ])('replaces the generic skeleton as soon as the $type size arrives', ({ type, start, chunks, end, size, name }) => {
    let partialInput = '{"elements":[{"id":"a","type":"' + type + '","props":' + start
    const id = 'stream-' + type
    const stream = () => (
      <ToolPartRenderer view={genUiCall({ id, execution: { phase: 'streaming-input', partialInput } })} />
    )
    const { container, rerender } = render(stream())
    const skeleton = () => container.querySelector('.h-24, [data-slot="skeleton"]')
    expect(skeleton()).toHaveClass('h-24')
    for (const chunk of chunks) {
      partialInput += chunk
      rerender(stream())
      expect(skeleton()).toHaveClass(size)
      expect(skeleton()).not.toHaveClass('h-24')
    }
    const input = JSON.parse(partialInput + end + '}]}')
    rerender(<ToolPartRenderer view={genUiCall({ id, input })} />)
    expect(screen.getByRole('img', { name })).toHaveClass(size)
    expect(skeleton()).toBeNull()
  })

  describe('Image', () => {
    const picture = (src: string) => ({
      input: { elements: [{ id: 'p', type: 'Image', props: { src, alt: 'Sales chart' } }] }
    })

    it('displays an HTTPS picture without a workspace', () => {
      const src = 'https://example.org/map.png'
      render(<ToolPartRenderer view={genUiCall(picture(src))} />)
      expect(screen.getByRole('img', { name: 'Sales chart' })).toHaveAttribute('src', src)
    })

    it('loads a workspace picture and opens it on click', async () => {
      const user = userEvent.setup()
      list.resolvePath = (path) => `/workspace/${path}`
      render(<ToolPartRenderer view={genUiCall(picture('out/sales 2026.png'))} />)

      const image = screen.getByRole('img', { name: 'Sales chart' })
      expect(image).toHaveAttribute('src', 'file:///workspace/out/sales%202026.png')
      await user.click(image)
      expect(await screen.findByRole('button', { name: 'Save As' })).toBeInTheDocument()
    })

    it('shows the alt text when the path cannot be resolved', () => {
      list.resolvePath = () => {
        throw new Error('Cannot resolve')
      }
      render(<ToolPartRenderer view={genUiCall(picture('out/sales.png'))} />)

      expect(screen.getByRole('img', { name: 'Sales chart' })).toHaveTextContent('Sales chart')
    })
  })

  it.each([
    ['the Assistant', true, { type: 'tool-render_ui' }],
    ['Claude Code', true, { type: 'dynamic-tool', toolName: 'mcp__cherry-tools__render_ui' }],
    ['Pi', true, { type: 'dynamic-tool', toolName: 'mcp__cherry_tools__render_ui' }],
    ['another MCP server', false, { type: 'dynamic-tool', toolName: 'mcp__weather__render_ui' }]
  ])('draws a render_ui call from %s inline: %s', (_source, drawn, wire) => {
    const part = { ...wire, toolCallId: 'call-wire', state: 'output-available', input: { elements }, output: 'ok' }
    const view = projectToolCall(part as CherryMessagePart)!
    render(inMessage(view))

    expect(screen.queryByRole('textbox', { name: 'City' }) !== null).toBe(drawn)
  })

  const hint = '此按钮需要的字段未显示在表单中。请直接在聊天输入框中回复。'

  function prunedFieldView(state: 'input-streaming' | 'output-available' = 'output-available'): ToolCallView {
    const part = {
      type: 'tool-render_ui',
      toolCallId: 'call-pruned-field',
      state,
      input: {
        elements: [
          { id: 'tabs', type: 'Tabs', props: {}, children: ['card', 'tab'] },
          { id: 'card', type: 'Card', props: {}, children: ['city'] },
          { id: 'city', type: 'Input', props: { name: 'city', label: 'City', required: true } },
          { id: 'tab', type: 'Tab', props: { label: 'Trip' }, children: ['visit', 'continue'] },
          { id: 'visit', type: 'Button', props: { label: 'Visit', message: 'Visit {city}' } },
          { id: 'continue', type: 'Button', props: { label: 'Continue', message: 'Continue' } }
        ]
      },
      ...(state === 'output-available' ? { output: 'ok' } : {})
    }
    return projectToolCall(part as CherryMessagePart)!
  }

  it('blocks a completed Button that references a field pruned from Tabs', async () => {
    await i18n.changeLanguage('zh-CN')
    const user = userEvent.setup()
    const view = prunedFieldView()
    render(inMessage(view))

    expect(screen.queryByRole('textbox', { name: 'City' })).not.toBeInTheDocument()
    const visit = screen.getByRole<HTMLButtonElement>('button', { name: 'Visit' })
    expect(visit).toBeDisabled()
    expect(screen.getByText(hint)).toBeVisible()
    expect(visit).toHaveAccessibleDescription(hint)
    visit.click()
    expect(list.sendMessage).not.toHaveBeenCalled()

    const continueButton = screen.getByRole('button', { name: 'Continue' })
    expect(continueButton).toBeEnabled()
    await user.click(continueButton)
    expect(list.sendMessage).toHaveBeenCalledExactlyOnceWith('Continue')
  })

  it('keeps the pruned-field hint visible and Visit blocked throughout sending and reply generation', async () => {
    await i18n.changeLanguage('zh-CN')
    const user = userEvent.setup()
    const { promise, resolve: finish } = Promise.withResolvers<boolean>()
    list.sendMessage = vi.fn(() => promise)
    const { rerender } = render(inMessage(prunedFieldView()))

    function expectBlockedVisit() {
      const visit = screen.getByRole<HTMLButtonElement>('button', { name: 'Visit' })
      expect(visit).toBeDisabled()
      expect(screen.getByText(hint)).toBeVisible()
      expect(visit).toHaveAccessibleDescription(hint)
      return visit
    }

    expect(screen.queryByRole('textbox', { name: 'City' })).not.toBeInTheDocument()
    expectBlockedVisit().click()
    expect(list.sendMessage).not.toHaveBeenCalled()

    const continueButton = screen.getByRole('button', { name: 'Continue' })
    expect(continueButton).toBeEnabled()
    await user.click(continueButton)
    expectBlockedVisit()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()

    list.generating = true
    rerender(inMessage(prunedFieldView()))
    await act(async () => {
      finish(true)
      await promise
    })
    expectBlockedVisit()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()

    list.generating = false
    rerender(inMessage(prunedFieldView()))
    expectBlockedVisit()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()
    expect(list.sendMessage).toHaveBeenCalledExactlyOnceWith('Continue')
  })

  it('shows the pruned-field hint as soon as render_ui finishes during a reply', async () => {
    await i18n.changeLanguage('zh-CN')
    list.generating = true
    const { rerender } = render(inMessage(prunedFieldView('input-streaming')))
    expect(screen.getByRole('button', { name: 'Visit' })).toBeDisabled()
    expect(screen.queryByText(hint)).not.toBeInTheDocument()

    rerender(inMessage(prunedFieldView()))
    expect(await screen.findByText(hint)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Visit' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })

  describe('failed render_ui responses', () => {
    beforeEach(() => {
      // These fixtures reuse both message and call ids. Start with a fresh disclosure for every case.
      invalidateCachedMessageUiStates(['message-1'])
    })

    const header = 'The UI was not rendered. Fix these issues and call render_ui again:'
    const image = (id: string, src: string) => ({ id, type: 'Image', props: { src, alt: 'City map' } })
    const local = image('map', 'out/map.png')
    const pathError =
      header +
      '\n- Image "map" src is a file path, which this conversation cannot show; use an http(s) URL or leave the Image out.'
    const invalid = (id: string) => `- Image "${id}" src must be an http(s) URL or the path of a local image file.`
    const pathMessage =
      '图片“map”的 src 是本地文件路径，当前会话不支持显示本地图片。请改用 HTTP 或 HTTPS 图片地址，或移除该图片。'
    const invalidMessage =
      '图片“bad”的 src 无效。请使用 HTTP 或 HTTPS 图片地址，或在支持本地图片的会话中使用本地图片文件路径。'

    async function expand(input: unknown, errorText: string, toolName?: string, resultProviderMetadata?: unknown) {
      await i18n.changeLanguage('zh-CN')
      const user = userEvent.setup()
      const part = {
        ...(toolName ? { type: 'dynamic-tool', toolName } : { type: 'tool-render_ui' }),
        toolCallId: 'failed',
        state: 'output-error',
        input,
        errorText,
        resultProviderMetadata
      }
      render(inMessage(projectToolCall(part as CherryMessagePart)!))
      await user.click(
        screen.getByRole('button', {
          name: toolName?.startsWith('mcp__weather__') ? /weather : render_ui/ : /渲染交互界面/
        })
      )
      const heading = await screen.findByText('响应')
      expect(heading).toBeVisible()
      return heading.parentElement!
    }

    it.each(['out/map.png', '/tmp/a.png', 'C:\\out\\a.png'])(
      'explains unsupported Assistant path %s in Chinese',
      async (src) => {
        const response = await expand({ elements: [image('map', src)] }, pathError)
        expect(response).toHaveTextContent(pathMessage)
        expect(response).not.toHaveTextContent(/src is a file path|The UI was not rendered\./)
      }
    )

    it('updates an expanded failure in place and copies the original payload', async () => {
      const response = await expand({ elements: [local] }, pathError)
      expect(response).toHaveTextContent('界面未能渲染。请修复以下问题后重新调用 render_ui：')
      await act(async () => {
        await i18n.changeLanguage('en-US')
      })
      expect(response).toHaveTextContent('Response')
      expect(response).toHaveTextContent(header)
      expect(response).toHaveTextContent('Use an HTTP or HTTPS image URL, or remove the Image.')
      await act(async () => {
        await i18n.changeLanguage('ja-JP')
      })
      expect(response).toHaveTextContent('レスポンス')
      expect(response).toHaveTextContent('UI を描画できませんでした')
      expect(response).toHaveTextContent('この会話ではローカル画像を表示できません')
      await userEvent.click(screen.getByRole('button', { name: 'コピー' }))
      expect(JSON.parse(list.copyText.mock.lastCall![0])).toEqual({
        params: { elements: [local] },
        response: { isError: true, content: [{ type: 'text', text: pathError }] }
      })
    })

    it('localizes a DeepSeek Pi Durable failure and preserves intent when copying', async () => {
      const elements = [image('bad', 'file:///tmp/a.png')]
      const response = await expand(
        { intent: '展示图片', elements },
        [header, invalid('bad')].join('\n'),
        'mcp__cherry_tools__render_ui'
      )
      expect(within(response).getByText(invalidMessage, { exact: false })).toBeVisible()
      expect(response).not.toHaveTextContent(/The UI was not rendered|src must be/)
      await userEvent.click(screen.getByRole('button', { name: i18n.t('common.copy') }))
      expect(JSON.parse(list.copyText.mock.lastCall![0]).params).toEqual({ intent: '展示图片', elements })
    })

    it('preserves raw text for unknown top-level keys other than intent', async () => {
      const response = await expand({ extra: true, elements: [local] }, pathError)
      expect(response).toHaveTextContent(pathError.replaceAll('\n', ' '))
      expect(response).not.toHaveTextContent(pathMessage)
    })

    it.each([undefined, 'mcp__cherry-tools__render_ui', 'mcp__cherry_tools__render_ui'])(
      'shows ordered issues for %s respecting local image support',
      async (toolName) => {
        const group = { id: 'root', type: 'Stack', props: {}, children: ['missing'] }
        const errors = [header, '- Element "root" lists missing child "missing".', invalid('bad'), invalid('network')]
        if (!toolName) errors.push(pathError.split('\n')[1])
        const response = await expand(
          {
            elements: [
              local,
              image('bad', 'data:image/png;base64,AAAA'),
              group,
              image('network', '\\\\host\\share\\a.png')
            ]
          },
          errors.join('\n'),
          toolName
        )
        const messages = [
          i18n.t('chat.genUi.error.header', { toolName: 'render_ui' }),
          i18n.t('chat.genUi.error.missingChild', { id: 'root', childId: 'missing' }),
          i18n.t('chat.genUi.error.imageInvalidSource', { id: 'bad' }),
          i18n.t('chat.genUi.error.imageInvalidSource', { id: 'network' })
        ]
        const unsupported = i18n.t('chat.genUi.error.imageFilePathUnsupported', { id: 'map' })
        if (toolName) expect(response).not.toHaveTextContent(unsupported)
        else messages.push(unsupported)
        let previous = -1
        for (const message of messages) {
          expect(within(response).getByText(message, { exact: false })).toBeVisible()
          const index = response.textContent.indexOf(message)
          expect(index).toBeGreaterThan(previous)
          previous = index
        }
        expect(response).not.toHaveTextContent(/The UI was not rendered|src is a file path|src must be/)
      }
    )

    it('keeps field braces in a localized Button error', async () => {
      const button = { id: 'send', type: 'Button', props: { label: 'Send', message: '{city}' } }
      const response = await expand(
        { elements: [button] },
        header + '\n- Button "send" message references missing field {city}.'
      )
      expect(response).toHaveTextContent('按钮“send”的消息引用了不存在的字段 {city}。')
    })

    it('recovers the full list from input when Agent feedback exceeds 32 KiB', async () => {
      const images = Array.from({ length: 500 }, (_, i) => image('bad' + i, 'file:///tmp/a.png'))
      const full = [header, ...images.map(({ id }) => invalid(id))].join('\n')
      expect(full.length).toBeGreaterThan(32 * 1024)
      const ref = { topicId: 'topic', messageId: 'message-1', toolCallId: 'failed' }
      const response = await expand({ elements: images }, full.slice(0, 511) + '…', 'mcp__cherry-tools__render_ui', {
        cherry: { deferredToolOutput: { $deferredToolResult: ref } }
      })
      expect(response.textContent?.split('\n- ')).toHaveLength(501)
      expect(response).toHaveTextContent('图片“bad499”的 src 无效')
      expect(screen.queryByText(/The UI was not rendered/)).not.toBeInTheDocument()
      expect(window.api.ipcApi.request).not.toHaveBeenCalledWith('ai.tool.get_result', expect.anything())
    })

    it.each([
      ['timeout', [local], 'Tool timed out', undefined],
      ['third party', [local], pathError, 'mcp__weather__render_ui'],
      [
        'missing alt',
        [local, { id: 'x', type: 'Image', props: { src: 'a.png' } }],
        header + '\nInvalid input: missing alt',
        undefined
      ],
      ['no issues', [image('map', 'https://example.org/map.png')], pathError, undefined]
    ] as const)('preserves raw text for %s', async (_, input, error, toolName) => {
      const response = await expand({ elements: input }, error, toolName)
      expect(response).toHaveTextContent(error.replaceAll('\n', ' '))
      expect(response).not.toHaveTextContent('界面未能渲染')
    })
  })

  it('names a failed Assistant call without an empty server prefix', () => {
    render(
      <ToolPartRenderer
        view={genUiCall({
          execution: { phase: 'error', errorText: 'The UI was not rendered.' }
        })}
      />
    )

    expect(screen.queryByRole('textbox', { name: 'City' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Render interactive UI/ })).toBeInTheDocument()
  })

  it('falls back to the ordinary tool card when the call failed', () => {
    const failed = genUiCall({
      mcp: {
        serverId: 'cherry-tools',
        serverName: 'cherry-tools',
        toolName: 'render_ui'
      },
      execution: { phase: 'error', errorText: 'The UI was not rendered.' }
    })
    render(<ToolPartRenderer view={failed} />)

    expect(screen.queryByRole('textbox', { name: 'City' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /cherry-tools : Render interactive UI/ })).toBeInTheDocument()
  })
})
