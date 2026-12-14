import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { McpToolResponse, NormalToolResponse } from '@renderer/types/mcpTool'
import type { CherryMessagePart } from '@shared/data/types/message'

import { MessagePartsScopeProvider } from '../../../blocks/MessagePartsContext'
import MessageTools from '../../MessageTools'
import { buildToolResponseFromPart } from '../../toolResponse'

const list = vi.hoisted(() => ({
  sendMessage: undefined as ((text: string) => Promise<boolean>) | undefined,
  resolvePath: undefined as ((path: string) => string) | undefined,
  generating: false
}))
vi.mock('../../../MessageListProvider', () => ({
  useOptionalMessageListActions: () => ({ sendMessage: list.sendMessage, resolvePath: list.resolvePath }),
  useOptionalMessageListGenerating: () => list.generating,
  useOptionalMessageListUi: () => ({}),
  useOptionalMessageListTopicId: () => 'topic',
  useMessageRenderConfig: () => ({ messageFont: 'sans-serif', fontSize: 14 })
}))
vi.mock('../../hooks/useToolApproval', () => ({ useToolApproval: () => ({ isWaiting: false }) }))
vi.mock('@renderer/hooks/useCodeStyle', () => ({ useCodeStyle: () => ({ highlightCode: vi.fn() }) }))

const elements = [
  { id: 'root', type: 'Stack', props: {}, children: ['city', 'go'] },
  { id: 'city', type: 'Input', props: { name: 'city', label: 'City', required: true } },
  { id: 'go', type: 'Button', props: { label: 'Find hotels', message: 'Find hotels in {city}' } }
]

let nextId = 0
const genUiCall = (overrides: Partial<NormalToolResponse> = {}): NormalToolResponse => ({
  id: `call-${++nextId}`,
  toolCallId: `call-${nextId}`,
  tool: { id: 'render_ui', name: 'render_ui', type: 'builtin' },
  arguments: { elements },
  status: 'done',
  ...overrides
})

const inMessage = (toolResponse: NormalToolResponse, messageId = 'message-1') => (
  <MessagePartsScopeProvider messageId={messageId} parts={[]}>
    <MessageTools toolResponse={toolResponse} />
  </MessagePartsScopeProvider>
)

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  list.sendMessage = vi.fn(async () => true)
  list.resolvePath = undefined
  list.generating = false
})

