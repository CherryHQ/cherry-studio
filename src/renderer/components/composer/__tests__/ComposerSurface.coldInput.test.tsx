import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useCallback, useRef, useState } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'

import type { QuickPanelInputAdapter } from '@renderer/components/QuickPanel'

import type ComposerSurfaceComponent from '../ComposerSurface'
import type { ComposerSurfaceActions, ComposerSurfaceProps } from '../ComposerSurface'

vi.mock('@renderer/components/QuickPanel', () => {
  const panel = {
    close: vi.fn(),
    dispatchKeyDown: () => false,
    getPanelGeneration: () => 0,
    isVisible: false,
    open: vi.fn(),
    updateList: vi.fn()
  }
  return {
    QuickPanelView: () => null,
    useQuickPanel: () => panel,
    useQuickPanelSession: () => ({ ...panel, getSnapshot: () => panel })
  }
})

vi.mock('../ComposerToolRuntime', () => ({
  ComposerToolFooterActionsSync: () => null,
  useComposerToolDispatch: () => ({ triggers: { getFooterActions: () => [] } }),
  ComposerToolMenu: () => null,
  useComposerPinnedTools: () => []
}))

const tokens: ComposerSurfaceProps['tokens'] = []
const idleDescriptor = Object.getOwnPropertyDescriptor(window, 'requestIdleCallback')
const cancelIdleDescriptor = Object.getOwnPropertyDescriptor(window, 'cancelIdleCallback')
const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
const rangeBounds = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')
let frames: Map<number, FrameRequestCallback>
let idleCallbacks: (() => void)[]
let ComposerSurface: typeof ComposerSurfaceComponent
let releaseRuntime: () => void

beforeEach(async () => {
  vi.resetModules()
  const { promise, resolve } = Promise.withResolvers<void>()
  releaseRuntime = resolve
  vi.doMock('../ComposerSurfaceRuntime', async (importOriginal) => {
    await promise
    return importOriginal()
  })
  const { MockUsePreference, MockUsePreferenceUtils } = await import('@test-mocks/renderer/usePreference')
  vi.doMock('@data/hooks/usePreference', () => MockUsePreference)
  MockUsePreferenceUtils.resetMocks()
  ComposerSurface = (await import('../ComposerSurface')).default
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

afterEach(async () => {
  cleanup()
  releaseRuntime()
  await vi.dynamicImportSettled()
  vi.doUnmock('../ComposerSurfaceRuntime')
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
  focusOnActions = false,
  editable,
  editingState,
  draftTokens,
  renderLeftControls,
  setFiles = () => undefined,
  supportedExts = [],
  voiceTarget
}: {
  initialText?: string
  markdownLivePreview?: boolean
  suggestion?: string
  onSend?: ComposerSurfaceProps['onSendDraft']
  focusOnActions?: boolean
  editable?: boolean
  editingState?: ComposerSurfaceProps['editingState']
  draftTokens?: ComposerSurfaceProps['draftTokens']
  renderLeftControls?: ComposerSurfaceProps['renderLeftControls']
  setFiles?: ComposerSurfaceProps['setFiles']
  supportedExts?: string[]
  voiceTarget?: ComposerSurfaceProps['voiceTarget']
}) {
  const [text, setText] = useState(initialText)
  const [dismissed, setDismissed] = useState(false)
  const focused = useRef(false)
  const focusOnce = useCallback((actions: ComposerSurfaceActions) => {
    if (focused.current) return
    focused.current = true
    actions.focus('end')
  }, [])
  return (
    <>
      <input aria-label="Other input" />
      <output aria-label="Stored draft">{text}</output>
      <ComposerSurface
        editable={editable}
        editingState={editingState}
        voiceTarget={voiceTarget}
        markdownLivePreview={markdownLivePreview}
        text={text}
        onTextChange={setText}
        tokens={tokens}
        draftTokens={draftTokens}
        renderLeftControls={renderLeftControls}
        managedTokenKinds={[]}
        onTokensChange={() => undefined}
        placeholder="Painting prompt"
        promptSuggestion={!text && !dismissed ? suggestion : ''}
        onDismissPromptSuggestion={() => setDismissed(true)}
        onActionsChange={focusOnActions ? focusOnce : undefined}
        sendMessageShortcut={['Enter']}
        sendDisabled={!text}
        isLoading={false}
        onSendDraft={onSend}
        onPause={() => undefined}
        supportedExts={supportedExts}
        setFiles={setFiles}
        filesCount={0}
        isExpanded={false}
        onExpandedChange={() => undefined}
        quickPanelEnabled={false}
        enableDragDrop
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

it('offers only Tab to accept the suggestion and leaves global controls in settings', async () => {
  const { MockUsePreferenceUtils } = await import('@test-mocks/renderer/usePreference')
  MockUsePreferenceUtils.setPreferenceValue('agent.input.suggestions.enabled', true)
  render(<Harness suggestion="Run the tests." />)
  expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { pressed: true })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { pressed: false })).not.toBeInTheDocument()
})

it('fills the cold draft when clicking Tab', async () => {
  render(<Harness suggestion="Run the tests." />)
  await userEvent.setup().click(screen.getByRole('button', { name: 'Tab' }))
  expect(screen.getByLabelText('Stored draft')).toHaveTextContent('Run the tests.')
  fireEvent.change(screen.getByRole('textbox', { name: 'Painting prompt' }), { target: { value: '' } })
  expect(screen.getByRole('button', { name: 'Tab' })).toBeVisible()
})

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
  fireEvent.change(fallback, { target: { value: '' } })
  expect(screen.getByRole('button', { name: 'Tab' })).toBeVisible()
})

