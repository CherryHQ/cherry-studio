// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import type { MessageListItem } from '../../types'
import { MessageListSearch } from '../MessageListSearch'

const commandMock = vi.hoisted(() => ({ handler: undefined as (() => void) | undefined }))
const NO_EXCLUDED_MESSAGE_IDS = new Set<string>()

vi.mock('@cherrystudio/ui', () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children
}))

vi.mock('@renderer/components/ActionIconButton', () => ({
  default: ({ icon, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: ReactNode }) => (
    <button type="button" {...props}>
      {icon}
    </button>
  )
}))

vi.mock('@renderer/hooks/command', () => ({
  useCommandHandler: (_command: string, handler: () => void, options: { enabled: boolean }) => {
    commandMock.handler = options.enabled ? handler : undefined
  }
}))

vi.mock('@renderer/hooks/tab', () => ({
  useIsActiveTab: () => true
}))

vi.mock('react-hotkeys-hook', () => ({
  useHotkeys: vi.fn()
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

beforeEach(() => {
  commandMock.handler = undefined
  Range.prototype.getBoundingClientRect = () => new DOMRect()
})

function installCustomHighlightsMock() {
  const cssDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'CSS')
  const highlightDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Highlight')
  const highlights = {
    delete: vi.fn(),
    set: vi.fn()
  }

  Object.defineProperty(globalThis, 'CSS', {
    configurable: true,
    value: Object.assign(Object.create(cssDescriptor?.value ?? null), { highlights })
  })
  Object.defineProperty(globalThis, 'Highlight', {
    configurable: true,
    value: class HighlightMock {}
  })

  return {
    highlights,
    restore() {
      if (cssDescriptor) Object.defineProperty(globalThis, 'CSS', cssDescriptor)
      else Reflect.deleteProperty(globalThis, 'CSS')
      if (highlightDescriptor) Object.defineProperty(globalThis, 'Highlight', highlightDescriptor)
      else Reflect.deleteProperty(globalThis, 'Highlight')
    }
  }
}

describe('MessageListSearch', () => {
  it.each(['Ready<br>Ready then Ready', '> <p>Ready<br>Ready then Ready</p>'])(
    'counts and navigates every whole word in %s',
    async (source) => {
      const user = userEvent.setup()
      const { container: scope } = render(
        <p data-message-part-id="a1-part-0">
          Ready
          <br />
          Ready then Ready
        </p>
      )
      const paragraph = scope.firstElementChild!
      const scrollToRange = vi.fn<(range: Range) => void>()
      render(
        <MessageListSearch
          messages={[{ id: 'a1', role: 'assistant', status: 'success', topicId: 't1', createdAt: '2026-01-01' }]}
          partsByMessageId={{ a1: [{ type: 'text', text: source }] }}
          renderUserTextAsMarkdown={false}
          excludedMessageIds={NO_EXCLUDED_MESSAGE_IDS}
          isStreaming={false}
          locateMessage={vi.fn()}
          scrollToRange={scrollToRange}
          getOuterScroller={() => scope}
          scopeRef={{ current: scope }}
        />
      )

      act(() => commandMock.handler?.())
      await user.type(screen.getByRole('textbox'), 'Ready')
      await user.click(screen.getByRole('button', { name: 'button.whole_word' }))
      expect(screen.getByText('3')).toBeInTheDocument()

      const next = screen.getByRole('button', { name: 'common.next' })
      for (const [node, offset] of [
        [paragraph.firstChild, 0],
        [paragraph.lastChild, 0],
        [paragraph.lastChild, 11]
      ] as const) {
        await user.click(next)
        const range = scrollToRange.mock.lastCall?.[0]
        expect(range?.toString()).toBe('Ready')
        expect(range?.startContainer).toBe(node)
        expect(range?.startOffset).toBe(offset)
      }
    }
  )

  it('navigates only visible label or body text, not a file-link destination', async () => {
    const user = userEvent.setup()
    const { container: scope } = render(
      <div data-message-part-id="a1-part-0">
        <p>
          See <a href="file:///tmp/needle/summary.txt">the local file</a>
          <br />
        </p>
        <p>The needle is ready.</p>
      </div>
    )
    const scrollToRange = vi.fn<(range: Range) => void>()
    render(
      <MessageListSearch
        messages={[{ id: 'a1', role: 'assistant', status: 'success', topicId: 't1', createdAt: '2026-01-01' }]}
        partsByMessageId={{
          a1: [
            { type: 'text', text: 'See [the local file](file:///tmp/needle/summary.txt)<br>\n\nThe needle is ready.' }
          ]
        }}
        renderUserTextAsMarkdown={false}
        excludedMessageIds={NO_EXCLUDED_MESSAGE_IDS}
        isStreaming={false}
        locateMessage={vi.fn()}
        scrollToRange={scrollToRange}
        getOuterScroller={() => scope}
        scopeRef={{ current: scope }}
      />
    )
    act(() => commandMock.handler?.())
    await user.type(screen.getByRole('textbox'), 'needle')
    await user.click(screen.getByRole('button', { name: 'button.whole_word' }))
    expect(screen.getByText('1')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'common.next' }))
    expect(scrollToRange.mock.lastCall?.[0].startContainer).toBe(scope.querySelector('p:last-child')?.firstChild)
  })

  it('labels icon controls and exposes filter pressed states', async () => {
    const user = userEvent.setup()
    render(
      <MessageListSearch
        messages={[]}
        partsByMessageId={{}}
        renderUserTextAsMarkdown={false}
        excludedMessageIds={NO_EXCLUDED_MESSAGE_IDS}
        isStreaming={false}
        locateMessage={vi.fn()}
        scrollToRange={vi.fn()}
        getOuterScroller={() => null}
        scopeRef={{ current: null }}
      />
    )

    act(() => commandMock.handler?.())

    const includeUserButton = screen.getByRole('button', { name: 'button.includes_user_questions' })
    expect(includeUserButton).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'button.case_sensitive' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'button.whole_word' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'common.previous' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'common.next' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'common.close' })).toBeEnabled()

    await user.click(includeUserButton)
    expect(includeUserButton).toHaveAttribute('aria-pressed', 'true')
  })

  it('locates an unmounted part once, then navigates its mounted matches directly', async () => {
    const user = userEvent.setup()
    const scope = document.createElement('div')
    document.body.appendChild(scope)

    const message: MessageListItem = {
      id: 'a1',
      role: 'assistant',
      status: 'success',
      topicId: 'topic-1',
      createdAt: '2026-01-01T00:00:00.000Z'
    }
    const partsByMessageId = {
      a1: [{ type: 'text', text: 'apple apple' } as CherryMessagePart]
    }
    const locateMessage = vi.fn()
    const scrollToRange = vi.fn()

    render(
      <MessageListSearch
        messages={[message]}
        partsByMessageId={partsByMessageId}
        renderUserTextAsMarkdown={false}
        excludedMessageIds={NO_EXCLUDED_MESSAGE_IDS}
        isStreaming={false}
        locateMessage={locateMessage}
        scrollToRange={scrollToRange}
        getOuterScroller={() => scope}
        scopeRef={{ current: scope }}
      />
    )

    act(() => commandMock.handler?.())
    await user.type(screen.getByRole('textbox'), 'apple')
    const next = screen.getByRole('button', { name: 'common.next' })
    await waitFor(() => expect(next).toBeEnabled())

    await user.click(next)
    expect(locateMessage).toHaveBeenCalledTimes(1)
    expect(scrollToRange).not.toHaveBeenCalled()

    act(() => {
      const partElement = document.createElement('div')
      partElement.dataset.messagePartId = 'a1-part-0'
      partElement.textContent = 'apple apple'
      scope.appendChild(partElement)
    })
    await waitFor(() => expect(scrollToRange).toHaveBeenCalledTimes(1))

    await user.click(next)
    await waitFor(() => expect(scrollToRange).toHaveBeenCalledTimes(2))
    expect(locateMessage).toHaveBeenCalledTimes(1)

    scope.remove()
  })

  it('navigates and highlights mounted intermediate assistant text when kept inline', async () => {
    const customHighlights = installCustomHighlightsMock()
    const scope = document.createElement('div')
    for (const [index, text] of [
      [0, 'first apple'],
      [2, 'second apple'],
      [4, 'final apple']
    ] as const) {
      const partElement = document.createElement('div')
      partElement.dataset.messagePartId = `a1-part-${index}`
      partElement.textContent = text
      scope.appendChild(partElement)
    }
    document.body.appendChild(scope)

    const scrollToRange = vi.fn()
    const view = render(
      <MessageListSearch
        messages={[
          {
            id: 'a1',
            role: 'assistant',
            status: 'success',
            topicId: 'topic-1',
            createdAt: '2026-01-01T00:00:00.000Z'
          }
        ]}
        partsByMessageId={{
          a1: [
            { type: 'text', text: 'first apple' },
            { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
            { type: 'text', text: 'second apple' },
            { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
            { type: 'text', text: 'final apple' }
          ] as CherryMessagePart[]
        }}
        renderUserTextAsMarkdown={false}
        keepIntermediateAssistantText
        excludedMessageIds={NO_EXCLUDED_MESSAGE_IDS}
        isStreaming={false}
        locateMessage={vi.fn()}
        scrollToRange={scrollToRange}
        getOuterScroller={() => scope}
        scopeRef={{ current: scope }}
      />
    )

    try {
      const user = userEvent.setup()
      act(() => commandMock.handler?.())
      await user.type(screen.getByRole('textbox'), 'apple')
      expect(await screen.findByText('3')).toBeInTheDocument()
      const next = screen.getByRole('button', { name: 'common.next' })

      await user.click(next)
      await waitFor(() => expect(scrollToRange).toHaveBeenCalledTimes(1))
      expect((scrollToRange.mock.calls[0][0] as Range).toString()).toBe('apple')
      expect(
        (scrollToRange.mock.calls[0][0] as Range).commonAncestorContainer.parentElement?.dataset.messagePartId
      ).toBe('a1-part-0')
      await waitFor(() =>
        expect(customHighlights.highlights.set).toHaveBeenCalledWith('message-search-current', expect.anything())
      )

      customHighlights.highlights.set.mockClear()
      await user.click(next)
      await waitFor(() => expect(scrollToRange).toHaveBeenCalledTimes(2))
      expect(
        (scrollToRange.mock.calls[1][0] as Range).commonAncestorContainer.parentElement?.dataset.messagePartId
      ).toBe('a1-part-2')
      await waitFor(() =>
        expect(customHighlights.highlights.set).toHaveBeenCalledWith('message-search-current', expect.anything())
      )
    } finally {
      view.unmount()
      scope.remove()
      customHighlights.restore()
    }
  })

  it('refreshes highlights only after exact navigation has visually settled', async () => {
    const customHighlights = installCustomHighlightsMock()
    const animationFrames: FrameRequestCallback[] = []
    const requestAnimationFrameSpy = vi
      .spyOn(globalThis, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        animationFrames.push(callback)
        return animationFrames.length
      })
    const cancelAnimationFrameSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {})
    const createTreeWalkerSpy = vi.spyOn(document, 'createTreeWalker')
    const scope = document.createElement('div')
    const partElement = document.createElement('div')
    const secondPartElement = document.createElement('div')
    partElement.dataset.messagePartId = 'a1-part-0'
    secondPartElement.dataset.messagePartId = 'a1-part-1'
    partElement.textContent = 'apple apple'
    secondPartElement.textContent = 'apple apple'
    scope.append(partElement, secondPartElement)
    document.body.appendChild(scope)

    const scrollToRange = vi.fn()
    const message: MessageListItem = {
      id: 'a1',
      role: 'assistant',
      status: 'success',
      topicId: 'topic-1',
      createdAt: '2026-01-01T00:00:00.000Z'
    }
    const view = render(
      <MessageListSearch
        messages={[message]}
        partsByMessageId={{
          a1: [
            { type: 'text', text: 'apple apple' },
            { type: 'text', text: 'apple apple' }
          ]
        }}
        renderUserTextAsMarkdown={false}
        excludedMessageIds={NO_EXCLUDED_MESSAGE_IDS}
        isStreaming={false}
        locateMessage={vi.fn()}
        scrollToRange={scrollToRange}
        getOuterScroller={() => scope}
        scopeRef={{ current: scope }}
      />
    )

    try {
      const user = userEvent.setup()
      act(() => commandMock.handler?.())
      await user.type(screen.getByRole('textbox'), 'apple')
      const next = screen.getByRole('button', { name: 'common.next' })
      await waitFor(() => expect(next).toBeEnabled())
      await waitFor(() => expect(customHighlights.highlights.set).toHaveBeenCalled())

      customHighlights.highlights.set.mockClear()

      await user.click(next)
      await waitFor(() => expect(scrollToRange).toHaveBeenCalledTimes(1))
      expect(customHighlights.highlights.set).not.toHaveBeenCalled()

      act(() => animationFrames.shift()?.(0))
      expect(customHighlights.highlights.set).not.toHaveBeenCalled()
      act(() => animationFrames.shift()?.(16))

      expect(customHighlights.highlights.set).toHaveBeenCalledWith('message-search-current', expect.anything())
    } finally {
      view.unmount()
      scope.remove()
      requestAnimationFrameSpy.mockRestore()
      cancelAnimationFrameSpy.mockRestore()
      createTreeWalkerSpy.mockRestore()
      customHighlights.restore()
    }
  })

  it('cancels pending navigation when its result disappears', async () => {
    const user = userEvent.setup()
    const scope = document.createElement('div')
    document.body.appendChild(scope)

    const message: MessageListItem = {
      id: 'a1',
      role: 'assistant',
      status: 'success',
      topicId: 'topic-1',
      createdAt: '2026-01-01T00:00:00.000Z'
    }
    const props = {
      messages: [message],
      renderUserTextAsMarkdown: false,
      excludedMessageIds: NO_EXCLUDED_MESSAGE_IDS,
      isStreaming: false,
      locateMessage: vi.fn(),
      scrollToRange: vi.fn(),
      getOuterScroller: () => scope,
      scopeRef: { current: scope }
    }
    const view = render(
      <MessageListSearch {...props} partsByMessageId={{ a1: [{ type: 'text', text: 'apple apple' }] }} />
    )

    act(() => commandMock.handler?.())
    await user.type(screen.getByRole('textbox'), 'apple')
    const next = screen.getByRole('button', { name: 'common.next' })
    await waitFor(() => expect(next).toBeEnabled())

    await user.click(next)
    view.rerender(<MessageListSearch {...props} partsByMessageId={{ a1: [{ type: 'text', text: 'banana' }] }} />)
    view.rerender(<MessageListSearch {...props} partsByMessageId={{ a1: [{ type: 'text', text: 'apple apple' }] }} />)
    act(() => {
      const partElement = document.createElement('div')
      partElement.dataset.messagePartId = 'a1-part-0'
      partElement.textContent = 'apple apple'
      scope.appendChild(partElement)
    })

    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    })
    expect(props.scrollToRange).not.toHaveBeenCalled()
    scope.remove()
  })

  it('expands a collapsed user part before completing navigation', async () => {
    const user = userEvent.setup()
    const scope = document.createElement('div')
    const partElement = document.createElement('div')
    const preview = document.createElement('span')
    const toggle = document.createElement('button')
    partElement.dataset.messagePartId = 'u1-part-0'
    preview.textContent = 'preview only'
    toggle.dataset.userMessageContentToggle = ''
    toggle.setAttribute('aria-expanded', 'false')
    toggle.addEventListener('click', () => {
      toggle.setAttribute('aria-expanded', 'true')
      preview.textContent = 'preview only hidden apple'
    })
    partElement.append(preview, toggle)
    scope.appendChild(partElement)
    document.body.appendChild(scope)

    const message: MessageListItem = {
      id: 'u1',
      role: 'user',
      status: 'success',
      topicId: 'topic-1',
      createdAt: '2026-01-01T00:00:00.000Z'
    }
    const scrollToRange = vi.fn()

    render(
      <MessageListSearch
        messages={[message]}
        partsByMessageId={{ u1: [{ type: 'text', text: 'preview only hidden apple' }] }}
        renderUserTextAsMarkdown={false}
        excludedMessageIds={NO_EXCLUDED_MESSAGE_IDS}
        isStreaming={false}
        locateMessage={vi.fn()}
        scrollToRange={scrollToRange}
        getOuterScroller={() => scope}
        scopeRef={{ current: scope }}
      />
    )

    act(() => commandMock.handler?.())
    await user.type(screen.getByRole('textbox'), 'apple')
    await user.click(screen.getByRole('button', { name: 'button.includes_user_questions' }))
    const next = screen.getByRole('button', { name: 'common.next' })
    await waitFor(() => expect(next).toBeEnabled())
    await user.click(next)

    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'true'))
    await waitFor(() => expect(scrollToRange).toHaveBeenCalledTimes(1))

    scope.remove()
  })

  it('navigates a multi-model result at message-group granularity', async () => {
    const user = userEvent.setup()
    const scope = document.createElement('div')
    document.body.appendChild(scope)
    const messages: MessageListItem[] = [
      {
        id: 'a1',
        parentId: 'u1',
        role: 'assistant',
        status: 'success',
        topicId: 'topic-1',
        createdAt: '2026-01-01T00:00:00.000Z'
      },
      {
        id: 'a2',
        parentId: 'u1',
        role: 'assistant',
        status: 'success',
        topicId: 'topic-1',
        createdAt: '2026-01-01T00:00:01.000Z'
      }
    ]
    const locateMessage = vi.fn()
    const scrollToRange = vi.fn()

    render(
      <MessageListSearch
        messages={messages}
        partsByMessageId={{
          a1: [{ type: 'text', text: 'apple apple' }],
          a2: [{ type: 'text', text: 'another apple' }]
        }}
        renderUserTextAsMarkdown={false}
        excludedMessageIds={NO_EXCLUDED_MESSAGE_IDS}
        isStreaming={false}
        locateMessage={locateMessage}
        scrollToRange={scrollToRange}
        getOuterScroller={() => scope}
        scopeRef={{ current: scope }}
      />
    )

    act(() => commandMock.handler?.())
    await user.type(screen.getByRole('textbox'), 'apple')
    const next = screen.getByRole('button', { name: 'common.next' })
    await waitFor(() => expect(next).toBeEnabled())
    await user.click(next)

    expect(locateMessage).toHaveBeenCalledTimes(1)
    expect(scrollToRange).not.toHaveBeenCalled()
    scope.remove()
  })
})
