import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { McpToolResponse, NormalToolResponse } from '@renderer/types/mcpTool'

import { MessagePartsScopeProvider } from '../../../blocks/MessagePartsContext'
import MessageTools from '../../MessageTools'

const list = vi.hoisted(() => ({
  sendMessage: undefined as ((text: string) => Promise<boolean>) | undefined,
  generating: false
}))
vi.mock('../../../MessageListProvider', () => ({
  useOptionalMessageListActions: () => ({ sendMessage: list.sendMessage }),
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