it('focuses the real editor before the next frame and retains its first typed character', async () => {
  const user = userEvent.setup()
  const { container } = render(<Harness />)
  const fallback = screen.getByRole('textbox', { name: 'Painting prompt' })
  await user.click(fallback)
  expect(fallback).toHaveFocus()

  releaseRuntime()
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

it('retains the same first typed character in an already focused real editor', async () => {
  const user = userEvent.setup()
  const { container } = render(<Harness />)
  const fallback = screen.getByRole('textbox', { name: 'Painting prompt' })
  await user.click(fallback)
  releaseRuntime()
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

it('lets a one-shot consumer focus a warm editor and keep the first keystroke', async () => {
  const user = userEvent.setup()
  const warm = render(<Harness initialText="Warm the editor" />)
  releaseRuntime()
  await act(() => vi.dynamicImportSettled())
  await screen.findByText('Warm the editor', { selector: '.composer-tiptap p' })
  warm.unmount()

  const { container } = render(<Harness focusOnActions />)
  await flushFrame()
  const editor = container.querySelector('[data-ui~="part:composer-input"] [contenteditable="true"]')
  expect(editor).toHaveFocus()
  await user.keyboard('K')
  expect(screen.getByLabelText('Stored draft')).toHaveTextContent('K')
})

it('preserves another input focus when an untouched fallback loads the real editor while idle', async () => {
  const user = userEvent.setup()
  const { container } = render(<Harness />)
  const fallback = screen.getByRole('textbox', { name: 'Painting prompt' })
  const otherInput = screen.getByRole('textbox', { name: 'Other input' })
  await user.click(otherInput)
  await act(async () => {
    idleCallbacks.forEach((callback) => callback())
    releaseRuntime()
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
  releaseRuntime()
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

it.each(['keyboard', 'click'])('accepts a rich-editor suggestion literally by %s without sending', async (method) => {
  const user = userEvent.setup()
  const send = vi.fn()
  const suggestion = 'Explain <button> and **bold**.'
  const view = render(<Harness suggestion={suggestion} onSend={send} />)
  await user.click(screen.getByRole('textbox', { name: 'Painting prompt' }))
  releaseRuntime()
  await act(() => vi.dynamicImportSettled())
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Painting prompt' })).not.toBeInTheDocument())
  const editor = view.container.querySelector<HTMLElement>('[data-ui~="part:composer-input"] [contenteditable="true"]')!
  expect(editor).toHaveFocus()
  if (method === 'click') await user.click(screen.getByRole('button', { name: 'Tab' }))
  else await user.keyboard('{Tab}')
  await flushFrame()
  expect(screen.getByLabelText('Stored draft').textContent).toBe(suggestion)
  expect(editor.textContent).toBe(suggestion)
  expect(send).not.toHaveBeenCalled()
  await user.keyboard('K')
  await flushFrame()
  expect(screen.getByLabelText('Stored draft').textContent).toBe(`${suggestion}K`)
  await user.keyboard('{Control>}a{/Control}{Backspace}')
  await flushFrame()
  expect(screen.getByLabelText('Stored draft')).toBeEmptyDOMElement()
  expect(screen.getByRole('button', { name: 'Tab' })).toBeVisible()
})

it('dismisses on Escape and does not accept while an IME is composing', async () => {
  const user = userEvent.setup()
  const view = render(<Harness suggestion="Run the tests." />)
  await user.click(screen.getByRole('textbox', { name: 'Painting prompt' }))
  releaseRuntime()
  await act(() => vi.dynamicImportSettled())
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Painting prompt' })).not.toBeInTheDocument())
  const editor = view.container.querySelector<HTMLElement>('[data-ui~="part:composer-input"] [contenteditable="true"]')!
  expect(editor).toHaveFocus()
  fireEvent.keyDown(editor, { key: 'Tab', isComposing: true })
  expect(screen.getByLabelText('Stored draft')).toBeEmptyDOMElement()
  expect(screen.getByText('Run the tests.')).toBeInTheDocument()
  await user.keyboard('{Escape}')
  expect(screen.queryByText('Run the tests.')).not.toBeInTheDocument()
  await user.keyboard('{Tab}')
  expect(screen.getByLabelText('Stored draft')).toBeEmptyDOMElement()
})

it('removes a revoked dictation word while the composer is read-only', async () => {
  const { voiceTargetManager } = await import('@renderer/services/voice')
  const voiceTarget = { targetId: 'composer', sourceEntityId: 'topic' }
  const { container, rerender } = render(<Harness initialText="draft" voiceTarget={voiceTarget} />)
  releaseRuntime()
  await act(() => vi.dynamicImportSettled())
  const editor = await waitFor(() => {
    const element = container.querySelector('[data-ui~="part:composer-input"] [contenteditable="true"]')
    expect(element).toBeInTheDocument()
    return element
  })
  act(() => void voiceTargetManager.markCurrent('composer'))
  const binding = voiceTargetManager.captureCurrent()!
  act(() => void voiceTargetManager.preview(binding, { text: 'um', provisionalStart: 0 }))
  expect(editor).toHaveTextContent('um')

  rerender(<Harness initialText="draft" voiceTarget={voiceTarget} editable={false} />)
  await waitFor(() => expect(editor).toHaveAttribute('contenteditable', 'false'))
  act(() => void voiceTargetManager.preview(binding, { text: '', provisionalStart: 0 }))
  rerender(<Harness initialText="draft" voiceTarget={voiceTarget} />)
  await waitFor(() => expect(editor).toHaveAttribute('contenteditable', 'true'))

  expect(editor?.textContent).toBe('draft')
  expect(screen.getByLabelText('Stored draft').textContent).toBe('draft')
})

async function mountRichEditor(container: HTMLElement) {
  releaseRuntime()
  await act(() => vi.dynamicImportSettled())
  await waitFor(() =>
    expect(container.querySelector('[data-ui~="part:composer-input"] [contenteditable="true"]')).toBeInTheDocument()
  )
}

it.each(['fallback', 'rich editor'])('sends the text a dictation has just put into the %s', async (input) => {
  const { voiceTargetManager } = await import('@renderer/services/voice')
  const onSend = vi.fn()
  const voiceTarget = { targetId: 'composer', sourceEntityId: 'topic', autoSend: true }
  const { container } = render(<Harness onSend={onSend} voiceTarget={voiceTarget} />)
  if (input === 'rich editor') {
    screen.getByRole('textbox', { name: 'Painting prompt' }).focus()
    await mountRichEditor(container)
  }
  act(() => void voiceTargetManager.markCurrent('composer'))
  const binding = voiceTargetManager.captureCurrent()!
  const empty = voiceTargetManager.captureDraft(binding)
  expect(empty).not.toBeNull()

  // Sending is disabled while the draft is empty, so the composer has to take in the text first.
  act(() => {
    expect(voiceTargetManager.insert(binding, 'buy milk')).toBe('inserted')
    voiceTargetManager.submit(binding)
  })

  await waitFor(() => expect(onSend).toHaveBeenCalledOnce())
  expect(onSend.mock.calls[0][0]).toMatchObject({ text: 'buy milk', tokens: [] })
  expect(voiceTargetManager.captureDraft(binding)).not.toBe(empty)
})

it.each(['fallback', 'rich editor'])('sends once from the %s, not again when its tab comes back', async (input) => {
  const user = userEvent.setup()
  const { voiceTargetManager } = await import('@renderer/services/voice')
  const { KeepAliveActivity } = await import('@renderer/components/layout/KeepAliveActivity')
  const onSend = vi.fn()
  const voiceTarget = { targetId: 'composer', sourceEntityId: 'topic', autoSend: true }
  const tab = (mode: 'visible' | 'hidden') => (
    <KeepAliveActivity mode={mode}>
      <Harness onSend={onSend} voiceTarget={voiceTarget} />
    </KeepAliveActivity>
  )
  const { container, rerender } = render(tab('visible'))
  await user.click(screen.getByRole('textbox', { name: 'Painting prompt' }))
  if (input === 'rich editor') await mountRichEditor(container)
  act(() => void voiceTargetManager.markCurrent('composer'))
  const binding = voiceTargetManager.captureCurrent()!
  act(() => {
    voiceTargetManager.insert(binding, 'spoken')
    voiceTargetManager.submit(binding)
  })
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce())

  await flushFrame()
  await user.keyboard('K')
  await flushFrame()
  await waitFor(() => expect(screen.getByLabelText('Stored draft').textContent).toMatch(/^(spokenK|Kspoken)$/))
  rerender(tab('hidden'))
  await flushFrame()
  rerender(tab('visible'))
  await flushFrame()
  expect(onSend).toHaveBeenCalledOnce()
})

it('does not send the draft of the conversation opened in the same moment', async () => {
  const { voiceTargetManager } = await import('@renderer/services/voice')
  const onSend = vi.fn()
  const composer = (topic: string) => (
    <Harness onSend={onSend} voiceTarget={{ targetId: `composer:${topic}`, sourceEntityId: topic, autoSend: true }} />
  )
  const { rerender } = render(composer('first'))
  act(() => void voiceTargetManager.markCurrent('composer:first'))
  const binding = voiceTargetManager.captureCurrent()!
  act(() => {
    voiceTargetManager.insert(binding, 'spoken')
    voiceTargetManager.submit(binding)
    rerender(composer('second'))
  })
  await flushFrame()
  expect(screen.getByLabelText('Stored draft')).toHaveTextContent('spoken')
  expect(onSend).not.toHaveBeenCalled()
})

it.each(['fallback', 'rich editor'])('remembers an edit in the %s that was undone', async (input) => {
  const user = userEvent.setup()
  const { voiceTargetManager } = await import('@renderer/services/voice')
  const voiceTarget = { targetId: 'composer', sourceEntityId: 'topic', autoSend: true }
  const { container } = render(<Harness voiceTarget={voiceTarget} />)
  await user.click(screen.getByRole('textbox', { name: 'Painting prompt' }))
  if (input === 'rich editor') await mountRichEditor(container)
  act(() => void voiceTargetManager.markCurrent('composer'))
  const binding = voiceTargetManager.captureCurrent()!
  const untouched = voiceTargetManager.captureDraft(binding)

  await user.keyboard('K')
  await flushFrame()
  await waitFor(() => expect(screen.getByLabelText('Stored draft').textContent).toBe('K'))
  await user.keyboard('{Control>}a{/Control}{Backspace}')
  await flushFrame()
  await waitFor(() => expect(screen.getByLabelText('Stored draft').textContent).toBe(''))
  expect(voiceTargetManager.captureDraft(binding)).not.toBeNull()
  expect(voiceTargetManager.captureDraft(binding)).not.toBe(untouched)
})

it('does not take a new render, the loading editor or a transcript preview for an edit', async () => {
  const { voiceTargetManager } = await import('@renderer/services/voice')
  const voiceTarget = { targetId: 'composer', sourceEntityId: 'topic', autoSend: true }
  const { container, rerender } = render(<Harness initialText={'draft\nin two lines'} voiceTarget={voiceTarget} />)
  act(() => void voiceTargetManager.markCurrent('composer'))
  const binding = voiceTargetManager.captureCurrent()!
  const untouched = voiceTargetManager.captureDraft(binding)
  expect(untouched).not.toBeNull()

  rerender(<Harness initialText={'draft\nin two lines'} voiceTarget={voiceTarget} />)
  await mountRichEditor(container)
  act(() => expect(voiceTargetManager.preview(binding, { text: 'spoken', provisionalStart: 0 })).toBe('shown'))
  act(() => void voiceTargetManager.preview(binding, null))
  await flushFrame()
  expect(voiceTargetManager.captureDraft(binding)).toBe(untouched)
})

it.each([
  ['the composer does not offer it', { voiceTarget: { targetId: 'composer', sourceEntityId: 'topic' } }],
  ['the composer is read-only', { editable: false }],
  ['an earlier message is being edited', { editingState: { messageId: 'message', onCancel: () => undefined } }]
])('offers no draft to send by itself when %s', async (_reason, props) => {
  const { voiceTargetManager } = await import('@renderer/services/voice')
  const voiceTarget = { targetId: 'composer', sourceEntityId: 'topic', autoSend: true }
  render(<Harness initialText="draft" voiceTarget={voiceTarget} {...props} />)
  act(() => void voiceTargetManager.markCurrent('composer'))
  expect(voiceTargetManager.captureDraft(voiceTargetManager.captureCurrent()!)).toBeNull()
})

it('offers no draft to send by itself while an IME is composing', async () => {
  const { voiceTargetManager } = await import('@renderer/services/voice')
  render(<Harness voiceTarget={{ targetId: 'composer', sourceEntityId: 'topic', autoSend: true }} />)
  act(() => void voiceTargetManager.markCurrent('composer'))
  const binding = voiceTargetManager.captureCurrent()!
  const untouched = voiceTargetManager.captureDraft(binding)
  const input = screen.getByRole('textbox', { name: 'Painting prompt' })
  fireEvent.compositionStart(input)
  expect(voiceTargetManager.captureDraft(binding)).toBeNull()
  fireEvent.compositionEnd(input)
  expect(voiceTargetManager.captureDraft(binding)).not.toBeNull()
  // A composition the user gave up is still an edit.
  expect(voiceTargetManager.captureDraft(binding)).not.toBe(untouched)
})

async function mountWithVoiceTarget(props: Partial<Parameters<typeof Harness>[0]>) {
  const { voiceTargetManager } = await import('@renderer/services/voice')
  const voiceTarget = { targetId: 'composer', sourceEntityId: 'topic', autoSend: true }
  const { container } = render(<Harness voiceTarget={voiceTarget} {...props} />)
  await mountRichEditor(container)
  act(() => void voiceTargetManager.markCurrent('composer'))
  const binding = voiceTargetManager.captureCurrent()!
  return { container, captureDraft: () => voiceTargetManager.captureDraft(binding) }
}

it.each([
  ['a prompt variable', 'promptVariable', '${city}'],
  ['a reply', 'reply', '> quoted\n\nanswer']
] as const)('offers no draft to send by itself while %s is being edited in place', async (_name, kind, promptText) => {
  const user = userEvent.setup()
  const text = `Visit ${promptText}`
  const { container, captureDraft } = await mountWithVoiceTarget({
    initialText: text,
    draftTokens: [{ id: 'token', kind, label: 'chip', promptText, index: 0, textOffset: 6 }]
  })
  const untouched = captureDraft()
  expect(untouched).not.toBeNull()

  act(() => container.querySelector<HTMLElement>('[contenteditable="true"]')!.focus())
  await flushFrame()
  const chip = container.querySelector(`[data-composer-token-kind="${kind}"]`)!
  if (kind === 'reply') fireEvent.keyDown(chip, { key: 'Enter' })
  else fireEvent.mouseDown(chip)
  await flushFrame()
  const input = container.querySelector<HTMLTextAreaElement>('[data-composer-token-node] textarea')!
  await user.type(input, 'Paris')
  // The chip keeps what is typed to itself until the edit is finished.
  expect(input.value).toContain('Paris')
  expect(screen.getByLabelText('Stored draft').textContent).toBe(text)
  expect(captureDraft()).toBeNull()

  if (kind === 'reply') fireEvent.click(container.querySelector('[data-composer-token-node] form button')!)
  else await user.keyboard('{Enter}')
  await flushFrame()
  expect(captureDraft()).not.toBeNull()
  // An edit the user gave up is still an edit.
  expect(captureDraft()).not.toBe(untouched)
})

it.each(['paste', 'drop'])('offers no draft to send by itself while files from a %s are being read', async (kind) => {
  const metadata = Promise.withResolvers<null>()
  const { ipcApi } = await import('@renderer/ipc')
  vi.spyOn(ipcApi, 'request').mockImplementation((async (route: string) =>
    route === 'file.get_metadata' ? metadata.promise : undefined) as never)
  const { api } = window
  window.api = { ...api, file: { ...api.file, getPathForFile: () => '/tmp/notes.txt' } }
  onTestFinished(() => void (window.api = api))
  const { container, captureDraft } = await mountWithVoiceTarget({ initialText: 'draft', supportedExts: ['.txt'] })
  const untouched = captureDraft()
  expect(untouched).not.toBeNull()

  const files = [new File(['notes'], 'notes.txt', { type: 'text/plain' })]
  const transfer = { files, types: ['Files'], items: [], getData: () => '' }
  const editor = container.querySelector('[contenteditable="true"]')!
  if (kind === 'paste') fireEvent.paste(editor, { clipboardData: transfer })
  else fireEvent.drop(editor.closest('.inputbar')!, { dataTransfer: transfer })
  await flushFrame()
  expect(captureDraft()).toBeNull()

  metadata.resolve(null)
  await waitFor(() => expect(captureDraft()).not.toBeNull())
  expect(captureDraft()).not.toBe(untouched)
})

it('offers no draft to send by itself while a tool is still adding to it', async () => {
  let inputAdapter: QuickPanelInputAdapter | undefined
  const { captureDraft } = await mountWithVoiceTarget({
    initialText: 'draft',
    renderLeftControls: (adapter) => {
      inputAdapter = adapter
      return null
    }
  })
  const untouched = captureDraft()
  const endFirst = inputAdapter!.beginPendingEdit!()
  const endSecond = inputAdapter!.beginPendingEdit!()
  endFirst()
  expect(captureDraft()).toBeNull()
  endSecond()
  expect(captureDraft()).not.toBeNull()
  expect(captureDraft()).not.toBe(untouched)
})
