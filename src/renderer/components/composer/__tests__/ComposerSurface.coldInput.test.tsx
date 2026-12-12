import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { CommandContextKeyProvider } from '@renderer/components/command/CommandContextKeyProvider'
import { CommandProvider } from '@renderer/components/command/CommandProvider'
import { useCommandHandler } from '@renderer/hooks/command'
import enUS from '@renderer/i18n/locales/en-us.json'
import zhCN from '@renderer/i18n/locales/zh-cn.json'
import { toast } from '@renderer/services/toast'
import type * as Platform from '@renderer/utils/platform'

import ComposerSurface, { type ComposerSurfaceProps } from '../ComposerSurface'

const runtime = vi.hoisted(() => {
  let resolve!: () => void
  const ready = new Promise<void>((done) => {
    resolve = done
  })
  return { ready, resolve }
})

const quickPanel = vi.hoisted(() => ({ isVisible: false }))

vi.mock('@renderer/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof Platform>()),
  platform: 'darwin',
  isMac: true,
  isWin: false,
  isLinux: false
}))

vi.mock('../ComposerSurfaceRuntime', async (importOriginal) => {
  await runtime.ready
  return importOriginal()
})

vi.mock('@renderer/components/QuickPanel', () => {
  const panel = {
    close: vi.fn(),
    dispatchKeyDown: () => false,
    getPanelGeneration: () => 0,
    get isVisible() {
      return quickPanel.isVisible
    },
    open: vi.fn(),
    updateList: vi.fn()
  }
  return { QuickPanelView: () => null, useQuickPanel: () => panel }
})

vi.mock('../ComposerToolRuntime', () => ({
  ComposerToolFooterActionsSync: () => null,
  ComposerToolMenu: () => null,
  useComposerPinnedTools: () => []
}))

const tokens: ComposerSurfaceProps['tokens'] = []
const literalSuggestion = 'Explain <button> and **bold**.'
const commandReturn = { key: 'Enter', code: 'Enter', metaKey: true }
const idleDescriptor = Object.getOwnPropertyDescriptor(window, 'requestIdleCallback')
const cancelIdleDescriptor = Object.getOwnPropertyDescriptor(window, 'cancelIdleCallback')
const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
const rangeBounds = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')
let frames: Map<number, FrameRequestCallback>
let idleCallbacks: (() => void)[]

beforeEach(() => {
  MockUsePreferenceUtils.resetMocks()
  quickPanel.isVisible = false
  frames = new Map()
  idleCallbacks = []
  let frameId = 0
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++frameId, callback)
    return frameId
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    frames.delete(id)
  })
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  Object.defineProperties(window, {
    requestIdleCallback: { configurable: true, value: (callback: () => void) => idleCallbacks.push(callback) },
    cancelIdleCallback: { configurable: true, value: () => undefined }
  })
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() }
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  for (const [target, key, descriptor] of [
    [window, 'requestIdleCallback', idleDescriptor],
    [window, 'cancelIdleCallback', cancelIdleDescriptor],
    [Range.prototype, 'getClientRects', rangeRects],
    [Range.prototype, 'getBoundingClientRect', rangeBounds]
  ] as const) {
    if (descriptor) Object.defineProperty(target, key, descriptor)
    else Reflect.deleteProperty(target, key)
  }
})

function Harness({
  initialText = '',
  markdownLivePreview,
  suggestion = '',
  onSend = () => undefined,
  editable,
  sendBlockedReason,
  steerShortcut
}: {
  initialText?: string
  markdownLivePreview?: boolean
  suggestion?: string
  onSend?: ComposerSurfaceProps['onSendDraft']
} & Pick<ComposerSurfaceProps, 'editable' | 'sendBlockedReason' | 'steerShortcut'>) {
  const [text, setText] = useState(initialText)
  const [dismissed, setDismissed] = useState(false)
  return (
    <>
      <input aria-label="Other input" />
      <output aria-label="Stored draft">{text}</output>
      <ComposerSurface
        markdownLivePreview={markdownLivePreview}
        text={text}
        onTextChange={setText}
        tokens={tokens}
        managedTokenKinds={[]}
        onTokensChange={() => undefined}
        placeholder="Painting prompt"
        promptSuggestion={!text && !dismissed ? suggestion : ''}
        onDismissPromptSuggestion={() => setDismissed(true)}
        editable={editable}
        steerShortcut={steerShortcut}
        sendBlockedReason={sendBlockedReason}
        sendDisabled={!text || !!sendBlockedReason}
        isLoading={false}
        onSendDraft={onSend}
        onPause={() => undefined}
        supportedExts={[]}
        setFiles={() => undefined}
        filesCount={0}
        isExpanded={false}
        onExpandedChange={() => undefined}
        quickPanelEnabled={false}
        enableDragDrop={false}
        enableSpellCheck={false}
        fontSize={14}
        narrowMode
      />
    </>
  )
}

