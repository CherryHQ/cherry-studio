import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CommandContextKeyProvider } from '@renderer/components/command/CommandContextKeyProvider'
import { CommandProvider } from '@renderer/components/command/CommandProvider'
import { useCommandHandler } from '@renderer/hooks/command'

import { ComposerFocusShortcut } from '../ComposerFocusShortcut'

const state = vi.hoisted(() => ({ active: true }))

vi.mock('@renderer/hooks/tab', () => ({ useIsActiveTab: () => state.active }))

function Composer({
  text,
  filesCount,
  create,
  editable
}: {
  text: string
  filesCount: number
  create: () => void
  editable: boolean
}) {
  const frame = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLDivElement>(null)
  useCommandHandler('topic.create', create)
  return (
    <>
      <div ref={frame}>
        <div role="textbox" aria-label="Message" ref={input} contentEditable suppressContentEditableWarning>
          {text}
        </div>
      </div>
      <input aria-label="Search" />
      <ComposerFocusShortcut
        inputRef={frame}
        editable={editable}
        draft={{ text, filesCount, tokens: [] }}
        focus={() => input.current?.focus()}
      />
    </>
  )
}

function mount(editable = true) {
  const create = vi.fn()
  const page = (text = '', filesCount = 0) => (
    <CommandContextKeyProvider>
      <CommandProvider>
        <Composer text={text} filesCount={filesCount} create={create} editable={editable} />
      </CommandProvider>
    </CommandContextKeyProvider>
  )
  const view = render(page())
  return {
    create,
    page,
    view,
    container: view.container,
    input: screen.getByRole('textbox', { name: 'Message' }),
    user: userEvent.setup()
  }
}

describe('ComposerFocusShortcut', () => {
  beforeEach(() => {
    state.active = true
    MockUsePreferenceUtils.resetMocks()
  })
  afterEach(cleanup)

  it('allows New Conversation only in the empty composer and keeps drafts and unrelated fields protected', async () => {
    const { create, page, view, user } = mount()
    await user.keyboard('{Control>}i{/Control}')
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus()
    await user.keyboard('{Control>}n{/Control}')
    expect(create).toHaveBeenCalledOnce()

    view.rerender(page('Unsent'))
    await user.keyboard('{Control>}n{/Control}')
    view.rerender(page('', 1))
    await user.keyboard('{Control>}n{/Control}')
    view.rerender(page())
    await user.click(screen.getByRole('textbox', { name: 'Search' }))
    await user.keyboard('{Control>}n{/Control}')
    expect(create).toHaveBeenCalledOnce()
  })

  it('focuses the active composer without rendering a reminder', async () => {
    const { container, input, user } = mount()
    expect(container).toHaveTextContent('')
    expect(screen.queryByText('Ctrl+I')).not.toBeInTheDocument()
    await user.keyboard('{Control>}i{/Control}')
    expect(input).toHaveFocus()
  })

  it('follows a customized binding without rendering a reminder', async () => {
    MockUsePreferenceUtils.setPreferenceValue('shortcut.chat.input.focus', {
      binding: ['CommandOrControl', 'L'],
      enabled: true
    })
    const { input, user } = mount()
    expect(screen.queryByText('Ctrl+L')).not.toBeInTheDocument()
    await user.keyboard('{Control>}i{/Control}')
    expect(input).not.toHaveFocus()
    await user.keyboard('{Control>}l{/Control}')
    expect(input).toHaveFocus()
  })

  it('does not activate a background tab', async () => {
    state.active = false
    const { input, user } = mount()
    await user.keyboard('{Control>}i{/Control}')
    expect(input).not.toHaveFocus()
  })

  it.each(['disabled', 'readonly'])('ignores the shortcut when %s', async (mode) => {
    if (mode === 'disabled') {
      MockUsePreferenceUtils.setPreferenceValue('shortcut.chat.input.focus', {
        binding: ['CommandOrControl', 'I'],
        enabled: false
      })
    }
    const { input, user } = mount(mode !== 'readonly')
    expect(screen.queryByText('Ctrl+I')).not.toBeInTheDocument()
    await user.keyboard('{Control>}i{/Control}')
    expect(input).not.toHaveFocus()
  })
})
