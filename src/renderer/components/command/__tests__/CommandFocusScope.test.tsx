import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, render, screen } from '@testing-library/react'
import { type ReactNode, use, useLayoutEffect, useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Dialog, DialogContent, DialogTitle } from '@cherrystudio/ui'
import {
  CommandFocusScopeContext,
  type CommandFocusScopeState,
  useCommandContextKey,
  useCommandContextReader,
  useCommandHandler
} from '@renderer/hooks/command'
import type { RendererCommandContextKey } from '@renderer/hooks/command'
import type { ContextValue } from '@shared/types/command'
import type { CommandId } from '@shared/utils/command'
import { evaluateContextExpr, parseContextExpr } from '@shared/utils/command'

import { CommandContextKeyProvider } from '../CommandContextKeyProvider'
import { CommandFocusScope, CommandKeyboardLayer } from '../CommandFocusScope'
import { CommandProvider } from '../CommandProvider'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('@renderer/utils/platform', () => ({ platform: 'win32' }))

function CommandCounter({
  name,
  command = 'topic.create',
  enabled = true,
  allowInKeyboardLayer = false
}: {
  name: string
  command?: CommandId
  enabled?: boolean
  allowInKeyboardLayer?: boolean
}) {
  const [count, setCount] = useState(0)
  useCommandHandler(command, () => setCount((value) => value + 1), { enabled, allowInKeyboardLayer })
  return <output aria-label={`${name} actions`}>{count}</output>
}