async function flushFrame() {
  await act(async () => {
    const pending = [...frames.values()]
    frames.clear()
    pending.forEach((callback) => callback(performance.now()))
  })
}

it.each([
  ['Tab', 'ltr'],
  ['ArrowRight', 'ltr'],
  ['ArrowLeft', 'rtl']
])('accepts a cold suggestion with %s in %s without sending it', async (key, direction) => {
  const user = userEvent.setup()
  const send = vi.fn()
  render(<Harness suggestion="Run the tests." onSend={send} />)
  const fallback = screen.getByRole('textbox', { name: 'Painting prompt' })
  fallback.style.direction = direction
  expect(screen.getByLabelText('Stored draft')).toBeEmptyDOMElement()
  await user.click(fallback)
  await user.keyboard(`{${key}}`)
  expect(screen.getByLabelText('Stored draft')).toHaveTextContent('Run the tests.')
  expect(send).not.toHaveBeenCalled()
})

it('sends the literal suggestion only once with Cmd+Return from the cold textarea', async () => {
  const user = userEvent.setup()
  const send = vi.fn()
  render(<Harness suggestion={literalSuggestion} onSend={send} />)
  const fallback = screen.getByRole('textbox', { name: 'Painting prompt' })
  await user.click(fallback)
  for (const key of [
    { key: 'Enter' },
    { key: 'Enter', ctrlKey: true },
    { ...commandReturn, shiftKey: true },
    { ...commandReturn, isComposing: true },
    { ...commandReturn, repeat: true }
  ]) {
    fireEvent.keyDown(fallback, key)
  }
  expect(send).not.toHaveBeenCalled()
  expect(screen.getByText(literalSuggestion)).toBeInTheDocument()
  fireEvent.keyDown(fallback, commandReturn)
  fireEvent.keyDown(fallback, { ...commandReturn, repeat: true })
  expect(send).toHaveBeenCalledExactlyOnceWith({ text: literalSuggestion, tokens: [] })
  expect(screen.queryByText(literalSuggestion)).not.toBeInTheDocument()
  expect(fallback).toHaveValue('')
  await user.keyboard('New draft')
  expect(fallback).toHaveValue('New draft')
  await user.keyboard('{Enter}')
  expect(send).toHaveBeenLastCalledWith({ text: 'New draft', tokens: [] })
  expect(send).toHaveBeenCalledTimes(2)
})

it('shows the ordinary blocked-send feedback and keeps the suggestion available for Tab', () => {
  const send = vi.fn()
  render(<Harness suggestion={literalSuggestion} onSend={send} sendBlockedReason="Still loading" />)
  const fallback = screen.getByRole('textbox', { name: 'Painting prompt' })
  fireEvent.keyDown(fallback, commandReturn)
  expect(toast.error).toHaveBeenCalledExactlyOnceWith('Still loading')
  expect(send).not.toHaveBeenCalled()
  expect(screen.getByText(literalSuggestion)).toBeInTheDocument()
  fireEvent.keyDown(fallback, { key: 'Tab' })
  expect(fallback).toHaveValue(literalSuggestion)
  expect(send).not.toHaveBeenCalled()
})

it('leaves Cmd+Return to the configured send shortcut for empty and non-empty drafts', async () => {
  MockUsePreferenceUtils.setPreferenceValue('chat.input.send_message_shortcut', ['CommandOrControl', 'Enter'])
  const user = userEvent.setup()
  const send = vi.fn()
  render(<Harness suggestion={literalSuggestion} onSend={send} />)
  const fallback = screen.getByRole('textbox', { name: 'Painting prompt' })
  fireEvent.keyDown(fallback, commandReturn)
  expect(send).not.toHaveBeenCalled()
  expect(screen.getByText(literalSuggestion)).toBeInTheDocument()
  await user.type(fallback, 'My draft')
  fireEvent.keyDown(fallback, commandReturn)
  expect(send).toHaveBeenCalledExactlyOnceWith({ text: 'My draft', tokens: [] })
})

