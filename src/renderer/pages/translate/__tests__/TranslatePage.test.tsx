vi.mock('@renderer/components/cherryCloud/CherryCloudModelSelector', async () => {
  const selector = await import('@renderer/components/ModelSelector')
  return {
    CherryCloudModelSelector: selector.ModelSelector
  }
})

import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type React from 'react'
import { useEffect, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as IconLibrary from '@cherrystudio/ui/icons'
import type * as TranslateHooks from '@renderer/hooks/translate'
import type * as SmoothStream from '@renderer/hooks/useSmoothStream'
import { toast } from '@renderer/services/toast'
import type * as TranslateUtils from '@renderer/utils/translate'
import type { FileProcessingTask, FileProcessingTaskId } from '@shared/data/types/fileProcessing'
import type { BinaryToolSnapshot } from '@shared/types/binary'
import type { AbsoluteFilePath } from '@shared/types/file'
import { documentExts, textExts } from '@shared/utils/file'

import type { TranslationFiles } from '../translationFiles'

const fileMock = vi.hoisted(() => ({
  onSelectFile: vi.fn(),
  readText: vi.fn(),
  extractText: vi.fn(),
  startTask: vi.fn(),
  getTask: vi.fn(),
  getFileExtension: vi.fn(() => 'txt'),
  isTextFile: vi.fn(),
  getPathForFile: vi.fn(),
  createTempFile: vi.fn(),
  write: vi.fn(),
  get: vi.fn()
}))

const fileExtensionsMock = vi.hoisted(() => vi.fn<(extensions: string[]) => void>())
const ocrTaskSeq = vi.hoisted(() => ({ value: 0 }))
const uuidMock = vi.hoisted(() => vi.fn(() => 'abort-key'))
const ipcRequestMock = vi.hoisted(() => vi.fn())
const ipcEventHandlers = vi.hoisted(() => new Map<string, (payload: unknown) => void>())
const babeldocInstalledSnapshot: BinaryToolSnapshot = {
  name: 'babeldoc-stream',
  availability: { source: 'mise', path: '/shims/babeldoc-stream' },
  application: { status: 'applied', version: '0.6.4.post4' }
}
const binaryMock = vi.hoisted(() => ({
  snapshots: {
    'babeldoc-stream': {
      name: 'babeldoc-stream',
      availability: { source: 'mise', path: '/shims/babeldoc-stream' },
      application: { status: 'applied', version: '0.6.4.post4' }
    }
  } as Record<string, BinaryToolSnapshot>
}))

const dropMock = vi.hoisted(() => ({
  getFilesFromDropEvent: vi.fn(),
  getTextFromDropEvent: vi.fn()
}))

const translateCoreMock = vi.hoisted(() => ({
  addHistory: vi.fn(),
  updateHistory: vi.fn(),
  historyHookOptions: vi.fn(),
  detectLanguage: vi.fn(),
  setTimeoutTimer: vi.fn(),
  translateText: vi.fn(),
  isAbortError: vi.fn(),
  formatErrorMessageWithPrefix: vi.fn((_: unknown, prefix: string) => prefix)
}))
const smoothStreamMock = vi.hoisted(() => ({
  buffered: false,
  queued: null as string | null,
  onUpdate: null as ((text: string) => void) | null,
  /** The real hook keeps re-emitting queued text on later frames until `reset` clears it. */
  replay: () => {
    if (smoothStreamMock.queued !== null) smoothStreamMock.onUpdate?.(smoothStreamMock.queued)
  }
}))
const loggerWarnMock = vi.hoisted(() => vi.fn())
const loggerErrorMock = vi.hoisted(() => vi.fn())
const clipboardWriteTextMock = vi.hoisted(() => vi.fn())
const modelSelectorMock = vi.hoisted(() => vi.fn())
const languageBarMock = vi.hoisted(() => vi.fn())
const translateInputPaneMock = vi.hoisted(() => vi.fn())
const exportContentToNotesMock = vi.hoisted(() => vi.fn())
const pdfViewMock = vi.hoisted(() => vi.fn())
const pdfHandleMock = vi.hoisted(() => ({ cancel: vi.fn(), start: vi.fn() }))
const historyFilesMock = vi.hoisted(() => ({
  files: {
    source: { entryId: 'entry-source', path: '/tmp/paper.pdf' as AbsoluteFilePath },
    target: { entryId: 'entry-target', path: '/tmp/files/entry-target.pdf' as AbsoluteFilePath }
  } as TranslationFiles
}))

vi.mock('react-i18next', () => ({
  initReactI18next: {
    type: '3rdParty',
    init: vi.fn()
  },
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    Avatar: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    AvatarFallback: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
    Button: ({ children, ...props }: React.ComponentProps<'button'>) => (
      <button type="button" {...props}>
        {children}
      </button>
    )
  }
})

vi.mock('@cherrystudio/ui/icons', async (importOriginal) => ({
  ...(await importOriginal<typeof IconLibrary>()),
  useIcon: () => undefined
}))

vi.mock('@renderer/components/Navbar', () => ({
  Navbar: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  NavbarCenter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}))

vi.mock('@renderer/components/ModelSelector', () => ({
  ModelSelector: (props: { trigger: React.ReactNode }) => {
    modelSelectorMock(props)
    return <>{props.trigger}</>
  }
}))

vi.mock('@renderer/hooks/translate', async (importOriginal) => ({
  ...(await importOriginal<typeof TranslateHooks>()),
  detectLanguageOrUnknown: async (
    text: string,
    detectLanguage: (text: string) => Promise<string>,
    onError: (error: unknown) => void
  ) => {
    try {
      return await detectLanguage(text)
    } catch (error) {
      onError(error)
      return 'unknown'
    }
  },
  useTranslateHistory: (options?: unknown) => {
    translateCoreMock.historyHookOptions(options)
    return { add: translateCoreMock.addHistory, update: translateCoreMock.updateHistory }
  }
}))

vi.mock('@renderer/hooks/translate/useDetectLang', () => ({
  useDetectLang: () => translateCoreMock.detectLanguage
}))

vi.mock('@renderer/hooks/useDrag', () => ({
  useDrag: (onDrop?: (event: React.DragEvent<HTMLDivElement>) => void) => ({
    isDragging: false,
    handleDragEnter: vi.fn(),
    handleDragLeave: vi.fn(),
    handleDragOver: vi.fn(),
    handleDrop: onDrop ?? vi.fn()
  })
}))

vi.mock('@renderer/hooks/useFiles', () => ({
  useFiles: ({ extensions }: { extensions: string[] }) => {
    fileExtensionsMock(extensions)
    return {
      onSelectFile: fileMock.onSelectFile,
      selecting: false,
      clearFiles: vi.fn()
    }
  }
}))

const mockModel = {
  id: 'openai::gpt-4.1',
  providerId: 'openai',
  name: 'GPT-4.1',
  capabilities: [],
  isEnabled: true,
  isHidden: false
}

const mini = { ...mockModel, id: 'openai::gpt-4o-mini', name: 'GPT-4o mini' }
const qwen = { ...mockModel, id: 'dashscope::qwen-mt-turbo', providerId: 'dashscope', name: 'Qwen MT Turbo' }
const closedCloud = { ...mockModel, id: 'cherryai-subscription::closed', providerId: 'cherryai-subscription' }
vi.mock('@renderer/hooks/useCherryCloudModelAvailability', () => ({
  useCherryCloudModelAvailability: () => ({
    isModelGatewayAvailable: (model: { id: string }) => model.id !== closedCloud.id
  })
}))
const enabledModels = [
  closedCloud,
  mockModel,
  mini,
  qwen,
  { ...mockModel, id: 'openai::non-chat', supportsChat: false },
  { ...mockModel, id: 'disabled::chat', providerId: 'disabled' },
  { ...mockModel, id: 'cli::chat', providerId: 'cli' }
]

vi.mock('@renderer/hooks/useProvider', () => ({
  useProviders: () => ({
    providers: [
      { id: 'openai' },
      { id: 'dashscope' },
      { id: closedCloud.providerId },
      { id: 'openrouter' },
      { id: 'cli', authMethods: ['external-cli'] }
    ]
  })
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModels: () => ({ models: enabledModels }),
  useModelById: (uniqueModelId: string | null | undefined) => ({
    model: uniqueModelId === mockModel.id ? mockModel : undefined
  })
}))

vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({ setTimeoutTimer: translateCoreMock.setTimeoutTimer })
}))

vi.mock('@renderer/hooks/useSmoothStream', async (importOriginal) => {
  const actual = await importOriginal<typeof SmoothStream>()
  const useImmediateStream = (options: { onUpdate: (text: string) => void }) => {
    smoothStreamMock.onUpdate = options.onUpdate
    return {
      reset: (text = '') => {
        smoothStreamMock.queued = null
        options.onUpdate(text)
      },
      update: (text: string) => {
        smoothStreamMock.queued = text
        options.onUpdate(text)
      }
    }
  }
  return {
    get useSmoothStream() {
      return smoothStreamMock.buffered ? actual.useSmoothStream : useImmediateStream
    }
  }
})

vi.mock('@renderer/services/ExportService', () => ({
  exportContentToNotes: exportContentToNotesMock
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: ipcRequestMock },
  useIpcOn: (event: string, handler: (payload: unknown) => void) => {
    ipcEventHandlers.set(event, handler)
  }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: loggerErrorMock,
      warn: loggerWarnMock,
      info: vi.fn(),
      debug: vi.fn()
    })
  }
}))

vi.mock('@renderer/utils/style', () => ({
  cn: (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' ')
}))

vi.mock('@renderer/utils/file', () => ({
  getFileExtension: fileMock.getFileExtension,
  isTextFile: fileMock.isTextFile,
  readTextFile: (path: string) => fileMock.readText(path),
  getFileMetadataByPath: (path: string) => fileMock.get(path)
}))

vi.mock('@renderer/utils/uuid', () => ({
  uuid: uuidMock
}))

vi.mock('@renderer/utils/error', () => ({
  formatErrorMessageWithPrefix: translateCoreMock.formatErrorMessageWithPrefix,
  isAbortError: translateCoreMock.isAbortError
}))

vi.mock('@renderer/utils/input', () => ({
  getFilesFromDropEvent: dropMock.getFilesFromDropEvent,
  getTextFromDropEvent: dropMock.getTextFromDropEvent
}))

