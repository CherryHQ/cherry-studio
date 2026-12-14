import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import { MessagePartsScopeProvider } from '../../../blocks/MessagePartsContext'
import { ToolPartRenderer } from '../../frame/ToolPartRenderer'
import { projectToolCall } from '../../model/projectToolCall'
import type { ToolCallView, ToolExecutionState } from '../../model/toolCallView'

const list = vi.hoisted(() => ({
  sendMessage: undefined as ((text: string) => Promise<boolean>) | undefined,
  resolvePath: undefined as ((path: string) => string) | undefined,
  generating: false
}))
vi.mock('../../../MessageListProvider', () => ({
  useOptionalMessageListActions: () => ({ sendMessage: list.sendMessage, resolvePath: list.resolvePath }),
  useOptionalMessageListGenerating: () => list.generating,
  useOptionalMessageListUi: () => ({}),
  useOptionalMessageListUiSelectors: () => ({}),
  useOptionalMessageListTopicId: () => 'topic',
  useMessageRenderConfig: () => ({ messageFont: 'sans-serif', fontSize: 14 })
}))
vi.mock('@renderer/hooks/useCodeStyle', () => ({ useCodeStyle: () => ({ highlightCode: vi.fn() }) }))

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

  describe('Image', () => {
    const picture = (src: string) => ({
      input: { elements: [{ id: 'p', type: 'Image', props: { src, alt: 'Sales chart' } }] }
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

  it('names a failed Assistant call without an empty server prefix', () => {
    render(
      <ToolPartRenderer
        view={genUiCall({
          execution: { phase: 'error', errorText: 'The UI was not rendered.' }
        })}
      />
    )

    expect(screen.queryByRole('textbox', { name: 'City' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^render_ui/ })).toBeInTheDocument()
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
    expect(screen.getByRole('button', { name: /cherry-tools : render_ui/ })).toBeInTheDocument()
  })
})