it.each([
  ['en-US', enUS, 'Press Tab to accept'],
  ['zh-CN', zhCN, '按 Tab 采纳']
] as const)('renders a non-interactive, localized Tab instruction in %s', async (language, catalog, instruction) => {
  const i18n = createInstance()
  await i18n.init({ lng: language, resources: { [language]: { translation: catalog } }, keySeparator: false })
  const user = userEvent.setup()
  const send = vi.fn()
  render(
    <I18nextProvider i18n={i18n}>
      <Harness suggestion={literalSuggestion} onSend={send} />
    </I18nextProvider>
  )
  expect(catalog['agent.input.suggestions.accept']).toBe(instruction)
  const hint = screen.getByText(instruction)
  expect(hint.parentElement?.querySelector('kbd, button, [tabindex], [role="button"]')).toBeNull()
  expect(hint.closest('[aria-hidden="true"]')).toBeNull()
  fireEvent.click(hint)
  expect(screen.getByLabelText('Stored draft')).toBeEmptyDOMElement()
  expect(send).not.toHaveBeenCalled()
  await user.tab()
  expect(screen.getByRole('textbox', { name: 'Other input' })).toHaveFocus()
  await user.tab()
  expect(screen.getByRole('textbox', { name: 'Painting prompt' })).toHaveFocus()
})

async function expectRendererCommandPrecedence(surface: 'cold textarea' | 'mounted Tiptap') {
  const onNewConversation = vi.fn()
  const send = vi.fn()
  MockUsePreferenceUtils.setPreferenceValue('shortcut.topic.create', {
    binding: ['CommandOrControl', 'Enter'],
    enabled: true
  })

  function RegisteredCommand({ enabled }: { enabled: boolean }) {
    useCommandHandler('topic.create', onNewConversation, { enabled })
    return null
  }

  const tree = (enabled: boolean) => (
    <CommandContextKeyProvider>
      <CommandProvider>
        <RegisteredCommand enabled={enabled} />
        <Harness suggestion={literalSuggestion} onSend={send} />
      </CommandProvider>
    </CommandContextKeyProvider>
  )
  const { container, rerender } = render(tree(true))
  const fallback = screen.getByRole('textbox', { name: 'Painting prompt' })
  await userEvent.setup().click(fallback)
  let input = fallback
  if (surface === 'mounted Tiptap') {
    runtime.resolve()
    await act(() => vi.dynamicImportSettled())
    await waitFor(() => expect(fallback).not.toBeInTheDocument())
    input = container.querySelector<HTMLElement>('[data-ui~="part:composer-input"] [contenteditable="true"]')!
  }
  expect(input).toHaveFocus()
  const pressShortcut = () => fireEvent.keyDown(input, { ...commandReturn, bubbles: true, cancelable: true })
  pressShortcut()
  expect(send).not.toHaveBeenCalled()
  expect(onNewConversation).toHaveBeenCalledOnce()
  expect(screen.getByLabelText('Stored draft')).toBeEmptyDOMElement()
  expect(screen.getByText(literalSuggestion)).toBeVisible()

  rerender(tree(false))
  pressShortcut()
  expect(onNewConversation).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledExactlyOnceWith({ text: literalSuggestion, tokens: [] })
}

it('gives a bound renderer command precedence over accept-and-send in the cold textarea', () =>
  expectRendererCommandPrecedence('cold textarea'))

it('focuses the real editor before the next frame and retains its first typed character', async () => {
  const user = userEvent.setup()
  const { container } = render(<Harness />)
  const fallback = screen.getByRole('textbox', { name: 'Painting prompt' })
  await user.click(fallback)
  expect(fallback).toHaveFocus()

  runtime.resolve()
  await act(() => vi.dynamicImportSettled())
  await waitFor(() => expect(fallback).not.toBeInTheDocument())
  const editor = container.querySelector('[data-ui~="part:composer-input"] [contenteditable="true"]')
  expect(editor).toHaveFocus()

  await user.keyboard('K')
  await flushFrame()

  await waitFor(() => {
    expect(editor?.textContent).toBe('K')
    expect(screen.getByLabelText('Stored draft').textContent).toBe('K')
  })
})

it('gives a bound renderer command precedence over accept-and-send in the mounted Tiptap editor', () =>
  expectRendererCommandPrecedence('mounted Tiptap'))