vi.mock('@renderer/utils/translate', async (importOriginal) => ({
  ...(await importOriginal<typeof TranslateUtils>()),
  createInputScrollHandler: () => vi.fn(),
  createOutputScrollHandler: () => vi.fn(),
  translateText: translateCoreMock.translateText
}))

vi.mock('@renderer/components/translate/IconButton', () => ({
  default: (props: React.ComponentProps<'button'> & { active?: boolean; size?: string }) => {
    const { active, children, size, ...buttonProps } = props
    return (
      <button type="button" {...buttonProps}>
        {children}
      </button>
    )
  }
}))

vi.mock('../components/TranslateHistory', () => ({
  default: ({
    isOpen,
    onHistoryItemClick
  }: {
    isOpen: boolean
    onHistoryItemClick: (
      history: {
        id?: string
        kind: 'text' | 'file'
        sourceText: string
        targetText: string
        sourceLanguage: string | null
        targetLanguage: string | null
      },
      files?: TranslationFiles
    ) => void
  }) =>
    isOpen ? (
      <div data-testid="translate-history-open">
        <button
          type="button"
          aria-label="reuse-null-target-history"
          onClick={() =>
            onHistoryItemClick({
              kind: 'text',
              sourceText: 'hello',
              targetText: '你好',
              sourceLanguage: null,
              targetLanguage: null
            })
          }
        />
        <button
          type="button"
          aria-label="reuse-pdf-history"
          onClick={() =>
            onHistoryItemClick(
              {
                id: 'history-pdf',
                kind: 'file',
                sourceText: 'paper.pdf',
                targetText: 'paper.zh-CN.pdf',
                sourceLanguage: null,
                targetLanguage: null
              },
              historyFilesMock.files
            )
          }
        />
      </div>
    ) : null
}))

