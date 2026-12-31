import { MockCherrystudioUI } from '@test-mocks/renderer/CherrystudioUI'
import { mockPreferenceState } from '@test-mocks/renderer/PreferenceService'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TabIdContext } from '@renderer/hooks/tab'
import i18n from '@renderer/i18n/resolver'
import { dictationService, voiceService, voiceTargetManager } from '@renderer/services/voice'
import { APPLE_ASR_MODEL_ID, TranscriptionLanguageSource } from '@shared/ai/localVoice'
import type { InputFor } from '@shared/ipc/types'

import TranslateInputPane from '../TranslateInputPane'

const dragState = vi.hoisted(() => ({ isDragging: false }))
const tabs = vi.hoisted(() => ({ activeTabId: 'other-tab', tabs: [] }))

vi.mock('@renderer/hooks/tab/useTabsContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useOptionalTabsContext: () => tabs
}))

vi.mock('@renderer/hooks/useDrag', () => ({
  useDrag: (onDrop: (event: React.DragEvent<HTMLDivElement>) => void) => ({
    isDragging: dragState.isDragging,
    handleDragEnter: vi.fn(),
    handleDragLeave: vi.fn(),
    handleDragOver: vi.fn(),
    handleDrop: onDrop
  })
}))

vi.mock('@renderer/utils/style', () => ({
  cn: (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' ')
}))