it('retains the same first typed character in an already focused real editor', async () => {
  const user = userEvent.setup()
  const { container } = render(<Harness />)
  const fallback = screen.getByRole('textbox', { name: 'Painting prompt' })
  await user.click(fallback)
  runtime.resolve()
  await act(() => vi.dynamicImportSettled())
  await waitFor(() => expect(fallback).not.toBeInTheDocument())
  await flushFrame()
  const editor = container.querySelector('[data-ui~="part:composer-input"] [contenteditable="true"]')
  expect(editor).toHaveFocus()

  await user.keyboard('K')
  await flushFrame()

  await waitFor(() => {
    expect(editor?.textContent).toBe('K')
    expect(screen.getByLabelText('Stored draft').textContent).toBe('K')
  })
})

it('preserves another input focus when an untouched fallback loads the real editor while idle', async () => {
  const user = userEvent.setup()
  const { container } = render(<Harness />)
  const fallback = screen.getByRole('textbox', { name: 'Painting prompt' })
  const otherInput = screen.getByRole('textbox', { name: 'Other input' })
  await user.click(otherInput)
  await act(async () => {
    idleCallbacks.forEach((callback) => callback())
    runtime.resolve()
    await vi.dynamicImportSettled()
  })
  await waitFor(() => expect(fallback).not.toBeInTheDocument())
  await flushFrame()
  expect(otherInput).toHaveFocus()
  await user.keyboard('Other draft')
  expect(otherInput).toHaveValue('Other draft')
  expect(container.querySelector('[data-ui~="part:composer-input"] [contenteditable="true"]')?.textContent).toBe('')
  expect(screen.getByLabelText('Stored draft')).toBeEmptyDOMElement()
})

it('applies a Markdown preview toggle to an editor that is already mounted', async () => {
  const view = render(<Harness initialText="**bold**" />)
  runtime.resolve()
  await act(() => vi.dynamicImportSettled())
  const editor = () => view.container.querySelector('[data-ui~="part:composer-input"] [contenteditable="true"]')
  await waitFor(() => expect(editor()?.textContent).toBe('**bold**'))
  expect(editor()?.querySelector('.composer-md-strong')).toBeNull()

  view.rerender(<Harness initialText="**bold**" markdownLivePreview />)
  await waitFor(() => expect(editor()?.querySelector('.composer-md-strong')).not.toBeNull())

  view.rerender(<Harness initialText="**bold**" markdownLivePreview={false} />)
  await waitFor(() => expect(editor()?.querySelector('.composer-md-strong')).toBeNull())
  expect(editor()?.textContent).toBe('**bold**')
  expect(screen.getByLabelText('Stored draft').textContent).toBe('**bold**')
})

it('accepts a rich-editor suggestion literally and leaves it editable without sending', async () => {
  const user = userEvent.setup()
  const send = vi.fn()
  const suggestion = 'Explain <button> and **bold**.'
  const view = render(<Harness suggestion={suggestion} onSend={send} />)
  await user.click(screen.getByRole('textbox', { name: 'Painting prompt' }))
  runtime.resolve()
  await act(() => vi.dynamicImportSettled())
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Painting prompt' })).not.toBeInTheDocument())
  const editor = view.container.querySelector<HTMLElement>('[data-ui~="part:composer-input"] [contenteditable="true"]')!
  expect(editor).toHaveFocus()
  await user.keyboard('{Tab}')
  await flushFrame()
  expect(screen.getByLabelText('Stored draft').textContent).toBe(suggestion)
  expect(editor.textContent).toBe(suggestion)
  expect(send).not.toHaveBeenCalled()
  await user.keyboard('K')
  await flushFrame()
  expect(screen.getByLabelText('Stored draft').textContent).toBe(`${suggestion}K`)
})

it('sends the literal suggestion with keypad Cmd+Enter from the real editor and keeps the next draft', async () => {
  const user = userEvent.setup()
  const send = vi.fn()
  MockUsePreferenceUtils.setPreferenceValue('chat.input.steer_shortcut', null)
  const { container } = render(<Harness suggestion={literalSuggestion} onSend={send} />)
  await user.click(screen.getByRole('textbox', { name: 'Painting prompt' }))
  runtime.resolve()
  await act(() => vi.dynamicImportSettled())
  const editor = container.querySelector<HTMLElement>('[data-ui~="part:composer-input"] [contenteditable="true"]')!
  expect(editor).toHaveFocus()
  fireEvent.keyDown(editor, { ...commandReturn, repeat: true })
  expect(send).not.toHaveBeenCalled()
  fireEvent.keyDown(editor, { ...commandReturn, code: 'NumpadEnter' })
  expect(send).toHaveBeenCalledExactlyOnceWith({ text: literalSuggestion, tokens: [] })
  expect(screen.queryByText(literalSuggestion)).not.toBeInTheDocument()
  expect(editor.textContent).toBe('')
  await user.keyboard('K')
  await flushFrame()
  expect(editor.textContent).toBe('K')
  expect(screen.getByLabelText('Stored draft').textContent).toBe('K')
  expect(send).toHaveBeenCalledTimes(1)
})

