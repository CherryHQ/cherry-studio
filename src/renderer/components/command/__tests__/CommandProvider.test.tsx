import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { type ReactNode, useLayoutEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fixture } from '@renderer/services/command/__tests__/fixtures'
import type { CommandId } from '@shared/utils/command'

const { loggerMock, preferenceValues } = vi.hoisted(() => ({
  loggerMock: {
    warn: vi.fn(),
    error: vi.fn()
  },
  preferenceValues: {} as Record<string, unknown>
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => loggerMock
  }
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: (key: string) => [preferenceValues[key] ?? false, vi.fn()],
  useMultiplePreferences: () => [preferenceValues, vi.fn()]
}))

import {
  type CommandHandler,
  useCommandContextKey,
  useCommandHandler,
  useCommandRuntime
} from '@renderer/hooks/command'

import { CommandContextKeyProvider } from '../CommandContextKeyProvider'
import { CommandProvider } from '../CommandProvider'

function RegisteredCommand({
  command,
  enabled = true,
  onExecute
}: {
  command: CommandId
  enabled?: boolean
  onExecute: () => void
}) {
  useCommandHandler(command, onExecute, { enabled })
  return null
}

function renderProvider(children: ReactNode) {
  return render(
    <CommandContextKeyProvider>
      <CommandProvider>{children}</CommandProvider>
    </CommandContextKeyProvider>
  )
}

function dispatchShortcut(init: KeyboardEventInit) {
  const event = new KeyboardEvent('keydown', {
    key: 'n',
    code: 'KeyN',
    ctrlKey: true,
    cancelable: true,
    ...init
  })
  const preventDefault = vi.spyOn(event, 'preventDefault')
  window.dispatchEvent(event)
  return preventDefault
}