vi.mock('@cherrystudio/ui', async () => ({
  VoiceInputIcon: (await import('@cherrystudio/ui/components/primitives/voice-input-icon')).VoiceInputIcon,
  Button: ({ children, ...props }: React.ComponentProps<'button'>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  ScrollArea: MockCherrystudioUI.ScrollArea,
  NormalTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>
}))

const baseProps = () => ({
  text: '',
  onTextChange: vi.fn(),
  onKeyDown: vi.fn(),
  onScroll: vi.fn(),
  onPaste: vi.fn(),
  onDrop: vi.fn(),
  onSelectFile: vi.fn(),
  copied: false,
  onCopy: vi.fn(),
  onCancelOcr: vi.fn(),
  disabled: false,
  ocrProcessing: false,
  selecting: false
})

describe('TranslateInputPane', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-US')
  })

  afterEach(async () => {
    dragState.isDragging = false
    tabs.activeTabId = 'other-tab'
    await act(async () => {
      await dictationService.teardown()
      await voiceService.teardown()
    })
    vi.restoreAllMocks()
  })

  it('hides dictation while Off and restores it on On while upload remains available', () => {
    mockPreferenceState.set('feature.voice.recognition.model_id', 'off')
    const props = baseProps()
    const view = render(<TranslateInputPane {...props} />)
    expect(screen.queryByRole('button', { name: i18n.t('chat.input.dictation.title') })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: i18n.t('translate.files.upload') }))
    expect(props.onSelectFile).toHaveBeenCalledOnce()
    mockPreferenceState.set('feature.voice.recognition.model_id', '')
    view.rerender(<TranslateInputPane {...props} />)
    expect(screen.getByRole('button', { name: i18n.t('chat.input.dictation.title') })).toBeInTheDocument()
  })

  it('focuses the source and activates its voice target when it becomes available after switching tabs', () => {
    const props = baseProps()
    const pane = (disabled: boolean) => (
      <TabIdContext value="translation">
        <TranslateInputPane {...props} disabled={disabled} />
      </TabIdContext>
    )
    const view = render(pane(true))
    const input = screen.getByRole('textbox')

    tabs.activeTabId = 'translation'
    view.rerender(pane(true))
    expect(input).not.toHaveFocus()

    view.rerender(pane(false))
    expect(input).toHaveFocus()
    expect(voiceTargetManager.captureCurrent()?.targetId).toBe('translate-page-source')
  })

  it('lets another control keep focus if it takes focus while the source is disabled', () => {
    tabs.activeTabId = 'translation'
    const props = baseProps()
    const pane = (disabled: boolean) => (
      <TabIdContext value="translation">
        <button type="button">Other control</button>
        <TranslateInputPane {...props} disabled={disabled} />
      </TabIdContext>
    )
    const view = render(pane(true))
    const otherControl = screen.getByRole('button', { name: 'Other control' })
    otherControl.focus()
    view.rerender(pane(false))
    expect(otherControl).toHaveFocus()

    tabs.activeTabId = 'other-tab'
    view.rerender(pane(true))
    view.rerender(pane(false))
    expect(otherControl).toHaveFocus()
  })

  it('disables file upload while the parent pane is disabled', () => {
    const props = baseProps()
    render(<TranslateInputPane {...props} disabled />)

    fireEvent.click(screen.getByRole('button', { name: i18n.t('translate.files.upload') }))

    expect(screen.getByRole('button', { name: i18n.t('translate.files.upload') })).toBeDisabled()
    expect(props.onSelectFile).not.toHaveBeenCalled()
  })

  it('shows the input value and hides the upload area once input has text', () => {
    const props = baseProps()
    props.text = 'hello'

    render(<TranslateInputPane {...props} />)

    expect(screen.queryByRole('button', { name: i18n.t('translate.files.upload') })).not.toBeInTheDocument()
    expect(screen.getByRole('textbox')).toHaveValue('hello')
  })

  it('clears the input when the clear button is clicked', () => {
    const props = baseProps()
    props.text = 'hello'

    render(<TranslateInputPane {...props} />)

    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.clear') }))

    expect(props.onTextChange).toHaveBeenCalledWith('')
  })

  it('shows the drop indicator while a file is dragged over the pane', () => {
    dragState.isDragging = true

    render(<TranslateInputPane {...baseProps()} />)

    expect(screen.getByText(i18n.t('translate.files.drag_text'))).toBeInTheDocument()
  })

  it('shows the OCR processing overlay and supports cancellation', () => {
    const props = { ...baseProps(), ocrProcessing: true }

    render(<TranslateInputPane {...props} />)

    expect(screen.getByRole('status')).toHaveTextContent(i18n.t('ocr.processing'))

    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.cancel') }))

    expect(props.onCancelOcr).toHaveBeenCalledTimes(1)
  })

  it('binds only after text interaction and replaces the live selection without submitting translation', () => {
    const onTranslate = vi.fn()
    const Harness = () => {
      const [text, setText] = useState('first selection')
      return <TranslateInputPane {...baseProps()} text={text} onTextChange={setText} onKeyDown={onTranslate} />
    }
    render(<Harness />)
    const textarea = screen.getByRole<HTMLTextAreaElement>('textbox')

    expect(voiceTargetManager.captureCurrent()?.targetId).not.toBe('translate-page-source')
    fireEvent.focus(textarea)
    const binding = voiceTargetManager.captureCurrent()
    expect(binding?.targetId).toBe('translate-page-source')

    fireEvent.change(textarea, { target: { value: 'updated selection' } })
    textarea.setSelectionRange(8, 17)
    expect(voiceTargetManager.insert(binding!, 'spoken')).toBe('inserted')
    expect(textarea).toHaveValue('updated spoken')
    expect(textarea.selectionStart).toBe(14)
    expect(textarea.selectionEnd).toBe(14)
    expect(onTranslate).not.toHaveBeenCalled()
  })

  it('starts capture in the source pane when its microphone is clicked before text interaction', async () => {
    const user = userEvent.setup()
    mockPreferenceState.set('feature.voice.recognition.model_id', '')
    mockPreferenceState.set('feature.voice.recognition.language', 'en-US')
    const request = vi.mocked(window.api.ipcApi.request)
    request.mockImplementation(async (route, input) => {
      if (route === 'ai.voice.transcription.resolve')
        return {
          ok: true,
          data: {
            modelId: APPLE_ASR_MODEL_ID,
            language: { source: TranscriptionLanguageSource.Explicit, locale: 'en-US' },
            status: { status: 'ready' }
          }
        }
      if (route === 'ai.voice.session.state') return { ok: true, data: { phase: 'idle', revision: 1 } }
      if (route === 'ai.voice.recording.start') {
        const { sessionId } = input as InputFor<'ai.voice.recording.start'>
        return { ok: true, data: { phase: 'recording', revision: 2, sessionId } }
      }
      if (route === 'ai.voice.session.discard') return { ok: true, data: undefined }
      throw new Error(`Unexpected IPC route: ${route}`)
    })
    const getUserMedia = vi.fn().mockRejectedValue(new DOMException('Permission denied', 'NotAllowedError'))
    const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } })
    const unbind = voiceTargetManager.bind({
      targetId: 'previous-input',
      owner: window,
      sourceEntityId: 'previous-input',
      captureReplaceRange: () => ({ from: 0, to: 0 }),
      replaceRange: () => true
    })
    voiceTargetManager.markCurrent('previous-input')

    try {
      render(<TranslateInputPane {...baseProps()} />)
      await user.click(screen.getByRole('button', { name: i18n.t('chat.input.dictation.title') }))

      await waitFor(() =>
        expect(dictationService.getSnapshot()).toMatchObject({ phase: 'failed', error: 'microphone_permission' })
      )
      expect(getUserMedia).toHaveBeenCalledWith({ audio: true, video: false })
      expect(screen.getByRole('textbox')).toHaveFocus()
      expect(voiceTargetManager.captureCurrent()?.targetId).toBe('translate-page-source')
      expect(request).toHaveBeenCalledWith(
        'ai.voice.recording.start',
        expect.objectContaining({ sourceEntityId: 'translate-page-source' })
      )
    } finally {
      unbind()
      request.mockReset()
      if (originalMediaDevices) Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices)
      else Reflect.deleteProperty(navigator, 'mediaDevices')
    }
  })

  it('keeps dictation unavailable while the source is disabled', () => {
    render(<TranslateInputPane {...baseProps()} disabled />)
    expect(screen.getByRole('button', { name: i18n.t('chat.input.dictation.title') })).toBeDisabled()
  })

  it('sends a late transcript to recovery after the textarea unmounts', () => {
    const view = render(<TranslateInputPane {...baseProps()} />)
    fireEvent.focus(screen.getByRole('textbox'))
    const binding = voiceTargetManager.captureCurrent()
    expect(binding).not.toBeNull()

    view.unmount()

    expect(voiceTargetManager.insert(binding!, 'late transcript')).toBe('unavailable')
  })
})