it('inserts a line break when Cmd+Return is bound to newline in the real editor', async () => {
  MockUsePreferenceUtils.setPreferenceValue('chat.input.newline_shortcut', ['CommandOrControl', 'Enter'])
  const send = vi.fn()
  const { container } = render(<Harness suggestion={literalSuggestion} onSend={send} />)
  fireEvent.focus(screen.getByRole('textbox', { name: 'Painting prompt' }))
  runtime.resolve()
  const editor = await waitFor(() => {
    const element = container.querySelector<HTMLElement>('[data-ui~="part:composer-input"] [contenteditable="true"]')
    expect(element).toBeInTheDocument()
    return element!
  })
  fireEvent.keyDown(editor, commandReturn)
  await flushFrame()
  expect(screen.getByLabelText('Stored draft').textContent).toBe('\n')
  expect(send).not.toHaveBeenCalled()
})

it('sends a real draft with the active steer shortcut', async () => {
  const send = vi.fn()
  const { container } = render(
    <Harness initialText="Steer the turn" steerShortcut={['CommandOrControl', 'Enter']} onSend={send} />
  )
  runtime.resolve()
  const editor = await waitFor(() => {
    const element = container.querySelector<HTMLElement>('[data-ui~="part:composer-input"] [contenteditable="true"]')
    expect(element?.textContent).toBe('Steer the turn')
    return element!
  })
  fireEvent.keyDown(editor, commandReturn)
  expect(send).toHaveBeenCalledExactlyOnceWith({ text: 'Steer the turn', tokens: [] }, { steer: true })
})

it('does not send a suggestion through the real editor while the QuickPanel is open or the editor is read-only', async () => {
  const send = vi.fn()
  const { container, rerender } = render(<Harness suggestion={literalSuggestion} onSend={send} />)
  fireEvent.focus(screen.getByRole('textbox', { name: 'Painting prompt' }))
  runtime.resolve()
  const editor = await waitFor(() => {
    const element = container.querySelector<HTMLElement>('[data-ui~="part:composer-input"] [contenteditable="true"]')
    expect(element).toBeInTheDocument()
    return element!
  })
  quickPanel.isVisible = true
  fireEvent.keyDown(editor, commandReturn)
  expect(send).not.toHaveBeenCalled()
  quickPanel.isVisible = false
  expect(screen.getByText(literalSuggestion)).toBeInTheDocument()

  rerender(<Harness suggestion={literalSuggestion} onSend={send} editable={false} />)
  await waitFor(() => expect(editor).toHaveAttribute('contenteditable', 'false'))
  fireEvent.keyDown(editor, commandReturn)
  expect(send).not.toHaveBeenCalled()
})

it('dismisses on Escape and does not accept while an IME is composing', async () => {
  const user = userEvent.setup()
  const send = vi.fn()
  const view = render(<Harness suggestion="Run the tests." onSend={send} />)
  await user.click(screen.getByRole('textbox', { name: 'Painting prompt' }))
  runtime.resolve()
  await act(() => vi.dynamicImportSettled())
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Painting prompt' })).not.toBeInTheDocument())
  const editor = view.container.querySelector<HTMLElement>('[data-ui~="part:composer-input"] [contenteditable="true"]')!
  expect(editor).toHaveFocus()
  fireEvent.keyDown(editor, { key: 'Tab', isComposing: true })
  fireEvent.keyDown(editor, { ...commandReturn, isComposing: true })
  expect(send).not.toHaveBeenCalled()
  expect(screen.getByLabelText('Stored draft')).toBeEmptyDOMElement()
  expect(screen.getByText('Run the tests.')).toBeInTheDocument()
  await user.keyboard('{Escape}')
  expect(screen.queryByText('Run the tests.')).not.toBeInTheDocument()
  fireEvent.keyDown(editor, commandReturn)
  expect(send).not.toHaveBeenCalled()
  await user.keyboard('{Tab}')
  expect(screen.getByLabelText('Stored draft')).toBeEmptyDOMElement()
})