describe('CommandProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
    for (const key of Object.keys(preferenceValues)) {
      delete preferenceValues[key]
    }
  })

  it('executes the matching command from keyboard input', () => {
    const onExecute = vi.fn()
    renderProvider(<RegisteredCommand command="topic.create" onExecute={onExecute} />)

    const preventDefault = dispatchShortcut({})

    expect(onExecute).toHaveBeenCalledOnce()
    expect(preventDefault).toHaveBeenCalledOnce()
  })

  it('cycles conversations on default shortcuts outside the composer without consuming them inside it', () => {
    const next = vi.fn()
    const prev = vi.fn()
    renderProvider(
      <>
        <RegisteredCommand command="chat.conversation.next" onExecute={next} />
        <RegisteredCommand command="chat.conversation.prev" onExecute={prev} />
        <div contentEditable="true" data-testid="composer" />
      </>
    )
    const nextKey = { key: 'n', code: 'KeyN', ctrlKey: true, altKey: true, cancelable: true }
    const prevKey = { ...nextKey, key: 'p', code: 'KeyP' }

    expect(fireEvent.keyDown(screen.getByTestId('composer'), nextKey)).toBe(true)
    expect(fireEvent.keyDown(screen.getByTestId('composer'), prevKey)).toBe(true)
    expect(next).not.toHaveBeenCalled()
    expect(prev).not.toHaveBeenCalled()

    expect(dispatchShortcut(nextKey)).toHaveBeenCalledOnce()
    expect(dispatchShortcut(prevKey)).toHaveBeenCalledOnce()
    expect(next).toHaveBeenCalledOnce()
    expect(prev).toHaveBeenCalledOnce()
  })

  it('dispatches a saved conversation rebind and never restores an explicitly cleared default', () => {
    preferenceValues['chat.conversation.next'] = { binding: ['CommandOrControl', 'Shift', 'N'], enabled: true }
    preferenceValues['chat.conversation.prev'] = { binding: [], enabled: true }
    const next = vi.fn()
    const prev = vi.fn()
    renderProvider(
      <>
        <RegisteredCommand command="chat.conversation.next" onExecute={next} />
        <RegisteredCommand command="chat.conversation.prev" onExecute={prev} />
      </>
    )

    expect(dispatchShortcut({ altKey: true })).not.toHaveBeenCalled()
    expect(dispatchShortcut({ key: 'p', code: 'KeyP', altKey: true })).not.toHaveBeenCalled()
    expect(next).not.toHaveBeenCalled()
    expect(prev).not.toHaveBeenCalled()
    expect(dispatchShortcut({ shiftKey: true })).toHaveBeenCalledOnce()
    expect(next).toHaveBeenCalledOnce()
  })

  it('checks only matching handlers and gives remapped built-ins priority over contributed shortcuts', () => {
    const command = 'plugin.fixture.create'
    const plugin = vi.fn()
    const builtin = vi.fn()
    const available = vi.fn(() => true)
    const shouldHandleKeyEvent = vi.fn(() => true)
    preferenceValues['topic.create'] = { binding: ['CommandOrControl', 'U'], enabled: true }
    function Handler() {
      useCommandHandler('topic.create', builtin, { enabled: available, shouldHandleKeyEvent })
      return null
    }
    const unregister = fixture.command(command, plugin)
    const releaseN = fixture.binding({ command, key: 'CommandOrControl+N' })
    const releaseU = fixture.binding({ command, key: 'CommandOrControl+U' })
    try {
      renderProvider(<Handler />)
      expect(dispatchShortcut({})).toHaveBeenCalledOnce()
      expect(plugin).toHaveBeenCalledOnce()
      expect(available).not.toHaveBeenCalled()
      expect(dispatchShortcut({ key: 'u', code: 'KeyU' })).toHaveBeenCalledOnce()
      expect(builtin).toHaveBeenCalledOnce()
      expect(plugin).toHaveBeenCalledOnce()
      expect(available).toHaveBeenCalledOnce()

      shouldHandleKeyEvent.mockReturnValue(false)
      expect(dispatchShortcut({ key: 'u', code: 'KeyU' })).not.toHaveBeenCalled()
      expect(builtin).toHaveBeenCalledOnce()
      expect(plugin).toHaveBeenCalledOnce()

      available.mockReturnValue(false)
      expect(dispatchShortcut({ key: 'u', code: 'KeyU' })).toHaveBeenCalledOnce()
      expect(plugin).toHaveBeenCalledTimes(2)
    } finally {
      releaseN()
      releaseU()
      unregister()
    }
  })

  it.each([
    ['j', 'KeyJ', 'chat.message.focus_next', 'agent.workbench.open_terminal'],
    ['k', 'KeyK', 'chat.message.focus_prev', 'chat.context.toggle_new']
  ] as const)(
    'routes shared %s defaults and lets a rebound command execute in the transcript',
    (key, code, turn, other) => {
      const navigate = vi.fn()
      const runOther = vi.fn()
      function Transcript({ active }: { active: boolean }) {
        useCommandContextKey('chat.messages.focused', active)
        useCommandContextKey('agent.workbench.active', true)
        return (
          <>
            <RegisteredCommand command={turn} onExecute={navigate} />
            <RegisteredCommand command={other} onExecute={runOther} />
          </>
        )
      }
      const provider = (active: boolean) => (
        <CommandContextKeyProvider>
          <CommandProvider>
            <Transcript active={active} />
          </CommandProvider>
        </CommandContextKeyProvider>
      )
      const view = render(provider(true))

      expect(dispatchShortcut({ key, code })).toHaveBeenCalledOnce()
      expect(navigate).toHaveBeenCalledOnce()
      expect(runOther).not.toHaveBeenCalled()

      view.rerender(provider(false))
      expect(dispatchShortcut({ key, code })).toHaveBeenCalledOnce()
      expect(runOther).toHaveBeenCalledOnce()

      preferenceValues[other] = { binding: ['CommandOrControl', 'Shift', key.toUpperCase()], enabled: true }
      view.rerender(provider(true))
      expect(dispatchShortcut({ key, code, shiftKey: true })).toHaveBeenCalledOnce()
      expect(runOther).toHaveBeenCalledTimes(2)
      expect(dispatchShortcut({ key, code })).toHaveBeenCalledOnce()
      expect(navigate).toHaveBeenCalledTimes(2)
    }
  )

  it('does not intercept command shortcuts without an active handler', () => {
    renderProvider(null)

    const preventDefault = dispatchShortcut({})

    expect(preventDefault).not.toHaveBeenCalled()
  })

  it('uses the most recently registered handler and falls back after unregister', () => {
    const first = vi.fn()
    const second = vi.fn()

    const { rerender } = render(
      <CommandContextKeyProvider>
        <CommandProvider>
          <RegisteredCommand command="topic.create" onExecute={first} />
          <RegisteredCommand command="topic.create" onExecute={second} />
        </CommandProvider>
      </CommandContextKeyProvider>
    )

    dispatchShortcut({})
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledOnce()

    rerender(
      <CommandContextKeyProvider>
        <CommandProvider>
          <RegisteredCommand command="topic.create" onExecute={first} />
        </CommandProvider>
      </CommandContextKeyProvider>
    )

    dispatchShortcut({})
    expect(first).toHaveBeenCalledOnce()
  })

  it('does not intercept disabled handlers', () => {
    const onExecute = vi.fn()
    renderProvider(<RegisteredCommand command="topic.create" enabled={false} onExecute={onExecute} />)

    const preventDefault = dispatchShortcut({})

    expect(onExecute).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
  })

  it('reads handler availability at the key event', () => {
    const onExecute = vi.fn()
    let available = false

    function LiveAvailability() {
      useCommandHandler('topic.create', onExecute, { enabled: () => available })
      return null
    }

    renderProvider(<LiveAvailability />)

    const blocked = dispatchShortcut({})
    expect(onExecute).not.toHaveBeenCalled()
    expect(blocked).not.toHaveBeenCalled()

    available = true
    const allowed = dispatchShortcut({})
    expect(onExecute).toHaveBeenCalledOnce()
    expect(allowed).toHaveBeenCalledOnce()

    available = false
    const blockedAgain = dispatchShortcut({})
    expect(onExecute).toHaveBeenCalledOnce()
    expect(blockedAgain).not.toHaveBeenCalled()
  })

  it('skips composing events', () => {
    const onExecute = vi.fn()
    renderProvider(<RegisteredCommand command="topic.create" onExecute={onExecute} />)

    dispatchShortcut({ isComposing: true })

    expect(onExecute).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'a contenteditable element', target: 'contenteditable' },
    { name: 'an input', target: 'input' }
  ])('skips no-modifier shortcuts when $name is focused', ({ target }) => {
    const onExecute = vi.fn()
    const testId = `editable-${target}`
    renderProvider(
      <>
        <RegisteredCommand command="app.fullscreen.exit" onExecute={onExecute} />
        {target === 'input' ? <input data-testid={testId} /> : <div contentEditable="true" data-testid={testId} />}
      </>
    )

    fireEvent.keyDown(screen.getByTestId(testId), {
      key: 'Escape',
      code: 'Escape',
      cancelable: true
    })

    expect(onExecute).not.toHaveBeenCalled()
  })

  it('still dispatches modifier shortcuts when an editable target is focused', () => {
    const onExecute = vi.fn()
    renderProvider(
      <>
        <RegisteredCommand command="chat.message.search" onExecute={onExecute} />
        <div contentEditable="true" data-testid="editable" />
      </>
    )

    fireEvent.keyDown(screen.getByTestId('editable'), {
      key: 'f',
      code: 'KeyF',
      ctrlKey: true,
      cancelable: true
    })

    expect(onExecute).toHaveBeenCalledOnce()
  })

  it.each([
    { key: 'n', ctrlKey: true },
    { key: 'n', metaKey: true },
    { key: 'u', ctrlKey: true },
    { key: 'u', metaKey: true }
  ])('leaves drafts untouched until focus leaves the editor for %j', (shortcut) => {
    if (shortcut.key === 'u') {
      preferenceValues['topic.create'] = { binding: ['CommandOrControl', 'U'], enabled: true }
    }
    const createTopic = vi.fn()
    renderProvider(
      <>
        <RegisteredCommand command="topic.create" onExecute={createTopic} />
        <div role="textbox" aria-label="Message" contentEditable suppressContentEditableWarning>
          <span>Rich draft</span>
        </div>
        <textarea defaultValue="Plain draft" />
        <input defaultValue="Short draft" />
        <button type="button">Topics</button>
      </>
    )

    const event = { ...shortcut, code: shortcut.key === 'n' ? 'KeyN' : 'KeyU', cancelable: true }
    function expectIgnored(target: HTMLElement) {
      const allowed = fireEvent.keyDown(target, event)
      expect(createTopic).not.toHaveBeenCalled()
      expect(allowed).toBe(true)
    }

    const editor = screen.getByRole('textbox', { name: 'Message' })
    editor.focus()
    expectIgnored(editor)
    expectIgnored(screen.getByText('Rich draft'))
    expect(editor).toHaveTextContent('Rich draft')

    for (const draft of ['Plain draft', 'Short draft']) {
      const field = screen.getByDisplayValue(draft)
      field.focus()
      expectIgnored(field)
      expect(field).toHaveValue(draft)
    }

    const button = screen.getByRole('button', { name: 'Topics' })
    button.focus()
    expect(fireEvent.keyDown(button, event)).toBe(false)
    expect(createTopic).toHaveBeenCalledOnce()
  })
})