function Surface({
  name,
  active = true,
  enabled = true,
  command,
  context,
  children
}: {
  name: string
  active?: boolean
  enabled?: boolean
  command?: CommandId
  context?: Partial<Record<RendererCommandContextKey, ContextValue>>
  children?: ReactNode
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  return (
    <CommandFocusScope rootRef={rootRef} active={active} context={context}>
      <div ref={rootRef}>
        <button type="button">Focus {name}</button>
        <CommandCounter name={name} command={command} enabled={enabled} />
        {children}
      </div>
    </CommandFocusScope>
  )
}

function Providers({ children }: { children: ReactNode }) {
  return (
    <CommandContextKeyProvider>
      <CommandProvider>{children}</CommandProvider>
    </CommandContextKeyProvider>
  )
}

function LocalContext({ value = true }: { value?: boolean }) {
  useCommandContextKey('chat.active', value)
  return null
}

function ContextIndicator({ name }: { name: string }) {
  const context = useCommandContextReader()
  const active = evaluateContextExpr(parseContextExpr('chat.active'), context)
  return <output aria-label={`${name} chat context`}>{String(active)}</output>
}

function pressShortcut(target: HTMLElement, key = 'n', code = 'KeyN') {
  const event = new KeyboardEvent('keydown', { key, code, ctrlKey: true, bubbles: true, cancelable: true })
  // Dispatch in the same turn as focus so routing cannot rely on a later effect.
  act(() => {
    target.focus()
    target.dispatchEvent(event)
  })
  return event.defaultPrevented
}

function replayShortcut(target?: Node) {
  const event = new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', ctrlKey: true, cancelable: true })
  if (target) Object.defineProperty(event, 'target', { value: target })
  act(() => {
    window.dispatchEvent(event)
  })
  return event.defaultPrevented
}

function dispatchCloseShortcut(target: Document | HTMLElement) {
  const event = new KeyboardEvent('keydown', {
    key: 'w',
    code: 'KeyW',
    ctrlKey: true,
    bubbles: true,
    cancelable: true
  })
  act(() => {
    target.dispatchEvent(event)
  })
  return event.defaultPrevented
}

describe('CommandFocusScope', () => {
  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
  })

  afterEach(cleanup)

  it('walks a window-only replay target to the nearest registered root and stops at an inactive root', () => {
    render(
      <Providers>
        <CommandCounter name="root" command="tab.close" />
        <Surface name="Files" command="tab.close">
          <Surface name="preview" command="tab.close" />
          <Surface name="inactive" command="tab.close" active={false} />
        </Surface>
      </Providers>
    )

    expect(replayShortcut(screen.getByRole('button', { name: 'Focus preview' }))).toBe(true)
    expect(replayShortcut(screen.getByRole('button', { name: 'Focus inactive' }))).toBe(false)
    expect(screen.getByLabelText('preview actions')).toHaveTextContent('1')
    for (const name of ['inactive', 'Files', 'root']) {
      expect(screen.getByLabelText(`${name} actions`)).toHaveTextContent('0')
    }
  })

  it('falls back to the root for an ordinary window event, an unowned element or a non-element target', () => {
    render(
      <Providers>
        <CommandCounter name="root" command="tab.close" />
        <button type="button">Outside Files</button>
        <Surface name="Files" command="tab.close" />
      </Providers>
    )
    const filesTarget = screen.getByRole('button', { name: 'Focus Files' })
    expect(replayShortcut()).toBe(true)
    expect(replayShortcut(screen.getByRole('button', { name: 'Outside Files' }))).toBe(true)
    expect(replayShortcut(filesTarget.firstChild!)).toBe(true)
    expect(screen.getByLabelText('root actions')).toHaveTextContent('3')
    expect(screen.getByLabelText('Files actions')).toHaveTextContent('0')
  })

  it('ignores a replay target whose registered scope has disconnected', () => {
    const { container } = render(
      <Providers>
        <CommandCounter name="root" command="tab.close" />
        <Surface name="Files" command="tab.close" />
      </Providers>
    )
    const filesTarget = screen.getByRole('button', { name: 'Focus Files' })
    container.remove()
    try {
      expect(replayShortcut(filesTarget)).toBe(true)
    } finally {
      document.body.append(container)
    }
    expect(screen.getByLabelText('root actions')).toHaveTextContent('1')
    expect(screen.getByLabelText('Files actions')).toHaveTextContent('0')
  })

  it('does not walk a substituted host target when the dispatch path already contains elements', () => {
    render(
      <Providers>
        <CommandCounter name="root" command="tab.close" />
        <button type="button">Outside Files</button>
        <Surface name="Files" command="tab.close" />
      </Providers>
    )
    const event = new KeyboardEvent('keydown', {
      key: 'w',
      code: 'KeyW',
      ctrlKey: true,
      bubbles: true,
      cancelable: true
    })
    Object.defineProperty(event, 'target', { value: screen.getByRole('button', { name: 'Focus Files' }) })
    act(() => {
      screen.getByRole('button', { name: 'Outside Files' }).dispatchEvent(event)
    })

    expect(event.defaultPrevented).toBe(true)
    expect(screen.getByLabelText('root actions')).toHaveTextContent('1')
    expect(screen.getByLabelText('Files actions')).toHaveTextContent('0')
  })

  it.each([true, false])(
    'applies keyboard layer boundaries to replay and ordinary window events (guarded=%s)',
    (guarded) => {
      render(
        <Providers>
          <CommandCounter name="root" command="tab.close" allowInKeyboardLayer />
          <Surface name="Files" command="tab.close" />
          <CommandKeyboardLayer active element={null} guardHostClose={guarded}>
            {null}
          </CommandKeyboardLayer>
        </Providers>
      )

      expect(replayShortcut(screen.getByRole('button', { name: 'Focus Files' }))).toBe(true)
      expect(replayShortcut()).toBe(true)
      expect(screen.getByLabelText('Files actions')).toHaveTextContent('0')
      expect(screen.getByLabelText('root actions')).toHaveTextContent(guarded ? '0' : '2')
    }
  )

  it.each([
    ['body', 'webview'],
    ['documentElement', 'iframe'],
    ['document', 'iframe']
  ] as const)('routes a %s keydown to the focused %s owner', (target, tag) => {
    render(
      <Providers>
        <CommandCounter name="root" command="tab.close" />
        <Surface name="Files" command="tab.close">
          {tag === 'webview' ? <webview title="Preview" tabIndex={0} /> : <iframe title="Preview" sandbox="" />}
        </Surface>
      </Providers>
    )
    const preview = screen.getByTitle('Preview')
    preview.focus()
    expect(preview).toHaveFocus()

    expect(dispatchCloseShortcut(target === 'document' ? document : document[target])).toBe(true)
    expect(screen.getByLabelText('Files actions')).toHaveTextContent('1')
    expect(screen.getByLabelText('root actions')).toHaveTextContent('0')
  })

  it('keeps document-root keydowns at the root when focus is on the body or a button', () => {
    render(
      <Providers>
        <CommandCounter name="root" command="tab.close" />
        <Surface name="Files" command="tab.close" />
      </Providers>
    )
    expect(document.body).toHaveFocus()
    expect(dispatchCloseShortcut(document.body)).toBe(true)

    const button = screen.getByRole('button', { name: 'Focus Files' })
    button.focus()
    expect(button).toHaveFocus()
    expect(dispatchCloseShortcut(document.body)).toBe(true)
    expect(screen.getByLabelText('Files actions')).toHaveTextContent('0')
    expect(screen.getByLabelText('root actions')).toHaveTextContent('2')
  })

  it('prefers the scope in the native event path over the focused preview', () => {
    render(
      <Providers>
        <CommandCounter name="root" command="tab.close" />
        <Surface name="Files" command="tab.close">
          <iframe title="Preview" sandbox="" />
        </Surface>
        <CommandFocusScope rootRef={{ current: document.body }}>
          <CommandCounter name="other" command="tab.close" />
        </CommandFocusScope>
      </Providers>
    )
    const preview = screen.getByTitle('Preview')
    preview.focus()
    expect(preview).toHaveFocus()

    expect(dispatchCloseShortcut(document.body)).toBe(true)
    expect(screen.getByLabelText('other actions')).toHaveTextContent('1')
    expect(screen.getByLabelText('Files actions')).toHaveTextContent('0')
    expect(screen.getByLabelText('root actions')).toHaveTextContent('0')
  })

  it.each([
    ['guarded', true, true, true],
    ['inactive', false, false, false]
  ] as const)('blocks the focused preview in the %s case', (_case, active, guarded, consumed) => {
    render(
      <Providers>
        <CommandCounter name="root" command="tab.close" allowInKeyboardLayer />
        <Surface name="Files" command="tab.close" active={active}>
          <iframe title="Preview" sandbox="" />
        </Surface>
        {guarded && (
          <CommandKeyboardLayer active element={null} guardHostClose>
            {null}
          </CommandKeyboardLayer>
        )}
      </Providers>
    )
    const preview = screen.getByTitle('Preview')
    preview.focus()
    expect(preview).toHaveFocus()

    expect(dispatchCloseShortcut(document.body)).toBe(consumed)
    expect(screen.getByLabelText('Files actions')).toHaveTextContent('0')
    expect(screen.getByLabelText('root actions')).toHaveTextContent('0')
  })

  it('keeps the host tab open while a guarded dialog or its nested dialog has focus', () => {
    function HostTab() {
      const [open, setOpen] = useState(true)
      useCommandHandler('tab.close', () => setOpen(false), { allowInKeyboardLayer: true })
      return open ? <span>Host tab</span> : null
    }
    const tree = (guarded: boolean, nested: boolean) => (
      <Providers>
        <HostTab />
        <Dialog open>
          <DialogContent guardDismiss={guarded} aria-describedby={undefined}>
            <DialogTitle>Draft dialog</DialogTitle>
            <input aria-label="Draft" />
            {nested && (
              <Dialog open>
                <DialogContent aria-describedby={undefined}>
                  <DialogTitle>Nested dialog</DialogTitle>
                  <input aria-label="Nested field" />
                </DialogContent>
              </Dialog>
            )}
          </DialogContent>
        </Dialog>
      </Providers>
    )
    const { rerender } = render(tree(true, false))
    expect(pressShortcut(screen.getByLabelText('Draft'), 'w', 'KeyW')).toBe(true)
    expect(screen.getByText('Host tab')).toBeInTheDocument()

    rerender(tree(true, true))
    expect(pressShortcut(screen.getByLabelText('Nested field'), 'w', 'KeyW')).toBe(true)
    expect(screen.getByText('Host tab')).toBeInTheDocument()

    rerender(tree(false, false))
    expect(pressShortcut(screen.getByLabelText('Draft'), 'w', 'KeyW')).toBe(true)
    expect(screen.queryByText('Host tab')).not.toBeInTheDocument()
  })

  it('keeps local command routing attached during descendant layout effects on rerender', () => {
    function LayoutShortcut({ revision }: { revision: number }) {
      const targetRef = useRef<HTMLButtonElement>(null)
      useLayoutEffect(() => {
        if (revision > 0) {
          targetRef.current?.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', ctrlKey: true, bubbles: true, cancelable: true })
          )
        }
      }, [revision])
      return (
        <button type="button" ref={targetRef}>
          Layout command target
        </button>
      )
    }
    const tree = (revision: number) => (
      <Providers>
        <CommandCounter name="root" />
        <Surface name="local">
          <LayoutShortcut revision={revision} />
        </Surface>
      </Providers>
    )
    const { rerender } = render(tree(0))
    rerender(tree(1))
    expect(screen.getByLabelText('local actions')).toHaveTextContent('1')
    expect(screen.getByLabelText('root actions')).toHaveTextContent('0')
  })

  it('routes commands through the replacement root after its DOM element changes', () => {
    function ReplacedRoot({ revision }: { revision: number }) {
      const rootRef = useRef<HTMLDivElement>(null)
      return (
        <CommandFocusScope rootRef={rootRef}>
          <div key={revision} ref={rootRef}>
            <button type="button">Focus replacement</button>
            <CommandCounter name="replacement" />
          </div>
        </CommandFocusScope>
      )
    }
    const tree = (revision: number) => (
      <Providers>
        <CommandCounter name="root" />
        <ReplacedRoot revision={revision} />
      </Providers>
    )
    const { rerender } = render(tree(0))
    expect(pressShortcut(screen.getByRole('button', { name: 'Focus replacement' }))).toBe(true)
    rerender(tree(1))
    expect(pressShortcut(screen.getByRole('button', { name: 'Focus replacement' }))).toBe(true)
    expect(screen.getByLabelText('replacement actions')).toHaveTextContent('1')
    expect(screen.getByLabelText('root actions')).toHaveTextContent('0')
  })

  it('keeps the external-store snapshot stable when inline scope options have not changed', () => {
    let scope: CommandFocusScopeState | null = null
    function ObserveScope() {
      scope = use(CommandFocusScopeContext)
      return <ContextIndicator name="observed" />
    }
    const tree = () => (
      <Providers>
        <Surface name="observed" context={{ 'chat.active': true }}>
          <ObserveScope />
        </Surface>
      </Providers>
    )
    const { rerender } = render(tree())
    const snapshot = scope!.getVersion()
    rerender(tree())
    // useSyncExternalStore must not see a new snapshot for unchanged scope state.
    expect(scope!.getVersion()).toBe(snapshot)
    expect(screen.getByLabelText('observed chat context')).toHaveTextContent('true')
  })

  it('refreshes inline scope context and restores inherited keys when an override is removed', () => {
    const tree = (context: Partial<Record<RendererCommandContextKey, ContextValue>>) => (
      <Providers>
        <Surface name="parent" context={{ 'chat.active': false }}>
          <Surface name="child" context={context}>
            <ContextIndicator name="child" />
          </Surface>
        </Surface>
      </Providers>
    )
    const { rerender } = render(tree({ 'chat.active': true }))
    expect(screen.getByLabelText('child chat context')).toHaveTextContent('true')

    rerender(tree({ 'chat.active': false }))
    expect(screen.getByLabelText('child chat context')).toHaveTextContent('false')
    rerender(tree({ 'chat.active': true }))
    expect(screen.getByLabelText('child chat context')).toHaveTextContent('true')
    rerender(tree({}))
    expect(screen.getByLabelText('child chat context')).toHaveTextContent('false')
  })

  it.each([false, true])('routes sibling commands by keyboard target with reversed order %s', (reverse) => {
    const names = reverse ? ['B', 'A'] : ['A', 'B']
    render(
      <Providers>
        {names.map((name) => (
          <Surface key={name} name={name} />
        ))}
      </Providers>
    )

    expect(pressShortcut(screen.getByRole('button', { name: 'Focus A' }))).toBe(true)
    expect(screen.getByLabelText('A actions')).toHaveTextContent('1')
    expect(screen.getByLabelText('B actions')).toHaveTextContent('0')

    expect(pressShortcut(screen.getByRole('button', { name: 'Focus B' }))).toBe(true)
    expect(screen.getByLabelText('A actions')).toHaveTextContent('1')
    expect(screen.getByLabelText('B actions')).toHaveTextContent('1')
  })

  it('uses the focused nested context and handler in the same dispatch', () => {
    render(
      <Providers>
        <Surface name="parent" command="app.sidebar.open_1" context={{ 'webview.focused': true }}>
          <Surface name="child" command="app.sidebar.open_1" context={{ 'webview.focused': false }} />
        </Surface>
      </Providers>
    )

    expect(pressShortcut(screen.getByRole('button', { name: 'Focus parent' }), '1', 'Digit1')).toBe(false)
    expect(pressShortcut(screen.getByRole('button', { name: 'Focus child' }), '1', 'Digit1')).toBe(true)
    expect(screen.getByLabelText('parent actions')).toHaveTextContent('0')
    expect(screen.getByLabelText('child actions')).toHaveTextContent('1')
  })

  it('does not fall back to an ancestor or sibling when the focused command is disabled', () => {
    render(
      <Providers>
        <CommandCounter name="root" />
        <Surface name="parent">
          <Surface name="disabled" enabled={false} />
        </Surface>
        <Surface name="sibling" />
      </Providers>
    )

    expect(pressShortcut(screen.getByRole('button', { name: 'Focus disabled' }))).toBe(false)
    for (const name of ['root', 'parent', 'disabled', 'sibling']) {
      expect(screen.getByLabelText(`${name} actions`)).toHaveTextContent('0')
    }
  })

  it('refuses an inactive retained scope and resumes only after reactivation', () => {
    const tree = (active: boolean) => (
      <Providers>
        <CommandCounter name="root" />
        <Surface name="retained" active={active} />
      </Providers>
    )
    const { rerender } = render(tree(true))
    expect(pressShortcut(screen.getByRole('button', { name: 'Focus retained' }))).toBe(true)

    rerender(tree(false))
    expect(pressShortcut(screen.getByRole('button', { name: 'Focus retained' }))).toBe(false)
    expect(screen.getByLabelText('retained actions')).toHaveTextContent('1')
    expect(screen.getByLabelText('root actions')).toHaveTextContent('0')

    rerender(tree(true))
    expect(pressShortcut(screen.getByRole('button', { name: 'Focus retained' }))).toBe(true)
    expect(screen.getByLabelText('retained actions')).toHaveTextContent('2')
  })

  it('does not keep a removed focused scope as the owner of subsequent keyboard input', () => {
    const tree = (showFirst: boolean) => (
      <Providers>
        {showFirst && <Surface name="first" />}
        <Surface name="remaining" />
      </Providers>
    )
    const { rerender } = render(tree(true))
    expect(pressShortcut(screen.getByRole('button', { name: 'Focus first' }))).toBe(true)
    rerender(tree(false))

    expect(pressShortcut(screen.getByRole('button', { name: 'Focus remaining' }))).toBe(true)
    expect(screen.queryByLabelText('first actions')).toBeNull()
    expect(screen.getByLabelText('remaining actions')).toHaveTextContent('1')
  })

  it('publishes local context changes to descendants and restores inherited values without leaking to siblings', () => {
    const tree = (registered: boolean) => (
      <Providers>
        <Surface name="parent" context={{ 'chat.active': false }}>
          {registered && <LocalContext />}
          <ContextIndicator name="parent" />
          <Surface name="child">
            <ContextIndicator name="child" />
          </Surface>
        </Surface>
        <Surface name="sibling" context={{ 'chat.active': false }}>
          <ContextIndicator name="sibling" />
        </Surface>
      </Providers>
    )
    const { rerender } = render(tree(true))
    expect(screen.getByLabelText('parent chat context')).toHaveTextContent('true')
    expect(screen.getByLabelText('child chat context')).toHaveTextContent('true')
    expect(screen.getByLabelText('sibling chat context')).toHaveTextContent('false')

    rerender(tree(false))
    expect(screen.getByLabelText('parent chat context')).toHaveTextContent('false')
    expect(screen.getByLabelText('child chat context')).toHaveTextContent('false')
    expect(screen.getByLabelText('sibling chat context')).toHaveTextContent('false')
  })

  it('removes the owning context registration when two registrations have the same value', () => {
    const tree = (firstRegistered: boolean) => (
      <Providers>
        <Surface name="list">
          {firstRegistered && <LocalContext key="first" />}
          <LocalContext key="middle" value={false} />
          <LocalContext key="last" />
          <ContextIndicator name="list" />
        </Surface>
      </Providers>
    )
    const { rerender } = render(tree(true))
    expect(screen.getByLabelText('list chat context')).toHaveTextContent('true')

    rerender(tree(false))
    expect(screen.getByLabelText('list chat context')).toHaveTextContent('true')
  })

  it('does not delete resources while editing even when the shortcut has modifiers', () => {
    render(
      <Providers>
        <Surface name="resources" command="resource.delete_permanently" context={{ 'resource.focused': true }}>
          <input aria-label="Rename input" />
          <textarea aria-label="Draft text" />
          <select aria-label="Resource category">
            <option>Default category</option>
          </select>
          <div contentEditable suppressContentEditableWarning>
            <button type="button">Editable resource descendant</button>
          </div>
        </Surface>
      </Providers>
    )

    for (const name of ['Rename input', 'Draft text', 'Resource category']) {
      expect(pressShortcut(screen.getByLabelText(name), 'Backspace', 'Backspace')).toBe(false)
    }
    expect(
      pressShortcut(screen.getByRole('button', { name: 'Editable resource descendant' }), 'Backspace', 'Backspace')
    ).toBe(false)
    expect(screen.getByLabelText('resources actions')).toHaveTextContent('0')

    expect(pressShortcut(screen.getByRole('button', { name: 'Focus resources' }), 'Backspace', 'Backspace')).toBe(true)
    expect(screen.getByLabelText('resources actions')).toHaveTextContent('1')
  })

  it('preserves unmodified editing keys in an inherited contenteditable surface', () => {
    render(
      <Providers>
        <Surface name="editor" command="app.fullscreen.exit">
          <div contentEditable suppressContentEditableWarning>
            <button type="button">Editable descendant</button>
            <div contentEditable={false}>
              <button type="button">Noneditable island</button>
            </div>
          </div>
        </Surface>
      </Providers>
    )
    const pressEscape = (name: string) => {
      const target = screen.getByRole('button', { name })
      const event = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })
      act(() => {
        target.focus()
        target.dispatchEvent(event)
      })
      return event.defaultPrevented
    }

    expect(pressEscape('Editable descendant')).toBe(false)
    expect(screen.getByLabelText('editor actions')).toHaveTextContent('0')
    expect(pressEscape('Noneditable island')).toBe(true)
    expect(screen.getByLabelText('editor actions')).toHaveTextContent('1')
  })
})