describe('render_ui in a message', () => {
  // Catches a Button that never reaches the conversation, or sends the template unfilled.
  it('sends the filled Button message as the next user message', async () => {
    const user = userEvent.setup()
    render(<MessageTools toolResponse={genUiCall()} />)

    await user.type(screen.getByRole('textbox', { name: 'City' }), 'Kyoto')
    await user.click(screen.getByRole('button', { name: 'Find hotels' }))

    expect(list.sendMessage).toHaveBeenCalledWith('Find hotels in Kyoto')
  })

  // Catches a double click sending the message twice before the reply starts.
  it('sends once while the first click is still being sent', async () => {
    const user = userEvent.setup()
    const { promise, resolve: finish } = Promise.withResolvers<boolean>()
    list.sendMessage = vi.fn(() => promise)
    render(<MessageTools toolResponse={genUiCall()} />)
    await user.type(screen.getByRole('textbox', { name: 'City' }), 'Kyoto')

    await user.click(screen.getByRole('button', { name: 'Find hotels' }))
    await user.click(screen.getByRole('button', { name: 'Find hotels' }))
    expect(list.sendMessage).toHaveBeenCalledTimes(1)

    finish(true)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Find hotels' })).toBeEnabled())
  })

  // Catches a click racing the reply in progress, or offered where the list cannot send.
  it.each([
    ['a reply is generating', () => (list.generating = true)],
    ['the list cannot send', () => (list.sendMessage = undefined)]
  ])('disables input while %s', (_case, arrange) => {
    arrange()
    render(<MessageTools toolResponse={genUiCall()} />)

    expect(screen.getByRole('textbox', { name: 'City' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Find hotels' })).toBeDisabled()
  })

  // Catches typed values lost when the message scrolls out of a virtualized list and back.
  it('restores an unsent draft when the message mounts again', async () => {
    const user = userEvent.setup()
    const call = genUiCall()
    const first = render(inMessage(call))
    await user.type(screen.getByRole('textbox', { name: 'City' }), 'Oslo')
    first.unmount()

    render(inMessage(call))
    expect(screen.getByRole('textbox', { name: 'City' })).toHaveValue('Oslo')
  })

  // Catches a draft leaking into another reply whose provider numbered its tool call the same way.
  it('keeps drafts apart when two messages reuse a tool call id', async () => {
    const user = userEvent.setup()
    const call = genUiCall({ id: 'call_0', toolCallId: 'call_0' })
    const first = render(inMessage(call, 'message-a'))
    await user.type(screen.getByRole('textbox', { name: 'City' }), 'Oslo')
    first.unmount()

    render(inMessage(call, 'message-b'))
    expect(screen.getByRole('textbox', { name: 'City' })).toHaveValue('')
  })

  describe('Image', () => {
    const picture = (src: string) => ({
      arguments: { elements: [{ id: 'p', type: 'Image', props: { src, alt: 'Sales chart' } }] }
    })

    it('loads a workspace picture and opens it on click', async () => {
      const user = userEvent.setup()
      list.resolvePath = (path) => `/workspace/${path}`
      render(<MessageTools toolResponse={genUiCall(picture('out/sales 2026.png'))} />)

      const image = screen.getByRole('button', { name: 'Sales chart' })
      expect(image).toHaveAttribute('src', 'file:///workspace/out/sales%202026.png')
      await user.click(image)
      // The preview dialog is a test double here; its actions come from the app's image viewer.
      expect(await screen.findByRole('button', { name: 'Save As' })).toBeInTheDocument()
    })

    // Catches one unresolvable path taking down the whole message.
    it('shows the alt text when the path cannot be resolved', () => {
      list.resolvePath = () => {
        throw new Error('Cannot resolve')
      }
      render(<MessageTools toolResponse={genUiCall(picture('out/sales.png'))} />)

      expect(screen.getByRole('img', { name: 'Sales chart' })).toHaveTextContent('Sales chart')
    })
  })

  // Catches a runtime's wire name drawing the generic tool card, or a third-party render_ui drawing UI.
  it.each([
    ['the Assistant', true, { type: 'tool-render_ui' }],
    ['Claude Code', true, { type: 'dynamic-tool', toolName: 'mcp__cherry-tools__render_ui' }],
    ['Pi', true, { type: 'dynamic-tool', toolName: 'mcp__cherry_tools__render_ui' }],
    ['another MCP server', false, { type: 'dynamic-tool', toolName: 'mcp__weather__render_ui' }]
  ])('draws a render_ui call from %s inline: %s', (_source, drawn, wire) => {
    const part = { ...wire, toolCallId: 'call-wire', state: 'output-available', input: { elements }, output: 'ok' }
    const response = buildToolResponseFromPart(part as CherryMessagePart)!
    render(inMessage(response as NormalToolResponse))

    expect(screen.queryByRole('textbox', { name: 'City' }) !== null).toBe(drawn)
  })

  it('blocks a completed Button that references a field pruned from Tabs', async () => {
    await i18n.changeLanguage('zh-CN')
    const user = userEvent.setup()
    const part = {
      type: 'tool-render_ui',
      toolCallId: 'call-pruned-field',
      state: 'output-available',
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
      output: 'ok'
    }
    const response = buildToolResponseFromPart(part as CherryMessagePart)!
    render(inMessage(response as NormalToolResponse))

    expect(screen.queryByRole('textbox', { name: 'City' })).not.toBeInTheDocument()
    const visit = screen.getByRole<HTMLButtonElement>('button', { name: 'Visit' })
    expect(visit).toBeDisabled()
    const hint = '此按钮需要的字段未显示在表单中。请直接在聊天输入框中回复。'
    expect(screen.getByText(hint)).toBeVisible()
    expect(visit).toHaveAccessibleDescription(hint)
    visit.click()
    expect(list.sendMessage).not.toHaveBeenCalled()

    const continueButton = screen.getByRole('button', { name: 'Continue' })
    expect(continueButton).toBeEnabled()
    await user.click(continueButton)
    expect(list.sendMessage).toHaveBeenCalledExactlyOnceWith('Continue')
  })

  it('names a failed Assistant call without an empty server prefix', () => {
    render(<MessageTools toolResponse={genUiCall({ status: 'error', response: 'The UI was not rendered.' })} />)

    expect(screen.queryByRole('textbox', { name: 'City' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^render_ui/ })).toBeInTheDocument()
  })

  it('falls back to the ordinary tool card when the call failed', () => {
    const failed: McpToolResponse = {
      ...genUiCall(),
      tool: {
        id: 'cherry-tools__render_ui',
        name: 'render_ui',
        type: 'mcp',
        serverId: 'cherry-tools',
        serverName: 'cherry-tools',
        inputSchema: { type: 'object' }
      },
      status: 'error',
      response: 'The UI was not rendered.'
    }
    render(<MessageTools toolResponse={failed} />)

    expect(screen.queryByRole('textbox', { name: 'City' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /cherry-tools : render_ui/ })).toBeInTheDocument()
  })
})