describe('keyboard routing predicates', () => {
  function PredicateCommand({ accept, onExecute }: { accept: boolean; onExecute: () => void }) {
    useCommandHandler('topic.create', onExecute, { shouldHandleKeyEvent: () => accept })
    return null
  }

  it('ignores the legacy IME composition key code', () => {
    const execute = vi.fn()
    renderProvider(<RegisteredCommand command="topic.create" onExecute={execute} />)
    const prevented = dispatchShortcut({ keyCode: 229 })
    expect(execute).not.toHaveBeenCalled()
    expect(prevented).not.toHaveBeenCalled()
  })

  it('uses the latest predicate and active registration without falling back', () => {
    const first = vi.fn()
    const second = vi.fn()
    const tree = (accept: boolean, showSecond: boolean) => (
      <CommandContextKeyProvider>
        <CommandProvider>
          <PredicateCommand accept onExecute={first} />
          {showSecond && <PredicateCommand accept={accept} onExecute={second} />}
        </CommandProvider>
      </CommandContextKeyProvider>
    )
    const { rerender } = render(tree(false, true))
    expect(dispatchShortcut({})).not.toHaveBeenCalled()
    expect(first).not.toHaveBeenCalled()
    expect(second).not.toHaveBeenCalled()
    rerender(tree(true, true))
    expect(dispatchShortcut({})).toHaveBeenCalledOnce()
    expect(second).toHaveBeenCalledOnce()
    rerender(tree(false, false))
    expect(dispatchShortcut({})).toHaveBeenCalledOnce()
    expect(first).toHaveBeenCalledOnce()
  })

  it('dispatches a pre-cancelled event when no predicate is provided', () => {
    const execute = vi.fn()
    renderProvider(<RegisteredCommand command="topic.create" onExecute={execute} />)
    const event = new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', ctrlKey: true, cancelable: true })
    event.preventDefault()
    window.dispatchEvent(event)
    expect(execute).toHaveBeenCalledOnce()
  })

  it('executes the matched callback even when a predicate updates its live source', () => {
    const first = vi.fn()
    const replacement = vi.fn()
    function ChangingSource() {
      const runtime = useCommandRuntime()
      useLayoutEffect(() => {
        const source: { current: CommandHandler } = { current: first }
        return runtime.registerHandler('topic.create', source, {
          shouldHandleKeyEvent: () => {
            source.current = replacement
            return true
          }
        })
      }, [runtime])
      return null
    }
    renderProvider(<ChangingSource />)
    dispatchShortcut({})
    expect(first).toHaveBeenCalledOnce()
    expect(replacement).not.toHaveBeenCalled()
    dispatchShortcut({})
    expect(first).toHaveBeenCalledOnce()
    expect(replacement).toHaveBeenCalledOnce()
  })
})