vi.mock('../components/TranslateInputPane', () => ({
  default: ({
    text,
    onTextChange,
    onKeyDown,
    onPaste,
    onSelectFile,
    onDrop,
    onCancelOcr,
    copied,
    onCopy,
    disabled,
    ocrProcessing
  }: {
    text: string
    onTextChange: (value: string) => void
    onKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void
    onPaste: (event: React.ClipboardEvent<HTMLTextAreaElement>) => void
    onSelectFile: () => void
    onDrop: (event: React.DragEvent<HTMLDivElement>) => void
    onCancelOcr: () => void
    copied: boolean
    onCopy: () => void
    disabled?: boolean
    ocrProcessing?: boolean
  }) => {
    translateInputPaneMock({ onSelectFile })
    return (
      <div data-testid="translate-input-pane" onDrop={onDrop}>
        <textarea
          aria-label="translate.input.placeholder"
          disabled={disabled}
          value={text}
          onChange={(event) => onTextChange(event.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
        <button type="button" aria-label="translate.files.upload" onClick={onSelectFile} />
        <button type="button" aria-label="input.copy" onClick={onCopy} />
        <span data-testid="translate-input-copied">{String(copied)}</span>
        {ocrProcessing && (
          <div data-testid="translate-input-ocr-processing">
            ocr.processing
            <button type="button" onClick={() => onCancelOcr()}>
              common.cancel
            </button>
          </div>
        )}
      </div>
    )
  }
}))

vi.mock('../components/TranslateLanguageBar', () => ({
  default: (props: {
    isBidirectional: boolean
    showSourceControls: boolean
    onSourceChange: (language: string) => void
    onTargetChange: (language: string) => void
  }) => {
    languageBarMock(props)
    return (
      <div>
        {!props.isBidirectional && props.showSourceControls && (
          <>
            <button
              type="button"
              aria-label="translate.source_language"
              onClick={() => props.onSourceChange('zh-cn')}
            />
          </>
        )}
        <button type="button" aria-label="translate.target_language" onClick={() => props.onTargetChange('en-us')} />
      </div>
    )
  }
}))

vi.mock('../components/TranslateOutputPane', () => ({
  default: ({
    translating,
    translatedContent,
    copied,
    onCopy,
    onExportToNotes
  }: {
    translating: boolean
    translatedContent: string
    copied: boolean
    onCopy: () => void
    onExportToNotes?: () => void | Promise<void>
  }) => (
    <div data-testid="translate-output-pane">
      {translating && <span>translate.processing</span>}
      <span data-testid="translate-output-content">{translatedContent}</span>
      <button type="button" aria-label="output.copy" onClick={onCopy} />
      <span data-testid="translate-output-copied">{String(copied)}</span>
      <button type="button" aria-label="notes.save" onClick={() => void onExportToNotes?.()} />
    </div>
  )
}))

vi.mock('@renderer/components/translate/TranslateSettings', () => ({
  default: ({ visible }: { visible: boolean }) => (visible ? <div data-testid="translate-settings-open" /> : null)
}))

vi.mock('../pdf/PdfTranslationView', () => {
  const MockPdfTranslationView = (props: {
    file: { name: string; path: string }
    modelId?: string
    sourceLangCode: string
    babelDocAvailability: 'checking' | 'available' | 'missing' | 'outdated'
    babelDocInstalling: boolean
    textFallback?: { content: React.ReactNode; ocrRequired: boolean }
    restoredOutput?: { outputPath: string; fileName: string } | null
    onClose: () => void
    onHandleChange: (handle: typeof pdfHandleMock | null) => void
    onStatusChange: (status: { phase: 'idle'; running: false }) => void
    onInstallBabelDoc: () => void
  }) => {
    const { onHandleChange, onStatusChange } = props
    const [stateFilePath] = useState(props.file.path)
    pdfViewMock(props)
    useEffect(() => {
      onHandleChange(pdfHandleMock)
      onStatusChange({ phase: 'idle', running: false })
      return () => onHandleChange(null)
    }, [onHandleChange, onStatusChange])
    return (
      <div
        data-testid="pdf-translation-view"
        data-file-path={props.file.path}
        data-state-file-path={stateFilePath}
        data-restored-output={props.restoredOutput?.outputPath}>
        <span data-testid="babeldoc-availability">{props.babelDocAvailability}</span>
        {(props.babelDocAvailability === 'missing' || props.babelDocAvailability === 'outdated') &&
          !props.textFallback && (
            <button
              type="button"
              aria-label={
                props.babelDocAvailability === 'outdated'
                  ? 'translate.pdf.action.update_babeldoc'
                  : 'translate.pdf.action.install_babeldoc'
              }
              onClick={props.onInstallBabelDoc}
            />
          )}
        {props.textFallback?.content}
        <button type="button" aria-label="translate.pdf.action.close" onClick={props.onClose} />
      </div>
    )
  }
  return { default: MockPdfTranslationView }
})

import TranslatePage from '../TranslatePage'

/** The latest OCR task's fields. Each test starts tasks under fresh ids, so SWR's cache never answers across tests. */
function ocrTaskFields() {
  return {
    id: `task-ocr-${ocrTaskSeq.value}` as FileProcessingTaskId,
    feature: 'image_to_text' as const,
    processorId: 'tesseract' as const
  }
}

/** Stands in for FileProcessingService publishing a task to the shared cache. */
function publishOcrTask(task: FileProcessingTask): void {
  MockUseCacheUtils.setSharedCacheValue(`file_processing.task.${task.id}`, task)
}

/** Stands in for a settled task's cache entry expiring. */
function expireOcrTask(): void {
  MockUseCacheUtils.setSharedCacheValue(`file_processing.task.${ocrTaskFields().id}`, null)
}

describe('TranslatePage', () => {
  beforeEach(() => {
    MockUseCacheUtils.resetMocks()
    MockUsePreferenceUtils.resetMocks()
    MockUseCacheUtils.setCacheValue('translate.input', '')
    MockUseCacheUtils.setCacheValue('translate.output', '')
    MockUseCacheUtils.setCacheValue('translate.detecting', false)
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': null,
      'feature.translate.page.source_language': 'auto',
      'feature.translate.page.target_language': 'en-us',
      'feature.translate.model_prompt': '',
      'feature.translate.page.auto_copy': false,
      'feature.translate.page.bidirectional_pair': ['en-us', 'zh-cn'],
      'feature.translate.page.scroll_sync': false,
      'feature.translate.page.bidirectional_enabled': false,
      'feature.translate.page.enable_markdown': false
    })
    fileMock.onSelectFile.mockReset()
    fileExtensionsMock.mockClear()
    fileMock.readText.mockReset()
    fileMock.extractText.mockReset()
    fileMock.startTask.mockReset()
    fileMock.getTask.mockReset()
    fileMock.getFileExtension.mockReset()
    fileMock.getFileExtension.mockReturnValue('txt')
    fileMock.isTextFile.mockResolvedValue(true)
    fileMock.getPathForFile.mockReset()
    fileMock.createTempFile.mockReset()
    fileMock.write.mockReset()
    fileMock.write.mockResolvedValue(undefined)
    fileMock.get.mockReset()
    fileMock.startTask.mockImplementation(async () => {
      ocrTaskSeq.value++
      const task: FileProcessingTask = { ...ocrTaskFields(), status: 'queued' }
      publishOcrTask(task)
      return task
    })
    fileMock.getTask.mockResolvedValue(null)
    ipcRequestMock.mockReset()
    ipcEventHandlers.clear()
    binaryMock.snapshots = { 'babeldoc-stream': babeldocInstalledSnapshot }
    ipcRequestMock.mockImplementation((channel: string, payload?: unknown) => {
      if (channel === 'file.extract_text') return fileMock.extractText((payload as { path: string }).path)
      if (channel === 'file_processing.start_task') return fileMock.startTask(payload)
      if (channel === 'file_processing.get_task') return fileMock.getTask(payload)
      if (channel === 'binary.get_tool_snapshots') return Promise.resolve(binaryMock.snapshots)
      if (channel === 'binary.install_tool') return Promise.resolve(undefined)
      return Promise.resolve(undefined)
    })
    fileMock.extractText.mockResolvedValue('document content')
    uuidMock.mockReset()
    uuidMock.mockReturnValue('abort-key')
    dropMock.getFilesFromDropEvent.mockReset()
    dropMock.getFilesFromDropEvent.mockResolvedValue(null)
    dropMock.getTextFromDropEvent.mockReset()
    dropMock.getTextFromDropEvent.mockResolvedValue(null)
    translateCoreMock.addHistory.mockReset()
    translateCoreMock.addHistory.mockResolvedValue(undefined)
    translateCoreMock.detectLanguage.mockReset()
    translateCoreMock.detectLanguage.mockResolvedValue('en-us')
    translateCoreMock.setTimeoutTimer.mockReset()
    translateCoreMock.translateText.mockReset()
    translateCoreMock.translateText.mockResolvedValue('translated text')
    translateCoreMock.updateHistory.mockReset()
    translateCoreMock.updateHistory.mockResolvedValue(undefined)
    translateCoreMock.historyHookOptions.mockClear()
    translateCoreMock.isAbortError.mockReset()
    translateCoreMock.isAbortError.mockReturnValue(false)
    smoothStreamMock.buffered = false
    smoothStreamMock.queued = null
    translateCoreMock.formatErrorMessageWithPrefix.mockReset()
    translateCoreMock.formatErrorMessageWithPrefix.mockImplementation((_: unknown, prefix: string) => prefix)
    loggerWarnMock.mockReset()
    loggerErrorMock.mockReset()
    clipboardWriteTextMock.mockReset()
    modelSelectorMock.mockReset()
    languageBarMock.mockReset()
    translateInputPaneMock.mockReset()
    clipboardWriteTextMock.mockResolvedValue(undefined)
    exportContentToNotesMock.mockReset()
    exportContentToNotesMock.mockResolvedValue(undefined)
    pdfViewMock.mockReset()
    pdfHandleMock.cancel.mockReset()
    pdfHandleMock.start.mockReset()
    historyFilesMock.files = {
      source: { entryId: 'entry-source', path: '/tmp/paper.pdf' as AbsoluteFilePath },
      target: { entryId: 'entry-target', path: '/tmp/files/entry-target.pdf' as AbsoluteFilePath }
    }
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: clipboardWriteTextMock
      }
    })
    ;(window as any).api = {
      file: {
        getPathForFile: fileMock.getPathForFile,
        createTempFile: fileMock.createTempFile,
        write: fileMock.write
      }
    }
  })

  afterEach(() => {
    cleanup()
  })

  it('excludes HEIF from the OCR picker while retaining ordinary images, text and documents', () => {
    const { rerender } = render(<TranslatePage />)
    const extensions = fileExtensionsMock.mock.calls[0][0]

    expect(extensions).not.toContain('.heic')
    expect(extensions).not.toContain('.heif')
    expect(extensions).toEqual(expect.arrayContaining(['.jpg', '.png', ...textExts, ...documentExts]))

    rerender(<TranslatePage />)
    expect(fileExtensionsMock.mock.lastCall?.[0]).toBe(extensions)
  })

  it.each([
    { scenario: 'a short first line', firstLine: 'First translated line', title: 'First translated line' },
    { scenario: 'an emoji crossing the limit', firstLine: `${'a'.repeat(79)}🙂tail`, title: 'a'.repeat(79) },
    { scenario: 'an emoji fitting the limit', firstLine: `${'a'.repeat(78)}🙂tail`, title: `${'a'.repeat(78)}🙂` }
  ])('exports the trimmed translation with a valid note title for $scenario', async ({ firstLine, title }) => {
    const content = `${firstLine}\nSecond translated line`
    MockUseCacheUtils.setCacheValue('translate.output', `\n${content}\n`)
    MockUsePreferenceUtils.setPreferenceValue('feature.notes.path', '/notes')

    render(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'notes.save' }))

    await waitFor(() => expect(exportContentToNotesMock).toHaveBeenCalledWith(title, content, '/notes'))
  })

  describe('translation recovery during playback', () => {
    const complete = 'First phrase.\nLast phrase'
    beforeEach(() => {
      vi.useFakeTimers()
      smoothStreamMock.buffered = true
      MockUsePreferenceUtils.setMultiplePreferenceValues({
        'feature.translate.model_id': 'openai::gpt-4.1',
        'feature.translate.page.source_language': 'zh-cn',
        'feature.notes.path': '/notes'
      })
      MockUseCacheUtils.setCacheValue('translate.input', '你好')
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    const start = async () => {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))
      })
    }

    const startCompletedTranslation = async () => {
      translateCoreMock.translateText.mockImplementationOnce(async (_text, _target, onResponse) => {
        onResponse(complete, true)
        return complete
      })
      const view = render(<TranslatePage />)
      await start()
      expect(translateCoreMock.addHistory).toHaveBeenCalled()
      await act(() => vi.advanceTimersByTimeAsync(192))
      expect(screen.getByTestId('translate-output-content').textContent).toBe('First phrase.\n')
      return view
    }

    it('saves the complete translation after reopening during the final playback frames', async () => {
      const view = await startCompletedTranslation()
      fireEvent.click(screen.getByRole('button', { name: 'notes.save' }))
      expect(exportContentToNotesMock).not.toHaveBeenCalled()
      view.unmount()
      render(<TranslatePage />)
      fireEvent.click(screen.getByRole('button', { name: 'notes.save' }))
      expect(exportContentToNotesMock).toHaveBeenCalledWith(expect.any(String), complete, '/notes')
    })

    it('restores a stopped phrase even when the tab closes before its first frame', async () => {
      const phrase = 'The translation ends without punctuation'
      translateCoreMock.translateText.mockImplementationOnce((_text, _target, onResponse, signal: AbortSignal) => {
        onResponse(phrase, false)
        return new Promise<string>((resolve) => signal.addEventListener('abort', () => resolve('')))
      })
      const view = render(<TranslatePage />)
      await start()
      await act(() => vi.advanceTimersByTimeAsync(5000))
      fireEvent.click(screen.getByRole('button', { name: 'common.stop' }))
      await act(() => vi.advanceTimersByTimeAsync(100))
      expect(screen.getByTestId('translate-output-content')).toBeEmptyDOMElement()
      view.unmount()
      render(<TranslatePage />)
      expect(screen.getByTestId('translate-output-content')).toHaveTextContent(phrase)
      expect(translateCoreMock.addHistory).not.toHaveBeenCalled()
    })

    it('saves the full pre-PDF translation after dropping a PDF and closing text fallback', async () => {
      binaryMock.snapshots = {}
      fileMock.getFileExtension.mockReturnValue('.pdf')
      fileMock.extractText.mockResolvedValue('PDF extracted text')
      dropMock.getFilesFromDropEvent.mockResolvedValue([
        { name: 'input.pdf', path: '/tmp/input.pdf', size: 10, type: 'document' }
      ])
      await startCompletedTranslation()
      await act(async () => {
        fireEvent.drop(screen.getByTestId('translate-input-pane'))
      })
      expect(screen.getByTestId('babeldoc-availability')).toHaveTextContent('missing')
      await start()
      expect(fileMock.extractText).toHaveBeenCalledWith('/tmp/input.pdf')
      fireEvent.click(screen.getByRole('button', { name: 'translate.pdf.action.close' }))
      await act(() => vi.advanceTimersByTimeAsync(400))
      fireEvent.click(screen.getByRole('button', { name: 'notes.save' }))
      expect(exportContentToNotesMock).toHaveBeenCalledWith(expect.any(String), complete, '/notes')
    })
  })

  it('logs failures when exporting the current translation result to notes', async () => {
    const exportError = new Error('export failed')
    MockUseCacheUtils.setCacheValue('translate.output', 'First translated line\nSecond translated line')
    MockUsePreferenceUtils.setPreferenceValue('feature.notes.path', '/notes')
    exportContentToNotesMock.mockRejectedValueOnce(exportError)

    render(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'notes.save' }))

    await waitFor(() => {
      expect(loggerErrorMock).toHaveBeenCalledWith('Failed to export output to notes:', exportError)
    })
  })

  it('appends the extracted text of a selected office document', async () => {
    fileMock.getFileExtension.mockReturnValue('.docx')
    fileMock.onSelectFile.mockResolvedValue([{ path: '/tmp/report.docx', size: 10 }])
    fileMock.extractText.mockResolvedValue('Document body')

    render(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    await waitFor(() => expect(screen.getByLabelText('translate.input.placeholder')).toHaveValue('Document body'))
    expect(fileMock.extractText).toHaveBeenCalledWith('/tmp/report.docx')
    expect(fileMock.readText).not.toHaveBeenCalled()
  })

  it('appends selected file text to the latest input after async read completes', async () => {
    let resolveRead: (value: string) => void = () => {}
    fileMock.onSelectFile.mockResolvedValue([{ path: '/tmp/input.txt', size: 10 }])
    fileMock.readText.mockReturnValue(
      new Promise<string>((resolve) => {
        resolveRead = resolve
      })
    )

    const { rerender } = render(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))
    await waitFor(() => expect(fileMock.readText).toHaveBeenCalledWith('/tmp/input.txt'))

    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), {
      target: { value: 'typed while reading ' }
    })
    rerender(<TranslatePage />)

    await act(async () => {
      resolveRead('file content')
    })

    await waitFor(() => {
      expect(MockUseCacheUtils.getCacheValue('translate.input')).toBe('typed while reading file content')
    })
    rerender(<TranslatePage />)
    expect(screen.getByLabelText('translate.input.placeholder')).toHaveValue('typed while reading file content')
  })

  it('starts a File Processing image_to_text task and appends its recognized text', async () => {
    fileMock.onSelectFile.mockResolvedValue([{ path: '/tmp/image.png', size: 10, type: 'image' }])

    const { rerender } = render(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    await waitFor(() =>
      expect(fileMock.startTask).toHaveBeenCalledWith({
        feature: 'image_to_text',
        file: { kind: 'path', path: '/tmp/image.png' }
      })
    )
    expect(toast.loading).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.getByTestId('translate-input-ocr-processing')).toHaveTextContent('ocr.processing')
    )
    await waitFor(() => expect(screen.getByLabelText('translate.input.placeholder')).toBeDisabled())
    expect(fileMock.readText).not.toHaveBeenCalled()

    publishOcrTask({
      ...ocrTaskFields(),
      status: 'completed',
      artifact: { kind: 'text', format: 'plain', text: 'recognized image text' }
    })
    rerender(<TranslatePage />)

    await waitFor(() => expect(MockUseCacheUtils.getCacheValue('translate.input')).toBe('recognized image text'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('translate.files.ocr_completed'))
    await waitFor(() => expect(screen.queryByTestId('translate-input-ocr-processing')).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByLabelText('translate.input.placeholder')).not.toBeDisabled())
    rerender(<TranslatePage />)
    expect(screen.getByLabelText('translate.input.placeholder')).toHaveValue('recognized image text')
  })

  it('reads a settled OCR task over IPC once its cache entry has expired', async () => {
    fileMock.onSelectFile.mockResolvedValue([{ path: '/tmp/image.png', size: 10, type: 'image' }])

    const { rerender } = render(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    await waitFor(() => expect(screen.getByLabelText('translate.input.placeholder')).toBeDisabled())
    fileMock.getTask.mockResolvedValue({
      ...ocrTaskFields(),
      status: 'completed',
      artifact: { kind: 'text', format: 'plain', text: 'text read after expiry' }
    })
    expireOcrTask()
    rerender(<TranslatePage />)

    await waitFor(() => expect(MockUseCacheUtils.getCacheValue('translate.input')).toBe('text read after expiry'))
    await waitFor(() => expect(screen.getByLabelText('translate.input.placeholder')).not.toBeDisabled())
  })

  it('treats a completed OCR task without a text artifact as a failure', async () => {
    fileMock.onSelectFile.mockResolvedValue([{ path: '/tmp/image.png', size: 10, type: 'image' }])

    const { rerender } = render(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    await waitFor(() => expect(fileMock.startTask).toHaveBeenCalledTimes(1))
    expect(toast.loading).not.toHaveBeenCalled()

    publishOcrTask({
      ...ocrTaskFields(),
      status: 'completed',
      artifact: { kind: 'file', format: 'markdown', path: '/tmp/ocr.md' as AbsoluteFilePath }
    })
    rerender(<TranslatePage />)

    expect(translateCoreMock.formatErrorMessageWithPrefix).toHaveBeenCalledWith(
      expect.any(Error),
      'translate.files.error.ocr'
    )
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('translate.files.error.ocr'))
    expect(toast.closeToast).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByLabelText('translate.input.placeholder')).not.toBeDisabled())
    expect(MockUseCacheUtils.getCacheValue('translate.input')).toBe('')
  })

  it('locally cancels OCR from the overlay and ignores the task completing later', async () => {
    fileMock.onSelectFile.mockResolvedValue([{ path: '/tmp/image.png', size: 10, type: 'image' }])

    const { rerender } = render(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    await waitFor(() => expect(fileMock.startTask).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByLabelText('translate.input.placeholder')).toBeDisabled())
    expect(screen.getByTestId('translate-input-ocr-processing')).toHaveTextContent('ocr.processing')

    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))

    await waitFor(() => expect(screen.queryByTestId('translate-input-ocr-processing')).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByLabelText('translate.input.placeholder')).not.toBeDisabled())

    publishOcrTask({
      ...ocrTaskFields(),
      status: 'completed',
      artifact: { kind: 'text', format: 'plain', text: 'late recognized text' }
    })
    rerender(<TranslatePage />)

    expect(MockUseCacheUtils.getCacheValue('translate.input')).toBe('')
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('opens selected PDFs in layout-preserving translation mode instead of extracting text', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1'
    })
    fileMock.getFileExtension.mockReturnValue('.pdf')
    fileMock.onSelectFile.mockResolvedValue([{ name: 'input.pdf', path: '/tmp/input.pdf', size: 10, type: 'document' }])

    render(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    await waitFor(() =>
      expect(screen.getByTestId('pdf-translation-view')).toHaveAttribute('data-file-path', '/tmp/input.pdf')
    )
    expect(pdfViewMock).toHaveBeenCalledWith(
      expect.objectContaining({ file: { name: 'input.pdf', path: '/tmp/input.pdf' } })
    )
    expect(fileMock.extractText).not.toHaveBeenCalled()
    expect(fileMock.startTask).not.toHaveBeenCalled()

    const translateButton = screen.getByRole('button', { name: 'translate.button.translate' })
    await waitFor(() => expect(translateButton).toBeEnabled())
    fireEvent.click(translateButton)

    expect(pdfHandleMock.start).toHaveBeenCalledWith('en-us')
  })

  it('discards PDF view state when a different PDF replaces the selected file', async () => {
    fileMock.getFileExtension.mockReturnValue('.pdf')
    fileMock.onSelectFile
      .mockResolvedValueOnce([{ name: 'first.pdf', path: '/tmp/first.pdf', size: 10, type: 'document' }])
      .mockResolvedValueOnce([{ name: 'second.pdf', path: '/tmp/second.pdf', size: 10, type: 'document' }])

    render(<TranslatePage />)
    const selectFile = translateInputPaneMock.mock.calls.at(-1)?.[0].onSelectFile as () => Promise<void>

    await act(selectFile)
    await waitFor(() =>
      expect(screen.getByTestId('pdf-translation-view')).toHaveAttribute('data-state-file-path', '/tmp/first.pdf')
    )

    await act(selectFile)
    await waitFor(() =>
      expect(screen.getByTestId('pdf-translation-view')).toHaveAttribute('data-file-path', '/tmp/second.pdf')
    )
    expect(screen.getByTestId('pdf-translation-view')).toHaveAttribute('data-state-file-path', '/tmp/second.pdf')
  })

  it('warns and skips layout-preserving translation when source and target language are the same', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'en-us',
      'feature.translate.page.target_language': 'en-us'
    })
    fileMock.getFileExtension.mockReturnValue('.pdf')
    fileMock.onSelectFile.mockResolvedValue([{ name: 'input.pdf', path: '/tmp/input.pdf', size: 10, type: 'document' }])

    render(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    await waitFor(() => expect(screen.getByTestId('babeldoc-availability')).toHaveTextContent('available'))
    const translateButton = screen.getByRole('button', { name: 'translate.button.translate' })
    await waitFor(() => expect(translateButton).toBeEnabled())
    fireEvent.click(translateButton)

    // A same-language layout translation is a no-op that still spawns BabelDOC and bills a run —
    // guard it exactly like the text path, so it never reaches the sidecar.
    expect(toast.warning).toHaveBeenCalledWith('translate.language.same')
    expect(pdfHandleMock.start).not.toHaveBeenCalled()
  })

  it('falls back to streamed text translation when BabelDOC is not installed', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'en-us',
      'feature.translate.page.target_language': 'zh-cn'
    })
    binaryMock.snapshots = {}
    fileMock.getFileExtension.mockReturnValue('.pdf')
    fileMock.onSelectFile.mockResolvedValue([{ name: 'input.pdf', path: '/tmp/input.pdf', size: 10, type: 'document' }])
    fileMock.extractText.mockResolvedValue('PDF extracted text')
    translateCoreMock.translateText.mockImplementationOnce(
      async (_text: string, _targetLanguage: string, onResponse?: (text: string, isComplete: boolean) => void) => {
        onResponse?.('streamed translation', false)
        return 'translated text'
      }
    )

    render(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    await waitFor(() => expect(screen.getByTestId('babeldoc-availability')).toHaveTextContent('missing'))
    const translateButton = screen.getByRole('button', { name: 'translate.button.translate' })
    await waitFor(() => expect(translateButton).toBeEnabled())
    fireEvent.click(translateButton)

    await waitFor(() => expect(fileMock.extractText).toHaveBeenCalledWith('/tmp/input.pdf'))
    await waitFor(() =>
      expect(translateCoreMock.translateText).toHaveBeenCalledWith(
        'PDF extracted text',
        'zh-cn',
        expect.any(Function),
        expect.any(AbortSignal)
      )
    )
    expect(pdfHandleMock.start).not.toHaveBeenCalled()
    expect(screen.getByTestId('translate-output-content')).toHaveTextContent('streamed translation')

    fireEvent.click(screen.getByRole('button', { name: 'translate.pdf.action.close' }))
    expect(MockUseCacheUtils.getCacheValue('translate.input')).toBe('')
    expect(MockUseCacheUtils.getCacheValue('translate.output')).toBe('')
    act(() => smoothStreamMock.replay())
    expect(MockUseCacheUtils.getCacheValue('translate.output')).toBe('')
  })

  it('does not start PDF text fallback translation after closing during language detection', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'auto',
      'feature.translate.page.target_language': 'zh-cn'
    })
    binaryMock.snapshots = {}
    fileMock.getFileExtension.mockReturnValue('.pdf')
    fileMock.onSelectFile.mockResolvedValue([{ name: 'input.pdf', path: '/tmp/input.pdf', size: 10, type: 'document' }])
    fileMock.extractText.mockResolvedValue('PDF extracted text')
    let resolveDetection!: (language: string) => void
    translateCoreMock.detectLanguage.mockReturnValue(
      new Promise((resolve) => {
        resolveDetection = resolve
      })
    )

    render(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))
    await waitFor(() => expect(screen.getByTestId('babeldoc-availability')).toHaveTextContent('missing'))
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))
    await waitFor(() => expect(translateCoreMock.detectLanguage).toHaveBeenCalledWith('PDF extracted text'))

    fireEvent.click(screen.getByRole('button', { name: 'translate.pdf.action.close' }))
    await act(async () => resolveDetection('en-us'))

    expect(translateCoreMock.translateText).not.toHaveBeenCalled()
  })

  it('installs BabelDOC Stream from the PDF prompt without starting translation', async () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.translate.model_id', 'openai::gpt-4.1')
    binaryMock.snapshots = {}
    fileMock.getFileExtension.mockReturnValue('.pdf')
    fileMock.onSelectFile.mockResolvedValue([{ name: 'input.pdf', path: '/tmp/input.pdf', size: 10, type: 'document' }])

    render(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    await waitFor(() => expect(screen.getByTestId('babeldoc-availability')).toHaveTextContent('missing'))
    fireEvent.click(screen.getByRole('button', { name: 'translate.pdf.action.install_babeldoc' }))

    // Pinned even on a first install — `@latest` would resolve against whichever
    // PyPI mirror answers and can land a build older than Cherry's parser needs.
    await waitFor(() =>
      expect(ipcRequestMock).toHaveBeenCalledWith('binary.install_tool', {
        name: 'babeldoc-stream',
        targetVersion: '0.6.4.post4'
      })
    )
    await waitFor(() => expect(screen.getByTestId('babeldoc-availability')).toHaveTextContent('available'))
    expect(pdfHandleMock.start).not.toHaveBeenCalled()
  })

  it('updates an outdated BabelDOC before layout-preserving translation', async () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.translate.model_id', 'openai::gpt-4.1')
    binaryMock.snapshots = {
      'babeldoc-stream': {
        name: 'babeldoc-stream',
        availability: { source: 'mise', path: '/shims/babeldoc-stream' },
        application: { status: 'applied', version: '0.6.4.post1' }
      }
    }
    fileMock.getFileExtension.mockReturnValue('.pdf')
    fileMock.onSelectFile.mockResolvedValue([{ name: 'input.pdf', path: '/tmp/input.pdf', size: 10, type: 'document' }])

    render(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    await waitFor(() => expect(screen.getByTestId('babeldoc-availability')).toHaveTextContent('outdated'))
    fireEvent.click(screen.getByRole('button', { name: 'translate.pdf.action.update_babeldoc' }))

    await waitFor(() =>
      expect(ipcRequestMock).toHaveBeenCalledWith('binary.install_tool', {
        name: 'babeldoc-stream',
        targetVersion: '0.6.4.post4'
      })
    )
  })

  it('keeps text fallback available when inline BabelDOC installation fails', async () => {
    const installError = new Error('install failed')
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'en-us',
      'feature.translate.page.target_language': 'zh-cn'
    })
    binaryMock.snapshots = {}
    fileMock.getFileExtension.mockReturnValue('.pdf')
    fileMock.onSelectFile.mockResolvedValue([{ name: 'input.pdf', path: '/tmp/input.pdf', size: 10, type: 'document' }])
    ipcRequestMock.mockImplementation((channel: string) => {
      if (channel === 'binary.get_tool_snapshots') return Promise.resolve(binaryMock.snapshots)
      if (channel === 'binary.install_tool') return Promise.reject(installError)
      return Promise.resolve(undefined)
    })

    render(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    await waitFor(() => expect(screen.getByTestId('babeldoc-availability')).toHaveTextContent('missing'))
    fireEvent.click(screen.getByRole('button', { name: 'translate.pdf.action.install_babeldoc' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.dependencies.installError'))
    expect(screen.getByTestId('babeldoc-availability')).toHaveTextContent('missing')
    await waitFor(() => expect(screen.getByRole('button', { name: 'translate.button.translate' })).toBeEnabled())
  })

  it('reports OCR as required when text fallback extracts no content', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.target_language': 'zh-cn'
    })
    binaryMock.snapshots = {}
    fileMock.getFileExtension.mockReturnValue('.pdf')
    fileMock.onSelectFile.mockResolvedValue([{ name: 'scan.pdf', path: '/tmp/scan.pdf', size: 10, type: 'document' }])
    fileMock.extractText.mockResolvedValue('  ')

    render(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    const translateButton = screen.getByRole('button', { name: 'translate.button.translate' })
    await waitFor(() => expect(translateButton).toBeEnabled())
    fireEvent.click(translateButton)

    await waitFor(() =>
      expect(pdfViewMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ textFallback: expect.objectContaining({ ocrRequired: true }) })
      )
    )
    expect(translateCoreMock.translateText).not.toHaveBeenCalled()
  })

  it('clears extracted PDF text cache when a different PDF is selected', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'en-us',
      'feature.translate.page.target_language': 'zh-cn'
    })
    binaryMock.snapshots = {}
    fileMock.getFileExtension.mockReturnValue('.pdf')
    fileMock.onSelectFile
      .mockResolvedValueOnce([{ name: 'first.pdf', path: '/tmp/first.pdf', size: 10, type: 'document' }])
      .mockResolvedValueOnce([{ name: 'second.pdf', path: '/tmp/second.pdf', size: 10, type: 'document' }])
    fileMock.extractText.mockImplementation(async (filePath: string) =>
      filePath.includes('first') ? 'first PDF text' : 'second PDF text'
    )

    render(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))
    const translateButton = screen.getByRole('button', { name: 'translate.button.translate' })
    await waitFor(() => expect(translateButton).toBeEnabled())
    fireEvent.click(translateButton)
    await waitFor(() => expect(fileMock.extractText).toHaveBeenCalledWith('/tmp/first.pdf'))

    fireEvent.click(screen.getByRole('button', { name: 'translate.pdf.action.close' }))
    expect(MockUseCacheUtils.getCacheValue('translate.input')).toBe('')
    expect(MockUseCacheUtils.getCacheValue('translate.output')).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))
    await waitFor(() =>
      expect(screen.getByTestId('pdf-translation-view')).toHaveAttribute('data-file-path', '/tmp/second.pdf')
    )
    await waitFor(() => expect(screen.getByRole('button', { name: 'translate.button.translate' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))

    await waitFor(() => expect(fileMock.extractText).toHaveBeenCalledWith('/tmp/second.pdf'))
    expect(fileMock.extractText).toHaveBeenCalledTimes(2)
  })

  it('blocks a disabled Decisions default until the user selects an available model', async () => {
    const staleId = 'openrouter::typesafe/jev-1.13'
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': staleId,
      'feature.translate.page.target_language': 'zh-cn'
    })
    const { rerender } = render(<TranslatePage />)
    const input = screen.getByLabelText('translate.input.placeholder')
    fireEvent.change(input, { target: { value: 'Hello' } })
    rerender(<TranslatePage />)

    const button = screen.getByRole('button', { name: 'translate.button.translate' })
    expect(screen.getByRole('button', { name: 'translate.settings.model_placeholder' })).toBeInTheDocument()
    expect(button).toBeDisabled()
    await userEvent.hover(button)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('translate.settings.model_placeholder')
    fireEvent.click(button)
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true })
    expect(toast.warning).toHaveBeenCalledWith('translate.settings.model_placeholder')
    expect(translateCoreMock.translateText).not.toHaveBeenCalled()
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.translate.model_id')).toBe(staleId)

    translateCoreMock.translateText.mockImplementationOnce(async (_text, _target, onResponse) => {
      onResponse('你好', true)
      return '你好'
    })
    await act(async () => modelSelectorMock.mock.calls.at(-1)?.[0].onSelect(mini.id))
    rerender(<TranslatePage />)
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.translate.model_id')).toBe(mini.id)
    const ready = screen.getByRole('button', { name: 'translate.button.translate' })
    expect(ready).toBeEnabled()
    fireEvent.click(ready)
    await waitFor(() => expect(screen.getByTestId('translate-output-content')).toHaveTextContent('你好'))
    expect(translateCoreMock.translateText).toHaveBeenCalledWith(
      'Hello',
      'zh-cn',
      expect.any(Function),
      expect.any(AbortSignal)
    )
  })

  it.each(['openai::non-chat', 'disabled::chat', 'cli::chat'])('blocks unavailable model %s', (id) => {
    MockUsePreferenceUtils.setPreferenceValue('feature.translate.model_id', id)
    MockUseCacheUtils.setCacheValue('translate.input', 'Hello')
    render(<TranslatePage />)
    expect(screen.getByRole('button', { name: 'translate.button.translate' })).toBeDisabled()
    fireEvent.keyDown(screen.getByLabelText('translate.input.placeholder'), { key: 'Enter', ctrlKey: true })
    expect(translateCoreMock.translateText).not.toHaveBeenCalled()
  })

  it('allows translation with Qwen MT', async () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.translate.model_id', qwen.id)
    MockUseCacheUtils.setCacheValue('translate.input', 'Hello')
    render(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))
    await waitFor(() => expect(translateCoreMock.translateText).toHaveBeenCalledTimes(1))
  })

  it('blocks PDF text extraction for a disabled default when BabelDOC is missing', async () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.translate.model_id', 'openrouter::typesafe/jev-1.13')
    binaryMock.snapshots = {}
    fileMock.getFileExtension.mockReturnValue('.pdf')
    fileMock.onSelectFile.mockResolvedValue([{ name: 'input.pdf', path: '/tmp/input.pdf', size: 10, type: 'document' }])

    render(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))
    await waitFor(() => expect(screen.getByTestId('babeldoc-availability')).toHaveTextContent('missing'))
    const button = screen.getByRole('button', { name: 'translate.button.translate' })
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(fileMock.extractText).not.toHaveBeenCalled()
    expect(translateCoreMock.translateText).not.toHaveBeenCalled()
  })

  it('previews a selected PDF but keeps translation disabled until a model is selected', async () => {
    fileMock.getFileExtension.mockReturnValue('.pdf')
    fileMock.onSelectFile.mockResolvedValue([{ name: 'input.pdf', path: '/tmp/input.pdf', size: 10, type: 'document' }])

    render(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    await waitFor(() => expect(screen.getByTestId('pdf-translation-view')).toBeInTheDocument())
    expect(pdfViewMock).toHaveBeenCalledWith(expect.objectContaining({ modelId: undefined }))
    expect(screen.getByRole('button', { name: 'translate.button.translate' })).toBeDisabled()
  })

  it('uses explicit language controls and requires a concrete target in PDF mode', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.bidirectional_enabled': true,
      'feature.translate.page.target_language': 'unknown'
    })
    fileMock.getFileExtension.mockReturnValue('.pdf')
    fileMock.onSelectFile.mockResolvedValue([{ name: 'input.pdf', path: '/tmp/input.pdf', size: 10, type: 'document' }])

    render(<TranslatePage />)
    expect(screen.queryByRole('button', { name: 'translate.source_language' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'translate.target_language' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    await waitFor(() => expect(screen.getByTestId('pdf-translation-view')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'translate.source_language' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'translate.target_language' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'translate.button.translate' })).toBeDisabled()
    expect(pdfHandleMock.start).not.toHaveBeenCalled()
  })

  it('keeps a saved Cloud model for text but blocks picking and starting it for a gateway PDF', async () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.translate.model_id', closedCloud.id)
    fileMock.getFileExtension.mockReturnValue('.pdf')
    fileMock.onSelectFile.mockResolvedValue([{ name: 'input.pdf', path: '/tmp/input.pdf', size: 10, type: 'document' }])
    render(<TranslatePage />)
    const filter = () => modelSelectorMock.mock.calls.at(-1)?.[0].filter
    expect(filter()(closedCloud)).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))
    await screen.findByTestId('pdf-translation-view')
    expect(filter()(closedCloud)).toBe(false)
    expect(filter()(mockModel)).toBe(true)
    expect(screen.getByRole('button', { name: 'translate.button.translate' })).toBeDisabled()
  })

  it('filters models that the API gateway cannot route while translating PDFs', async () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.translate.model_id', 'openai::gpt-4.1')
    fileMock.getFileExtension.mockReturnValue('.pdf')
    fileMock.onSelectFile.mockResolvedValue([{ name: 'input.pdf', path: '/tmp/input.pdf', size: 10, type: 'document' }])

    render(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    await waitFor(() => expect(screen.getByTestId('pdf-translation-view')).toBeInTheDocument())
    const filter = modelSelectorMock.mock.calls.at(-1)?.[0].filter as (model: {
      capabilities: string[]
      providerId: string
    }) => boolean
    expect(filter({ capabilities: [], providerId: 'corp:west' })).toBe(false)
  })

  it('shows an unavailable error when starting the OCR task fails', async () => {
    const ocrError = new Error('Default file processor for image_to_text is not configured')
    fileMock.onSelectFile.mockResolvedValue([{ path: '/tmp/image.png', size: 10, type: 'image' }])
    fileMock.startTask.mockRejectedValueOnce(ocrError)
    translateCoreMock.formatErrorMessageWithPrefix.mockImplementationOnce((_error: unknown, prefix: string) => {
      return `${prefix}: Default file processor for image_to_text is not configured`
    })

    render(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    await waitFor(() =>
      expect(translateCoreMock.formatErrorMessageWithPrefix).toHaveBeenCalledWith(ocrError, 'translate.files.error.ocr')
    )
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'translate.files.error.ocr: Default file processor for image_to_text is not configured'
      )
    )
    expect(toast.loading).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByLabelText('translate.input.placeholder')).not.toBeDisabled())
  })

  it('shows an OCR error and unlocks the page when the OCR task fails', async () => {
    fileMock.onSelectFile.mockResolvedValue([{ path: '/tmp/image.png', size: 10, type: 'image' }])

    const { rerender } = render(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    await waitFor(() => expect(screen.getByLabelText('translate.input.placeholder')).toBeDisabled())
    publishOcrTask({ ...ocrTaskFields(), status: 'failed', error: 'OCR failed' })
    rerender(<TranslatePage />)

    expect(translateCoreMock.formatErrorMessageWithPrefix).toHaveBeenCalledWith(
      expect.any(Error),
      'translate.files.error.ocr'
    )
    const formattedError = translateCoreMock.formatErrorMessageWithPrefix.mock.calls.at(-1)?.[0] as Error | undefined
    expect(formattedError?.message).toBe('OCR failed')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('translate.files.error.ocr'))
    expect(toast.closeToast).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByLabelText('translate.input.placeholder')).not.toBeDisabled())
  })

  it('surfaces an error and unlocks the page when the OCR task no longer exists', async () => {
    fileMock.onSelectFile.mockResolvedValue([{ path: '/tmp/image.png', size: 10, type: 'image' }])

    const { rerender } = render(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))

    await waitFor(() => expect(screen.getByLabelText('translate.input.placeholder')).toBeDisabled())
    expireOcrTask()
    rerender(<TranslatePage />)

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('translate.files.error.ocr'))
    const formattedError = translateCoreMock.formatErrorMessageWithPrefix.mock.calls.at(-1)?.[0] as Error | undefined
    expect(formattedError?.message).toBe('Image OCR task became unobservable')
    await waitFor(() => expect(screen.queryByTestId('translate-input-ocr-processing')).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByLabelText('translate.input.placeholder')).not.toBeDisabled())
  })

  it('starts an image_to_text task for an image dropped onto the input pane', async () => {
    dropMock.getFilesFromDropEvent.mockResolvedValue([{ path: '/tmp/x.png', size: 10, type: 'image' }])

    render(<TranslatePage />)

    fireEvent.drop(screen.getByTestId('translate-input-pane'))

    await waitFor(() =>
      expect(fileMock.startTask).toHaveBeenCalledWith({
        feature: 'image_to_text',
        file: { kind: 'path', path: '/tmp/x.png' }
      })
    )
  })

  it('rejects a dropped HEIC file without starting OCR', async () => {
    fileMock.getFileExtension.mockReturnValue('.heic')
    dropMock.getFilesFromDropEvent.mockResolvedValue([{ path: '/tmp/photo.heic', size: 10, type: 'image' }])

    render(<TranslatePage />)

    fireEvent.drop(screen.getByTestId('translate-input-pane'))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('error.heif_non_vision_unsupported'))
    expect(fileMock.startTask).not.toHaveBeenCalled()
  })

  it('rejects a pasted HEIC file without starting OCR', async () => {
    fileMock.getFileExtension.mockReturnValue('.HEIC')
    fileMock.getPathForFile.mockReturnValue('/tmp/photo.HEIC')
    fileMock.get.mockResolvedValue({ path: '/tmp/photo.HEIC', size: 10, type: 'image' })

    render(<TranslatePage />)

    fireEvent.paste(screen.getByLabelText('translate.input.placeholder'), {
      clipboardData: {
        getData: () => '',
        files: [{ name: 'photo.HEIC', type: 'image/heic' }]
      }
    })

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('error.heif_non_vision_unsupported'))
    expect(fileMock.startTask).not.toHaveBeenCalled()
  })

  it('starts an image_to_text task for a pasted image without a file path', async () => {
    fileMock.getPathForFile.mockReturnValue('')
    fileMock.createTempFile.mockResolvedValue('/tmp/pasted.png')
    fileMock.get.mockResolvedValue({ path: '/tmp/pasted.png', size: 10, type: 'image' })

    render(<TranslatePage />)

    const pastedImage = {
      name: 'pasted.png',
      type: 'image/png',
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(8))
    }
    fireEvent.paste(screen.getByLabelText('translate.input.placeholder'), {
      clipboardData: {
        getData: () => '',
        files: [pastedImage]
      }
    })

    await waitFor(() =>
      expect(fileMock.startTask).toHaveBeenCalledWith({
        feature: 'image_to_text',
        file: { kind: 'path', path: '/tmp/pasted.png' }
      })
    )
    // Pasted images have no path → temp-file fallback (createTempFile + write) runs before the task starts.
    expect(fileMock.createTempFile).toHaveBeenCalledWith('pasted.png')
    expect(fileMock.write).toHaveBeenCalled()
  })

  it('ignores empty text data when handling drops', async () => {
    dropMock.getTextFromDropEvent.mockResolvedValue('')

    render(<TranslatePage />)

    fireEvent.drop(screen.getByTestId('translate-input-pane'))

    await waitFor(() => expect(dropMock.getTextFromDropEvent).toHaveBeenCalled())
    expect(screen.getByLabelText('translate.input.placeholder')).toHaveValue('')
  })

  it('keeps translating enabled for plain-text paste without entering file-processing state', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'zh-cn'
    })

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'hello' } })
    rerender(<TranslatePage />)
    fireEvent.paste(screen.getByLabelText('translate.input.placeholder'), {
      clipboardData: {
        getData: () => 'pasted text',
        files: []
      }
    })
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))

    await waitFor(() => expect(translateCoreMock.translateText).toHaveBeenCalledTimes(1))
  })

  it('translates to the selected target without blocking on a matching stored source language', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'zh-cn',
      'feature.translate.page.target_language': 'zh-cn'
    })

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'hello' } })
    rerender(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))

    await waitFor(() =>
      expect(translateCoreMock.translateText).toHaveBeenCalledWith(
        'hello',
        'zh-cn',
        expect.any(Function),
        expect.any(AbortSignal)
      )
    )
    expect(toast.warning).not.toHaveBeenCalledWith('translate.language.same')
    await waitFor(() =>
      expect(translateCoreMock.addHistory).toHaveBeenCalledWith({
        sourceText: 'hello',
        targetText: 'translated text',
        sourceLanguage: null,
        targetLanguage: 'zh-cn'
      })
    )
  })

  it('stores single-direction history before detecting and backfills its source language', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'auto',
      'feature.translate.page.target_language': 'en-us'
    })
    translateCoreMock.addHistory.mockResolvedValueOnce({ id: 'history-1' })
    let resolveDetection!: (language: string) => void
    translateCoreMock.detectLanguage.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveDetection = resolve
      })
    )

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'hello' } })
    rerender(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))

    // The user-visible translation completes while detection is still pending.
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('translate.complete'))
    expect(translateCoreMock.addHistory).toHaveBeenCalledWith({
      sourceText: 'hello',
      targetText: 'translated text',
      sourceLanguage: null,
      targetLanguage: 'en-us'
    })
    expect(translateCoreMock.updateHistory).not.toHaveBeenCalled()
    // Backfill must not flip the page into the detecting state.
    expect(screen.getByRole('button', { name: 'translate.button.translate' })).not.toBeDisabled()

    await act(async () => resolveDetection('zh-cn'))

    await waitFor(() =>
      expect(translateCoreMock.updateHistory).toHaveBeenCalledWith('history-1', { sourceLanguage: 'zh-cn' })
    )
    expect(screen.getByRole('button', { name: 'translate.button.translate' })).not.toBeDisabled()
  })

  it.each([
    ['unknown detection', () => Promise.resolve('unknown')],
    ['failed detection', () => Promise.reject(new Error('detect failed'))]
  ])('leaves single-direction history source unset after %s', async (_caseName, detectResult) => {
    MockUsePreferenceUtils.setPreferenceValue('feature.translate.model_id', 'openai::gpt-4.1')
    translateCoreMock.addHistory.mockResolvedValueOnce({ id: 'history-1' })
    translateCoreMock.detectLanguage.mockImplementationOnce(detectResult)

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'hello' } })
    rerender(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))

    await waitFor(() => expect(translateCoreMock.detectLanguage).toHaveBeenCalledWith('hello'))
    await act(async () => {
      await Promise.resolve()
    })

    expect(translateCoreMock.updateHistory).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(loggerErrorMock).not.toHaveBeenCalled()
  })

  it('ignores a deleted history row during source-language backfill', async () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.translate.model_id', 'openai::gpt-4.1')
    translateCoreMock.addHistory.mockResolvedValueOnce({ id: 'history-deleted' })
    translateCoreMock.updateHistory.mockRejectedValueOnce(new Error('history not found'))

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'hello' } })
    rerender(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))

    await waitFor(() =>
      expect(translateCoreMock.updateHistory).toHaveBeenCalledWith('history-deleted', {
        sourceLanguage: 'en-us'
      })
    )
    await act(async () => {
      await Promise.resolve()
    })

    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'translate.button.translate' })).not.toBeDisabled()
    // The mocked hook cannot enforce its own feedback options, so assert the
    // page asks for the silent behavior the backfill relies on.
  })

  it('continues translating with the selected target when auto detection returns unknown in bidirectional mode', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'auto',
      'feature.translate.page.target_language': 'en-us',
      'feature.translate.page.bidirectional_enabled': true,
      'feature.translate.page.bidirectional_pair': ['en-us', 'zh-cn']
    })
    translateCoreMock.detectLanguage.mockResolvedValueOnce('unknown')

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'hello' } })
    rerender(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))

    await waitFor(() =>
      expect(translateCoreMock.translateText).toHaveBeenCalledWith(
        'hello',
        'en-us',
        expect.any(Function),
        expect.any(AbortSignal)
      )
    )
    expect(toast.warning).not.toHaveBeenCalledWith('translate.language.not_pair')
    await waitFor(() =>
      expect(translateCoreMock.addHistory).toHaveBeenCalledWith({
        sourceText: 'hello',
        targetText: 'translated text',
        sourceLanguage: 'unknown',
        targetLanguage: 'en-us'
      })
    )
  })

  it('detects the source language to choose the opposite bidirectional target', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'en-us',
      'feature.translate.page.bidirectional_enabled': true,
      'feature.translate.page.bidirectional_pair': ['en-us', 'zh-cn']
    })
    translateCoreMock.detectLanguage.mockResolvedValueOnce('zh-cn')

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: '你好' } })
    rerender(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))

    await waitFor(() =>
      expect(translateCoreMock.translateText).toHaveBeenCalledWith(
        '你好',
        'en-us',
        expect.any(Function),
        expect.any(AbortSignal)
      )
    )
    expect(translateCoreMock.detectLanguage).toHaveBeenCalledWith('你好')
    await waitFor(() =>
      expect(translateCoreMock.addHistory).toHaveBeenCalledWith({
        sourceText: '你好',
        targetText: 'translated text',
        sourceLanguage: 'zh-cn',
        targetLanguage: 'en-us'
      })
    )
  })

  it('swallows abort errors from translate without showing success-side effects', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'zh-cn'
    })
    const abortError = new Error('aborted')
    translateCoreMock.translateText.mockRejectedValueOnce(abortError)
    translateCoreMock.isAbortError.mockImplementationOnce((error: unknown) => error === abortError)

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'hello' } })
    rerender(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))

    await waitFor(() => expect(translateCoreMock.translateText).toHaveBeenCalledTimes(1))
    expect(toast.success).not.toHaveBeenCalled()
    expect(translateCoreMock.addHistory).not.toHaveBeenCalled()
  })

  it('shows failure toast and resets translating state when translate throws non-abort error', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'zh-cn'
    })
    const translateError = new Error('translate failed')
    translateCoreMock.translateText.mockRejectedValueOnce(translateError)
    translateCoreMock.formatErrorMessageWithPrefix.mockImplementationOnce((_error: unknown, prefix: string) => {
      return `${prefix}: reason`
    })

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'hello' } })
    rerender(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('translate.error.failed: reason'))
  })

  it('triggers translate on Cmd/Ctrl+Enter keyboard shortcut', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'zh-cn'
    })
    translateCoreMock.translateText.mockResolvedValueOnce('keyboard translated')

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'hello' } })
    rerender(<TranslatePage />)

    fireEvent.keyDown(screen.getByLabelText('translate.input.placeholder'), { key: 'Enter', ctrlKey: true })

    await waitFor(() => expect(translateCoreMock.translateText).toHaveBeenCalledTimes(1))
  })

  it('ignores duplicate translate trigger while translating is in progress', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'zh-cn'
    })
    let resolveTranslate: (value: string) => void = () => {}
    translateCoreMock.translateText.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveTranslate = resolve
      })
    )

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'hello' } })
    rerender(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'common.stop' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'common.stop' }))

    await waitFor(() => expect(translateCoreMock.translateText).toHaveBeenCalledTimes(1))
    await act(async () => {
      resolveTranslate('done')
    })
  })

  it('aborts in-flight translation on unmount', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'zh-cn'
    })
    let signal: AbortSignal | undefined
    translateCoreMock.translateText.mockImplementationOnce(
      (_text: string, _targetLanguage: string, _onResponse?: unknown, abortSignal?: AbortSignal) => {
        signal = abortSignal
        return new Promise<string>(() => {})
      }
    )

    const { rerender, unmount } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'hello' } })
    rerender(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))
    await waitFor(() => expect(signal).toBeDefined())
    unmount()

    expect(signal?.aborted).toBe(true)
  })

  it('cancels in-flight translation when stop is clicked', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'zh-cn'
    })
    let signal: AbortSignal | undefined
    translateCoreMock.translateText.mockImplementationOnce(
      (_text: string, _targetLanguage: string, _onResponse?: unknown, abortSignal?: AbortSignal) => {
        signal = abortSignal
        return new Promise<string>(() => {})
      }
    )

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'hello' } })
    rerender(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'common.stop' })).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'common.stop' }))

    expect(signal?.aborted).toBe(true)
    expect(toast.info).toHaveBeenCalledWith('translate.info.aborted')
  })

  it('ignores dropped and pasted files while translation is running', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'zh-cn'
    })
    let resolveTranslate: (value: string) => void = () => {}
    translateCoreMock.translateText.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveTranslate = resolve
      })
    )
    dropMock.getFilesFromDropEvent.mockResolvedValue([{ path: '/tmp/replacement.png', size: 10, type: 'image' }])

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'hello' } })
    rerender(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'common.stop' })).toBeInTheDocument())

    fireEvent.drop(screen.getByTestId('translate-input-pane'))
    fireEvent.paste(screen.getByLabelText('translate.input.placeholder'), {
      clipboardData: {
        getData: () => '',
        files: [{ name: 'replacement.png', type: 'image/png' }]
      }
    })

    expect(dropMock.getTextFromDropEvent).not.toHaveBeenCalled()
    expect(dropMock.getFilesFromDropEvent).not.toHaveBeenCalled()
    expect(fileMock.getPathForFile).not.toHaveBeenCalled()

    await act(async () => {
      resolveTranslate('done')
    })
  })

  it('keeps streamed translation text when stop is clicked', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'zh-cn',
      'feature.translate.page.auto_copy': true
    })
    const abortError = new Error('aborted')
    let signal: AbortSignal | undefined
    translateCoreMock.translateText.mockImplementationOnce(
      (
        _text: string,
        _targetLanguage: string,
        onResponse?: (text: string, isComplete: boolean) => void,
        abortSignal?: AbortSignal
      ) => {
        signal = abortSignal
        onResponse?.('partial text', false)

        return new Promise<string>((_resolve, reject) => {
          abortSignal?.addEventListener('abort', () => reject(abortError), { once: true })
        })
      }
    )
    translateCoreMock.isAbortError.mockImplementation((error: unknown) => error === abortError)

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'hello' } })
    rerender(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))

    await waitFor(() => expect(screen.getByTestId('translate-output-content')).toHaveTextContent('partial text'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'common.stop' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'common.stop' }))

    expect(signal?.aborted).toBe(true)
    await waitFor(() => expect(screen.getByTestId('translate-output-content')).toHaveTextContent('partial text'))
    expect(MockUseCacheUtils.getCacheValue('translate.output')).toBe('partial text')
    expect(toast.info).toHaveBeenCalledWith('translate.info.aborted')
    expect(toast.success).not.toHaveBeenCalled()
    expect(translateCoreMock.addHistory).not.toHaveBeenCalled()
    expect(translateCoreMock.setTimeoutTimer).not.toHaveBeenCalledWith('auto-copy', expect.any(Function), 100)
  })

  it('schedules auto-copy after successful translation when auto-copy is enabled', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'zh-cn',
      'feature.translate.page.auto_copy': true
    })

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'hello' } })
    rerender(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))

    await waitFor(() =>
      expect(translateCoreMock.addHistory).toHaveBeenCalledWith({
        sourceText: 'hello',
        targetText: 'translated text',
        sourceLanguage: null,
        targetLanguage: 'en-us'
      })
    )
    expect(toast.success).toHaveBeenCalledWith('translate.complete')

    const autoCopyCallback = translateCoreMock.setTimeoutTimer.mock.calls[0]?.[1] as (() => Promise<void>) | undefined
    expect(autoCopyCallback).toBeTypeOf('function')
    await act(async () => {
      await autoCopyCallback?.()
    })

    expect(clipboardWriteTextMock).toHaveBeenCalledWith('translated text')
  })

  it('shows the copied feedback on the input pane rather than the output pane', async () => {
    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'hello' } })
    rerender(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'input.copy' }))

    await waitFor(() => expect(screen.getByTestId('translate-input-copied')).toHaveTextContent('true'))
    expect(clipboardWriteTextMock).toHaveBeenCalledWith('hello')
    expect(screen.getByTestId('translate-output-copied')).toHaveTextContent('false')
  })

  it('keeps the current target language when reusing history with a null target language', async () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.translate.page.target_language', 'ja-jp')

    render(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'translate.history.title' }))
    fireEvent.click(screen.getByRole('button', { name: 'reuse-null-target-history' }))

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.translate.page.target_language')).toBe('ja-jp')
    })
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.translate.page.source_language')).toBe('auto')
    expect(MockUseCacheUtils.getCacheValue('translate.input')).toBe('hello')
    expect(MockUseCacheUtils.getCacheValue('translate.output')).toBe('你好')
  })

  it('does not reset the shared source preference when text history has no source language', async () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.translate.page.source_language', 'zh-cn')

    render(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'translate.history.title' }))
    fireEvent.click(screen.getByRole('button', { name: 'reuse-null-target-history' }))

    expect(MockUsePreferenceUtils.getPreferenceValue('feature.translate.page.source_language')).toBe('zh-cn')
  })

  it('falls back to a concrete target language when reusing history with a null target and current unknown target', async () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.translate.page.target_language', 'unknown')

    render(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'translate.history.title' }))
    fireEvent.click(screen.getByRole('button', { name: 'reuse-null-target-history' }))

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.translate.page.target_language')).toBe('en-us')
    })
  })

  it('cancels the in-flight translation when reusing text history so its output cannot overwrite the restored entry', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'zh-cn'
    })
    const abortError = new Error('aborted')
    let signal: AbortSignal | undefined
    let emit: ((text: string, isComplete: boolean) => void) | undefined
    translateCoreMock.translateText.mockImplementationOnce(
      (
        _text: string,
        _targetLanguage: string,
        onResponse?: (text: string, isComplete: boolean) => void,
        abortSignal?: AbortSignal
      ) => {
        signal = abortSignal
        emit = onResponse
        onResponse?.('partial text', false)

        return new Promise<string>((_resolve, reject) => {
          abortSignal?.addEventListener('abort', () => reject(abortError), { once: true })
        })
      }
    )
    translateCoreMock.isAbortError.mockImplementation((error: unknown) => error === abortError)

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'source A' } })
    rerender(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))
    await waitFor(() => expect(screen.getByTestId('translate-output-content')).toHaveTextContent('partial text'))

    fireEvent.click(screen.getByRole('button', { name: 'translate.history.title' }))
    fireEvent.click(screen.getByRole('button', { name: 'reuse-null-target-history' }))

    expect(signal?.aborted).toBe(true)
    await waitFor(() => expect(screen.getByRole('button', { name: 'translate.button.translate' })).toBeInTheDocument())
    expect(MockUseCacheUtils.getCacheValue('translate.input')).toBe('hello')
    expect(MockUseCacheUtils.getCacheValue('translate.output')).toBe('你好')
    act(() => smoothStreamMock.replay())
    expect(MockUseCacheUtils.getCacheValue('translate.output')).toBe('你好')

    await act(async () => {
      emit?.('partial text continued', false)
    })
    expect(MockUseCacheUtils.getCacheValue('translate.output')).toBe('你好')
    expect(toast.success).not.toHaveBeenCalled()
    expect(translateCoreMock.addHistory).not.toHaveBeenCalled()
  })

  it('drops a pending bidirectional detection when text history is reused so the old text cannot translate over the restored entry', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'en-us',
      'feature.translate.page.bidirectional_enabled': true,
      'feature.translate.page.bidirectional_pair': ['en-us', 'zh-cn']
    })
    let resolveDetection!: (language: string) => void
    translateCoreMock.detectLanguage.mockReturnValue(
      new Promise((resolve) => {
        resolveDetection = resolve
      })
    )

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'source A' } })
    rerender(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))
    await waitFor(() => expect(translateCoreMock.detectLanguage).toHaveBeenCalledWith('source A'))

    fireEvent.click(screen.getByRole('button', { name: 'translate.history.title' }))
    fireEvent.click(screen.getByRole('button', { name: 'reuse-null-target-history' }))
    await act(async () => resolveDetection('zh-cn'))

    expect(translateCoreMock.translateText).not.toHaveBeenCalled()
    expect(MockUseCacheUtils.getCacheValue('translate.input')).toBe('hello')
    expect(MockUseCacheUtils.getCacheValue('translate.output')).toBe('你好')
    expect(MockUseCacheUtils.getCacheValue('translate.detecting')).toBe(false)
    await waitFor(() => expect(screen.getByRole('button', { name: 'translate.button.translate' })).toBeInTheDocument())
  })

  it('clears queued text when opening PDF history and keeps it cleared after closing the PDF', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'zh-cn'
    })
    const abortError = new Error('aborted')
    let signal: AbortSignal | undefined
    let emit: ((text: string, isComplete: boolean) => void) | undefined
    translateCoreMock.translateText.mockImplementationOnce(
      (
        _text: string,
        _targetLanguage: string,
        onResponse?: (text: string, isComplete: boolean) => void,
        abortSignal?: AbortSignal
      ) => {
        signal = abortSignal
        emit = onResponse
        onResponse?.('partial text', false)

        return new Promise<string>((_resolve, reject) => {
          abortSignal?.addEventListener('abort', () => reject(abortError), { once: true })
        })
      }
    )
    translateCoreMock.isAbortError.mockImplementation((error: unknown) => error === abortError)

    const { rerender } = render(<TranslatePage />)
    await user.type(screen.getByLabelText('translate.input.placeholder'), 'source A')
    rerender(<TranslatePage />)
    await user.click(screen.getByRole('button', { name: 'translate.button.translate' }))
    await waitFor(() => expect(screen.getByTestId('translate-output-content')).toHaveTextContent('partial text'))

    await user.click(screen.getByRole('button', { name: 'translate.history.title' }))
    await user.click(screen.getByRole('button', { name: 'reuse-pdf-history' }))

    expect(signal?.aborted).toBe(true)
    await screen.findByRole('button', { name: 'translate.pdf.action.close' })
    expect(MockUseCacheUtils.getCacheValue('translate.output')).toBe('')
    act(() => smoothStreamMock.replay())
    expect(MockUseCacheUtils.getCacheValue('translate.output')).toBe('')

    await user.click(screen.getByRole('button', { name: 'translate.pdf.action.close' }))
    await act(async () => {
      emit?.('partial text continued', false)
      smoothStreamMock.replay()
    })
    expect(screen.getByTestId('translate-output-content')).toBeEmptyDOMElement()
    expect(MockUseCacheUtils.getCacheValue('translate.output')).toBe('')
    expect(toast.success).not.toHaveBeenCalled()
    expect(translateCoreMock.addHistory).not.toHaveBeenCalled()
  })

  it('keeps the output cleared after emptying the input while a stopped stream is still draining', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.translate.model_id': 'openai::gpt-4.1',
      'feature.translate.page.source_language': 'zh-cn'
    })
    const abortError = new Error('aborted')
    translateCoreMock.translateText.mockImplementationOnce(
      (
        _text: string,
        _targetLanguage: string,
        onResponse?: (text: string, isComplete: boolean) => void,
        abortSignal?: AbortSignal
      ) => {
        onResponse?.('partial text', false)
        return new Promise<string>((_resolve, reject) => {
          abortSignal?.addEventListener('abort', () => reject(abortError), { once: true })
        })
      }
    )
    translateCoreMock.isAbortError.mockImplementation((error: unknown) => error === abortError)

    const { rerender } = render(<TranslatePage />)
    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: 'hello' } })
    rerender(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.button.translate' }))
    await waitFor(() => expect(screen.getByTestId('translate-output-content')).toHaveTextContent('partial text'))
    fireEvent.click(screen.getByRole('button', { name: 'common.stop' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'translate.button.translate' })).toBeInTheDocument())

    fireEvent.change(screen.getByLabelText('translate.input.placeholder'), { target: { value: '' } })
    expect(MockUseCacheUtils.getCacheValue('translate.output')).toBe('')
    act(() => smoothStreamMock.replay())
    expect(MockUseCacheUtils.getCacheValue('translate.output')).toBe('')
  })

  it('restores the side-by-side preview when reusing a PDF history entry', async () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.translate.page.source_language', 'zh-cn')

    render(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'translate.history.title' }))
    fireEvent.click(screen.getByRole('button', { name: 'reuse-pdf-history' }))

    const view = await screen.findByTestId('pdf-translation-view')
    expect(view).toHaveAttribute('data-file-path', '/tmp/paper.pdf')
    expect(view).toHaveAttribute('data-restored-output', '/tmp/files/entry-target.pdf')
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.translate.page.source_language')).toBe('auto')
    })
    // A PDF row's texts are file names — they must not land in the text panes.
    expect(MockUseCacheUtils.getCacheValue('translate.input')).not.toBe('paper.pdf')
  })

  it('reports a PDF history entry whose files are gone instead of opening an empty preview', async () => {
    historyFilesMock.files = { source: null, target: null }

    render(<TranslatePage />)

    fireEvent.click(screen.getByRole('button', { name: 'translate.history.title' }))
    fireEvent.click(screen.getByRole('button', { name: 'reuse-pdf-history' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('translate.history.file.unavailable'))
    expect(screen.queryByTestId('pdf-translation-view')).toBeNull()
  })

  it('keeps the current PDF open when a history entry is only partially available', async () => {
    fileMock.getFileExtension.mockReturnValue('.pdf')
    fileMock.onSelectFile.mockResolvedValue([
      { name: 'current.pdf', path: '/tmp/current.pdf', size: 10, type: 'document' }
    ])
    historyFilesMock.files = {
      source: null,
      target: { entryId: 'entry-target', path: '/tmp/files/entry-target.pdf' as AbsoluteFilePath }
    }

    render(<TranslatePage />)
    fireEvent.click(screen.getByRole('button', { name: 'translate.files.upload' }))
    await waitFor(() =>
      expect(screen.getByTestId('pdf-translation-view')).toHaveAttribute('data-file-path', '/tmp/current.pdf')
    )

    fireEvent.click(screen.getByRole('button', { name: 'translate.history.title' }))
    fireEvent.click(screen.getByRole('button', { name: 'reuse-pdf-history' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('translate.history.file.unavailable'))
    expect(screen.getByTestId('pdf-translation-view')).toHaveAttribute('data-file-path', '/tmp/current.pdf')
  })

  it('keeps history and settings drawers mutually exclusive and exposes open state through aria-pressed', () => {
    render(<TranslatePage />)
    const historyButton = screen.getByRole('button', { name: 'translate.history.title' })
    const settingsButton = screen.getByRole('button', { name: 'translate.settings.title' })

    expect(historyButton).toHaveAttribute('aria-pressed', 'false')
    expect(settingsButton).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByTestId('translate-history-open')).toBeNull()
    expect(screen.queryByTestId('translate-settings-open')).toBeNull()

    fireEvent.click(historyButton)
    expect(historyButton).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('translate-history-open')).toBeInTheDocument()

    fireEvent.click(settingsButton)
    expect(settingsButton).toHaveAttribute('aria-pressed', 'true')
    expect(historyButton).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByTestId('translate-history-open')).toBeNull()
    expect(screen.getByTestId('translate-settings-open')).toBeInTheDocument()

    fireEvent.click(historyButton)
    expect(historyButton).toHaveAttribute('aria-pressed', 'true')
    expect(settingsButton).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByTestId('translate-history-open')).toBeInTheDocument()
    expect(screen.queryByTestId('translate-settings-open')).toBeNull()

    fireEvent.click(historyButton)
    expect(historyButton).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByTestId('translate-history-open')).toBeNull()
  })
})
