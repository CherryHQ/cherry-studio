import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { StreamingMarkdown } from '@cherrystudio/ui'

import { MessagePartsScopeProvider } from '../../../blocks/MessagePartsContext'
import { ChatMarkdownRenderProvider } from '../../../markdown/ChatMarkdownRenderContext'
import { CHAT_MARKDOWN_COMPONENTS } from '../../../markdown/ChatMarkdownRenderers'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

const list = vi.hoisted(() => ({
  sendMessage: undefined as ((text: string) => Promise<boolean>) | undefined,
  generating: false
}))
vi.mock('../../../MessageListProvider', () => ({
  useOptionalMessageListActions: () => ({ sendMessage: list.sendMessage }),
  useOptionalMessageListGenerating: () => list.generating,
  useOptionalMessageRenderConfig: () => ({ codeFancyBlock: true }),
  useOptionalMessageListUi: () => ({}),
  useOptionalMessageListUiSelectors: () => ({}),
  useOptionalMessageListTopicId: () => 'topic',
  useMessageRenderConfig: () => ({ messageFont: 'sans-serif', fontSize: 14 })
}))
vi.mock('@renderer/components/CodeBlockView/CodeBlockView', () => ({
  CodeBlockView: ({ children }: { children: string }) => <pre>{children}</pre>
}))

const ui = (city = 'City') =>
  JSON.stringify({
    elements: [
      { id: 'root', type: 'Stack', props: {}, children: ['city', 'go'] },
      { id: 'city', type: 'Input', props: { name: 'city', label: city, required: true } },
      { id: 'go', type: 'Button', props: { label: `Find hotels in ${city}`, message: 'Find hotels in {city}' } }
    ]
  })

const fence = (body: string) => '```gen-ui\n' + body + '\n```'

function reply(text: string, { streaming = false, messageId = 'message-1' } = {}) {
  return (
    <MessagePartsScopeProvider messageId={messageId} parts={[]}>
      <ChatMarkdownRenderProvider blockId={`${messageId}-part-0`} citationRegistry={new Map()} isStreaming={streaming}>
        <StreamingMarkdown
          id={`${messageId}-part-0`}
          components={CHAT_MARKDOWN_COMPONENTS}
          animated={false}
          parseIncompleteMarkdown={streaming}>
          {text}
        </StreamingMarkdown>
      </ChatMarkdownRenderProvider>
    </MessagePartsScopeProvider>
  )
}

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  list.sendMessage = vi.fn(async () => true)
  list.generating = false
})

describe('gen-ui fence in a reply', () => {
  it('draws the UI at its place in the reply and sends its Button message', async () => {
    const user = userEvent.setup()
    render(reply(`Pick a city.\n\n${fence(ui())}\n\nThen I will search.`))

    const input = screen.getByRole('textbox', { name: 'City' })
    expect(screen.getByText('Pick a city.').compareDocumentPosition(input)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(input.compareDocumentPosition(screen.getByText('Then I will search.'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    )

    await user.type(input, 'Kyoto')
    await user.click(screen.getByRole('button', { name: 'Find hotels in City' }))
    expect(list.sendMessage).toHaveBeenCalledWith('Find hotels in Kyoto')
  })

  it('draws the elements that have arrived while the fence is still being written', () => {
    const text = `Pick a city.\n\n${fence(ui())}`
    render(reply(text.slice(0, text.indexOf('{"id":"go"')), { streaming: true }))

    expect(screen.getByRole('textbox', { name: 'City' })).toBeDisabled()
    expect(screen.queryByText('"elements"', { exact: false })).not.toBeInTheDocument()
  })

  it('shows a complete fence that does not read as a UI as code', () => {
    render(reply(fence('{"elements": [ not json')))

    expect(screen.getByText('{"elements": [ not json', { exact: false })).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  // Catches drafts keyed by message alone, which would make two fences in one reply share values.
  it('keeps each fence draft after the reply mounts again', async () => {
    const user = userEvent.setup()
    const text = `${fence(ui('From'))}\n\n${fence(ui('To'))}`
    const first = render(reply(text, { messageId: 'message-trip' }))
    await user.type(screen.getByRole('textbox', { name: 'From' }), 'Oslo')
    first.unmount()

    render(reply(text, { messageId: 'message-trip' }))
    expect(screen.getByRole('textbox', { name: 'From' })).toHaveValue('Oslo')
    expect(screen.getByRole('textbox', { name: 'To' })).toHaveValue('')
  })

  it('keeps drafts apart between messages', async () => {
    const user = userEvent.setup()
    const first = render(reply(fence(ui()), { messageId: 'message-a' }))
    await user.type(screen.getByRole('textbox', { name: 'City' }), 'Oslo')
    first.unmount()

    render(reply(fence(ui()), { messageId: 'message-b' }))
    expect(screen.getByRole('textbox', { name: 'City' })).toHaveValue('')
  })
})
