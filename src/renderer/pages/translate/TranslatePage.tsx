import { isEmpty } from 'es-toolkit/compat'
import { CirclePause, History, Languages, LoaderCircle, SlidersHorizontal } from 'lucide-react'
import type { ClipboardEvent, Dispatch, DragEvent, FC, RefObject, SetStateAction } from 'react'
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Avatar, AvatarFallback, Button, Tooltip } from '@cherrystudio/ui'
import { useCache } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { CherryCloudModelSelector as ModelSelector } from '@renderer/components/cherryCloud/CherryCloudModelSelector'
import { useModelLogo } from '@renderer/components/icons/useModelLogo'
import { type ModelSelectorFilter } from '@renderer/components/ModelSelector'
import { ModelSpeedControl } from '@renderer/components/ModelSpeedControl'
import { Navbar } from '@renderer/components/Navbar'
import TranslateSettings from '@renderer/components/translate/TranslateSettings'
import { useTranslateReasoningEffort } from '@renderer/components/translate/useTranslateReasoningEffort'
import { workspaceToolClassName } from '@renderer/components/workspaceLayoutStyles'
import { detectLanguageOrUnknown, useDetectLang, useTranslate, useTranslateHistory } from '@renderer/hooks/translate'
import { useCherryCloudModelAvailability } from '@renderer/hooks/useCherryCloudModelAvailability'
import { useDrag } from '@renderer/hooks/useDrag'
import { useFileProcessingTask } from '@renderer/hooks/useFileProcessingTask'
import { useFiles } from '@renderer/hooks/useFiles'
import { useModels } from '@renderer/hooks/useModel'
import { useNotesSettings } from '@renderer/hooks/useNotesSettings'
import { useProviders } from '@renderer/hooks/useProvider'
import { useSmoothStream } from '@renderer/hooks/useSmoothStream'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import { useTimer } from '@renderer/hooks/useTimer'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { exportContentToNotes } from '@renderer/services/ExportService'
import { toast } from '@renderer/services/toast'
import { type FileMetadata, isImageFileMetadata } from '@renderer/types/file'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { getFileExtension, getFileMetadataByPath, isTextFile, readTextFile } from '@renderer/utils/file'
import { getFilesFromDropEvent, getTextFromDropEvent } from '@renderer/utils/input'
import {
  createInputScrollHandler,
  createOutputScrollHandler,
  determineTargetLanguage,
  UNKNOWN_LANG_CODE
} from '@renderer/utils/translate'
import type { TranslateLangCode } from '@shared/data/preference/preferenceTypes'
import {
  BABELDOC_MINIMUM_VERSION,
  BABELDOC_TOOL_NAME,
  getBabelDocInstallationStatus
} from '@shared/data/presets/binaryTools'
import { BUILTIN_LANGUAGE } from '@shared/data/presets/translateLanguages'
import type { FileProcessingTaskId } from '@shared/data/types/fileProcessing'
import { isUniqueModelId, type Model as SelectorModel, type UniqueModelId } from '@shared/data/types/model'
import type { TranslateHistory } from '@shared/data/types/translate'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { MB } from '@shared/utils/constants'
import { createFilePathHandle } from '@shared/utils/file'
import { documentExts, imageExts, textExts } from '@shared/utils/file'
import { isGatewayRoutableModel, isNonChatModel } from '@shared/utils/model'
import { isAgentOnlyProvider } from '@shared/utils/provider'
import { clampSurrogateBoundary } from '@shared/utils/text'

import TranslateHistoryList from './components/TranslateHistory'
import TranslateInputPane from './components/TranslateInputPane'
import TranslateLanguageBar from './components/TranslateLanguageBar'
import TranslateOutputPane from './components/TranslateOutputPane'
import type {
  BabelDocAvailability,
  PdfTranslationFile,
  PdfTranslationHandle,
  PdfTranslationOutput,
  PdfTranslationStatus
} from './pdf/PdfTranslationView'
import type { TranslationFiles } from './translationFiles'

const PdfTranslationView = lazy(() => import('./pdf/PdfTranslationView'))

const logger = loggerService.withContext('TranslatePage')
const PRIORITIZED_PROVIDER_IDS = ['cherryai', 'openai', 'anthropic', 'google', 'gemini', 'openrouter']
const TRANSLATION_RESULT_TITLE_MAX_LENGTH = 80
const useBabelDoc = (enabled: boolean) => {
  const { t } = useTranslation()
  const [availability, setAvailability] = useState<BabelDocAvailability>('checking')
  const [installing, setInstalling] = useState(false)
  const [availabilityRevision, setAvailabilityRevision] = useState(0)

  useEffect(() => {
    if (!enabled) return

    let cancelled = false
    setAvailability('checking')
    void ipcApi
      .request('binary.get_tool_snapshots', [BABELDOC_TOOL_NAME])
      .then((snapshots) => {
        if (!cancelled) setAvailability(getBabelDocInstallationStatus(snapshots[BABELDOC_TOOL_NAME]))
      })
      .catch((error) => {
        if (cancelled) return
        logger.error('Failed to get BabelDOC installation state', error as Error)
        setAvailability('missing')
      })

    return () => {
      cancelled = true
    }
  }, [availabilityRevision, enabled])

  useIpcOn('binary.availability_changed', () => {
    if (enabled) setAvailabilityRevision((revision) => revision + 1)
  })

  const install = useCallback(async () => {
    if (installing) return
    setInstalling(true)
    try {
      // A fresh install asks for the exact version too, not `@latest`: that
      // resolves against whichever PyPI mirror answers, and a lagging mirror
      // hands back a build Cherry's progress parser predates — which the next
      // availability check flags as outdated, costing a second full download.
      await ipcApi.request('binary.install_tool', {
        name: BABELDOC_TOOL_NAME,
        targetVersion: BABELDOC_MINIMUM_VERSION
      })
      setAvailability('available')
    } catch (error) {
      logger.error('Failed to install BabelDOC', error as Error)
      setAvailability((current) => (current === 'checking' ? 'missing' : current))
      toast.error(formatErrorMessageWithPrefix(error, t('settings.dependencies.installError')))
    } finally {
      setInstalling(false)
    }
  }, [installing, t])

  const refresh = useCallback(() => setAvailabilityRevision((revision) => revision + 1), [])

  return { availability, installing, install, refresh }
}

const getModelInitial = (model: SelectorModel) => model.name.trim().charAt(0) || 'M'

const getTitleFromTranslationResult = (translationResult: string) => {
  const firstLine = translationResult.trim().split(/\r?\n/, 1)[0]
  return firstLine.slice(0, clampSurrogateBoundary(firstLine, TRANSLATION_RESULT_TITLE_MAX_LENGTH))
}

/**
 * Observes a single image OCR task and reports its terminal result.
 * Mounted only while the translate page tracks an active task.
 */
const OcrTaskWatcher: FC<{
  taskId: FileProcessingTaskId
  onCompleted: (text: string) => void
  onSettled: () => void
}> = ({ taskId, onCompleted, onSettled }) => {
  const { t } = useTranslation()
  const { task, isSettled, isLoading, error } = useFileProcessingTask(taskId)
  const handledRef = useRef(false)

  useEffect(() => {
    if (handledRef.current) return

    const normalizeError = (error: unknown, fallbackMessage: string) => {
      if (error instanceof Error) return error
      if (error && typeof error === 'object' && 'message' in error) {
        const message = (error as { message?: unknown }).message
        if (typeof message === 'string' && message) return new Error(message)
      }
      return new Error(fallbackMessage)
    }

    const rejectTask = (error: unknown, fallbackMessage: string) => {
      const normalizedError = normalizeError(error, fallbackMessage)
      const prefix = t('translate.files.error.ocr')
      toast.error(formatErrorMessageWithPrefix(normalizedError, prefix))
    }

    // Task became unobservable (garbage-collected / read failure): surface it once
    // and unlock the input pane instead of spinning behind the overlay forever.
    if (error || (!isLoading && !task)) {
      handledRef.current = true
      const failure = error ?? new Error('Image OCR task became unobservable')
      logger.error('Failed to observe OCR task.', failure, { taskId })
      rejectTask(failure, failure.message)
      onSettled()
      return
    }

    if (!isSettled || !task) return
    handledRef.current = true

    if (task.status === 'completed') {
      if (task.artifact.kind === 'text') {
        onCompleted(task.artifact.text)
        toast.success(t('translate.files.ocr_completed'))
      } else {
        logger.warn('Image OCR task completed without a text artifact.', { taskId })
        rejectTask(null, 'Image OCR completed without a text artifact')
      }
    } else if (task.status === 'failed' || task.status === 'cancelled') {
      rejectTask({ message: task.error }, 'Image OCR failed')
    }

    onSettled()
  }, [isSettled, isLoading, task, error, taskId, onCompleted, onSettled, t])

  return null
}

interface TranslatePageActionsDeps {
  addHistory: ReturnType<typeof useTranslateHistory>['add']
  autoCopy: boolean
  babelDocAvailability: BabelDocAvailability
  babelDocInstalling: boolean
  bidirectionalPair: [TranslateLangCode, TranslateLangCode]
  cancel: ReturnType<typeof useTranslate>['cancel']
  clearFiles: ReturnType<typeof useFiles>['clearFiles']
  detectLanguage: ReturnType<typeof useDetectLang>
  displayPending: boolean
  isBidirectional: boolean
  isDetecting: boolean
  isOcrRunning: boolean
  isProcessing: boolean
  isSelectedPdfModelRoutable: boolean
  isTranslating: boolean
  isTranslationRunning: boolean
  notesPath: string
  onSelectFile: ReturnType<typeof useFiles>['onSelectFile']
  pdfFile: PdfTranslationFile | null
  pdfHandleRef: RefObject<PdfTranslationHandle | null>
  pdfStatus: PdfTranslationStatus
  pdfTextCacheRef: RefObject<{ filePath: string; text: string } | null>
  pdfTextFallbackActive: boolean
  pdfTextFallbackStartedRef: RefObject<boolean>
  pdfTextRequestIdRef: RefObject<number>
  prePdfOutputRef: RefObject<string | null>
  receivedOutput: RefObject<string>
  resetOutputStream: ReturnType<typeof useSmoothStream>['reset']
  runTranslate: ReturnType<typeof useTranslate>['translate']
  selectedModel: SelectorModel | undefined
  selecting: boolean
  setCachedOutput: (value: string) => void
  setDetectedLanguage: Dispatch<SetStateAction<TranslateLangCode | null>>
  setHistoryOpen: Dispatch<SetStateAction<boolean>>
  setInputCopied: (value: boolean) => void
  setIsDetecting: (value: boolean) => void
  setIsPdfTextExtracting: Dispatch<SetStateAction<boolean>>
  setIsProcessing: Dispatch<SetStateAction<boolean>>
  setOcrTaskId: Dispatch<SetStateAction<FileProcessingTaskId | null>>
  setOutputCopied: (value: boolean) => void
  setOutputRevision: Dispatch<SetStateAction<number>>
  setPdfFile: Dispatch<SetStateAction<PdfTranslationFile | null>>
  setPdfHandleReady: Dispatch<SetStateAction<boolean>>
  setPdfStatus: Dispatch<SetStateAction<PdfTranslationStatus>>
  setPdfTextFallbackActive: Dispatch<SetStateAction<boolean>>
  setPdfTextOcrRequired: Dispatch<SetStateAction<boolean>>
  setRestoredPdf: Dispatch<SetStateAction<{ output: PdfTranslationOutput; key: string } | null>>
  setSourceLanguage: (value: TranslateLangCode | 'auto') => Promise<void>
  setTargetLanguage: (value: TranslateLangCode) => Promise<void>
  setTimeoutTimer: ReturnType<typeof useTimer>['setTimeoutTimer']
  setTranslateInput: (value: string | ((prev: string) => string)) => void
  setTranslateModelId: (value: UniqueModelId | null) => Promise<void>
  sourceLanguage: TranslateLangCode | 'auto'
  t: (key: string, options?: Record<string, unknown>) => string
  targetLanguage: TranslateLangCode
  textRequestIdRef: RefObject<number>
  translateInput: string
  updateHistory: ReturnType<typeof useTranslateHistory>['update']
}

function createTranslatePageActions(depsRef: { current: TranslatePageActionsDeps }) {
  const smoothReset = (text = '') => {
    const { receivedOutput, resetOutputStream, setCachedOutput, setOutputRevision } = depsRef.current
    setOutputRevision((revision) => revision + 1)
    receivedOutput.current = text
    setCachedOutput(text)
    resetOutputStream(text)
  }

  const resetPdfMode = () => {
    const {
      cancel,
      isTranslating,
      pdfHandleRef,
      pdfTextCacheRef,
      pdfTextFallbackActive,
      pdfTextFallbackStartedRef,
      pdfTextRequestIdRef,
      prePdfOutputRef,
      setIsPdfTextExtracting,
      setIsProcessing,
      setPdfFile,
      setPdfHandleReady,
      setPdfStatus,
      setPdfTextFallbackActive,
      setPdfTextOcrRequired,
      setRestoredPdf
    } = depsRef.current
    pdfTextRequestIdRef.current += 1
    pdfHandleRef.current = null
    pdfTextCacheRef.current = null
    if (pdfTextFallbackActive && isTranslating) cancel()
    if (pdfTextFallbackStartedRef.current) smoothReset(prePdfOutputRef.current ?? '')
    pdfTextFallbackStartedRef.current = false
    prePdfOutputRef.current = null
    setPdfHandleReady(false)
    setPdfStatus({ phase: 'idle', running: false })
    setPdfTextFallbackActive(false)
    setPdfTextOcrRequired(false)
    setIsPdfTextExtracting(false)
    setIsProcessing(false)
    setPdfFile(null)
    setRestoredPdf(null)
  }

  const safePersist = async (persistPromise: Promise<unknown>, actionName: string) => {
    try {
      await persistPromise
    } catch (error) {
      logger.error(`Failed to persist ${actionName}`, error as Error)
      toast.error(depsRef.current.t('common.save_failed'))
    }
  }

  const appendTranslateInput = (text: string) => {
    if (isEmpty(text)) return
    // Functional update resolves against the latest stored value, so a prior
    // synchronous setTranslateInput(value) is reflected here without a ref.
    depsRef.current.setTranslateInput((prev) => prev + text)
  }

  const handleInputChange = (value: string) => {
    depsRef.current.setTranslateInput(value)
    if (isEmpty(value)) {
      smoothReset('')
    }
  }

  const onCopyInput = async () => {
    const { setInputCopied, t, translateInput } = depsRef.current
    if (!translateInput) return
    try {
      await navigator.clipboard.writeText(translateInput)
      setInputCopied(true)
    } catch (error) {
      logger.error('Failed to copy source text:', error as Error)
      toast.error(t('common.copy_failed'))
    }
  }

  const onCopyOutput = async () => {
    const { receivedOutput, setOutputCopied, t } = depsRef.current
    try {
      await navigator.clipboard.writeText(receivedOutput.current)
      setOutputCopied(true)
    } catch (error) {
      logger.error('Failed to copy text to clipboard:', error as Error)
      toast.error(t('common.copy_failed'))
    }
  }

  const onExportOutputToNotes = () => {
    const { displayPending, isTranslating, notesPath, receivedOutput } = depsRef.current
    if (isTranslating || displayPending) return
    const translationResult = receivedOutput.current.trim()
    if (!translationResult) return

    void exportContentToNotes(getTitleFromTranslationResult(translationResult), translationResult, notesPath).catch(
      (error) => {
        logger.error('Failed to export output to notes:', error as Error)
      }
    )
  }

  const translate = async (
    rawText: string,
    actualSourceLanguage: TranslateLangCode | null,
    actualTargetLanguage: TranslateLangCode
  ): Promise<TranslateHistory | undefined> => {
    const { addHistory, autoCopy, isTranslating, runTranslate, setOutputCopied, setTimeoutTimer, t } = depsRef.current
    if (isTranslating) return

    smoothReset('')
    const translated = await runTranslate(rawText, actualTargetLanguage)
    if (!translated) {
      return
    }
    toast.success(t('translate.complete'))

    if (autoCopy) {
      setTimeoutTimer(
        'auto-copy',
        async () => {
          try {
            await navigator.clipboard.writeText(translated)
            setOutputCopied(true)
          } catch (error) {
            logger.error('Failed to auto copy translated text', error as Error)
            toast.error(t('translate.error.auto_copy_failed'))
          }
        },
        100
      )
    }

    return addHistory({
      sourceText: rawText,
      targetText: translated,
      sourceLanguage: actualSourceLanguage,
      targetLanguage: actualTargetLanguage
    })
  }

  // Off the translation critical path: a failed detection or patch just leaves
  // the stored source language unset, so every outcome stays silent.
  //
  // Backfills for different history ids can overlap on this one template-path
  // mutation, which shares `isMutating`/`error` across them (see
  // docs/dev/references/data/data-api-in-renderer.md). Harmless today because
  // nothing here reads that state — revisit if this call site ever does.
  const backfillHistorySourceLanguage = (historyId: string, rawText: string) => {
    const { detectLanguage, updateHistory } = depsRef.current
    void detectLanguageOrUnknown(rawText, detectLanguage, () => undefined)
      .then((language) => {
        if (language === UNKNOWN_LANG_CODE) return
        return updateHistory(historyId, { sourceLanguage: language })
      })
      .catch(() => undefined)
  }

  const translateTextContent = async (
    rawText: string,
    allowBidirectional: boolean,
    isCurrent?: () => boolean
  ): Promise<void> => {
    const {
      bidirectionalPair,
      detectLanguage,
      isBidirectional,
      isDetecting,
      isTranslating,
      selectedModel,
      setDetectedLanguage,
      setIsDetecting,
      sourceLanguage,
      t,
      targetLanguage
    } = depsRef.current
    if (!rawText.trim() || isDetecting || isTranslating) return
    if (!selectedModel) {
      toast.warning(t('translate.settings.model_placeholder'))
      return
    }

    if (allowBidirectional && !isBidirectional) {
      setDetectedLanguage(null)
      const history = await translate(rawText, null, targetLanguage)
      if (history) backfillHistorySourceLanguage(history.id, rawText)
      return
    }

    let actualSourceLanguage = sourceLanguage
    if ((allowBidirectional && isBidirectional) || sourceLanguage === 'auto') {
      setIsDetecting(true)
      try {
        actualSourceLanguage = await detectLanguageOrUnknown(rawText, detectLanguage, (error) => {
          logger.error('Failed to detect language', error as Error)
        })
        if (isCurrent && !isCurrent()) return
        setDetectedLanguage(actualSourceLanguage)
      } finally {
        setIsDetecting(false)
      }
    } else {
      setDetectedLanguage(null)
    }

    const shouldUseBidirectionalTarget =
      allowBidirectional && isBidirectional && actualSourceLanguage !== UNKNOWN_LANG_CODE
    const targetResult = determineTargetLanguage(
      actualSourceLanguage,
      targetLanguage,
      shouldUseBidirectionalTarget,
      bidirectionalPair
    )

    if (!targetResult.success) {
      toast.warning(
        targetResult.errorType === 'same_language' ? t('translate.language.same') : t('translate.language.not_pair')
      )
      return
    }

    await translate(rawText, actualSourceLanguage, targetResult.language)
  }

  const translatePdfText = async (): Promise<void> => {
    const {
      isProcessing,
      isTranslating,
      pdfFile,
      pdfTextCacheRef,
      pdfTextFallbackStartedRef,
      pdfTextRequestIdRef,
      selectedModel,
      setIsPdfTextExtracting,
      setIsProcessing,
      setPdfTextFallbackActive,
      setPdfTextOcrRequired,
      t
    } = depsRef.current
    if (!pdfFile || !selectedModel || isProcessing || isTranslating) return

    const requestId = ++pdfTextRequestIdRef.current
    pdfTextFallbackStartedRef.current = true
    setPdfTextFallbackActive(true)
    setPdfTextOcrRequired(false)
    setIsPdfTextExtracting(true)
    setIsProcessing(true)
    smoothReset('')

    try {
      const cached = pdfTextCacheRef.current
      const extractedText =
        cached?.filePath === pdfFile.path
          ? cached.text
          : await ipcApi.request('file.extract_text', { path: AbsoluteFilePathSchema.parse(pdfFile.path) })
      if (pdfTextRequestIdRef.current !== requestId) return
      pdfTextCacheRef.current = { filePath: pdfFile.path, text: extractedText }

      if (!extractedText.trim()) {
        setPdfTextOcrRequired(true)
        return
      }

      await translateTextContent(extractedText, false, () => pdfTextRequestIdRef.current === requestId)
    } catch (error) {
      if (pdfTextRequestIdRef.current !== requestId) return
      logger.error('Failed to extract PDF text', error as Error)
      setPdfTextFallbackActive(false)
      toast.error(formatErrorMessageWithPrefix(error, t('translate.files.error.unknown')))
    } finally {
      if (pdfTextRequestIdRef.current === requestId) {
        setIsPdfTextExtracting(false)
        setIsProcessing(false)
      }
    }
  }

  const onTranslate = async () => {
    const {
      babelDocAvailability,
      babelDocInstalling,
      bidirectionalPair,
      isSelectedPdfModelRoutable,
      pdfFile,
      pdfHandleRef,
      pdfStatus,
      sourceLanguage,
      t,
      targetLanguage,
      textRequestIdRef,
      translateInput
    } = depsRef.current
    if (pdfFile) {
      if (babelDocAvailability === 'checking' || babelDocInstalling || targetLanguage === UNKNOWN_LANG_CODE) return
      if (babelDocAvailability === 'available') {
        if (!isSelectedPdfModelRoutable || pdfStatus.running) return
        // Layout-preserving translation is one-directional; guard against a same-language no-op
        // (which still spawns BabelDOC and bills a full run) the same way the text path does.
        // 'auto' source is naturally excepted (never equals a concrete target).
        const targetResult = determineTargetLanguage(sourceLanguage, targetLanguage, false, bidirectionalPair)
        if (!targetResult.success) {
          toast.warning(
            targetResult.errorType === 'same_language' ? t('translate.language.same') : t('translate.language.not_pair')
          )
          return
        }
        pdfHandleRef.current?.start(targetLanguage)
        return
      }
      await translatePdfText()
      return
    }

    const requestId = ++textRequestIdRef.current
    await translateTextContent(translateInput, true, () => textRequestIdRef.current === requestId)
  }

  const onAbort = () => {
    const { cancel, isTranslating, pdfHandleRef, pdfStatus, t } = depsRef.current
    if (pdfStatus.running) {
      pdfHandleRef.current?.cancel()
    } else if (isTranslating) {
      cancel()
    } else {
      return
    }
    toast.info(t('translate.info.aborted'))
  }

  const onHistoryItemClick = (history: TranslateHistory, files?: TranslationFiles) => {
    const {
      cancel,
      isTranslating,
      setHistoryOpen,
      setPdfFile,
      setRestoredPdf,
      setSourceLanguage,
      setTargetLanguage,
      setTranslateInput,
      t,
      targetLanguage,
      textRequestIdRef
    } = depsRef.current
    const nextTargetLanguage =
      history.targetLanguage ?? (targetLanguage === UNKNOWN_LANG_CODE ? BUILTIN_LANGUAGE.enUS.langCode : targetLanguage)

    // Only reachable from the detail panel's preview action, which `isPdfTranslation`
    // already gated — a future non-PDF file translation has no viewer to restore into
    // and never offers the button.
    if (history.kind === 'file') {
      // A moved-away source still resolves (external entries keep their recorded path,
      // and the left pane renders its own unavailable state); a null path means the
      // entry itself is gone, which leaves nothing to show side by side.
      if (!files?.source?.path || !files.target?.path) {
        toast.error(t('translate.history.file.unavailable'))
        return
      }
      resetPdfMode()
      textRequestIdRef.current += 1
      if (isTranslating) cancel()
      smoothReset('')
      setRestoredPdf({ output: { outputPath: files.target.path, fileName: history.targetText }, key: history.id })
      setPdfFile({ name: history.sourceText, path: files.source.path })
    } else {
      resetPdfMode()
      textRequestIdRef.current += 1
      if (isTranslating) cancel()
      setTranslateInput(history.sourceText)
      smoothReset(history.targetText)
    }

    if (history.kind === 'file' || history.sourceLanguage) {
      void safePersist(setSourceLanguage(history.sourceLanguage ?? 'auto'), 'translate source language')
    }
    void safePersist(setTargetLanguage(nextTargetLanguage), 'translate target language')
    setHistoryOpen(false)
  }

  const handleModelIdSelect = (modelId: UniqueModelId | undefined) => {
    void safePersist(depsRef.current.setTranslateModelId(modelId ?? null), 'translate model id')
  }

  const readFile = async (file: FileMetadata) => {
    const { t } = depsRef.current
    const read = async () => {
      const fileExtension = getFileExtension(file.path)
      const isDocument = documentExts.includes(fileExtension)
      let isText = false

      if (!isDocument) {
        try {
          isText = await isTextFile(file.path)
        } catch (error) {
          logger.error('Failed to check file type.', error as Error)
          toast.error(formatErrorMessageWithPrefix(error, t('translate.files.error.check_type')))
          return
        }
      }

      if (!isText && !isDocument) {
        toast.error(t('common.file.not_supported', { type: fileExtension }))
        logger.error('Unsupported file type.')
        return
      }

      const maxSize = isDocument ? 20 * MB : 5 * MB
      if (file.size > maxSize) {
        toast.error(t('translate.files.error.too_large') + ` (0 ~ ${maxSize / MB} MB)`)
        return
      }

      try {
        const result = isDocument
          ? await ipcApi.request('file.extract_text', { path: AbsoluteFilePathSchema.parse(file.path) })
          : await readTextFile(file.path, { detectEncoding: true })
        appendTranslateInput(result)
      } catch (error) {
        logger.error('Failed to read file.', error as Error)
        toast.error(formatErrorMessageWithPrefix(error, t('translate.files.error.unknown')))
      }
    }

    const promise = read()
    toast.loading({ title: t('translate.files.reading'), promise })
  }

  // Renderer-local only: clears the tracked OCR task so the input pane unlocks.
  // The File Processing task keeps running and its result is discarded
  // (deliberate — Cancel/settle is a local "dismiss", not a backend cancel).
  const clearOcrTask = () => depsRef.current.setOcrTaskId(null)

  const startOcr = async (file: FileMetadata) => {
    const { setOcrTaskId, t } = depsRef.current
    let taskId: FileProcessingTaskId
    try {
      const task = await ipcApi.request('file_processing.start_task', {
        feature: 'image_to_text',
        file: createFilePathHandle(AbsoluteFilePathSchema.parse(file.path))
      })
      taskId = task.id
    } catch (error) {
      logger.error('Failed to start image OCR.', error as Error)
      toast.error(formatErrorMessageWithPrefix(error, t('translate.files.error.ocr')))
      return
    }

    setOcrTaskId(taskId)
  }

  const processFile = async (file: FileMetadata) => {
    const {
      pdfTextCacheRef,
      pdfTextFallbackStartedRef,
      pdfTextRequestIdRef,
      prePdfOutputRef,
      receivedOutput,
      setIsPdfTextExtracting,
      setPdfFile,
      setPdfTextFallbackActive,
      setPdfTextOcrRequired,
      t
    } = depsRef.current
    if (getFileExtension(file.path) === '.pdf') {
      const maxSize = 20 * MB
      if (file.size > maxSize) {
        toast.error(t('translate.files.error.too_large') + ` (0 ~ ${maxSize / MB} MB)`)
        return
      }
      pdfTextRequestIdRef.current += 1
      pdfTextCacheRef.current = null
      pdfTextFallbackStartedRef.current = false
      prePdfOutputRef.current = receivedOutput.current
      setPdfTextFallbackActive(false)
      setPdfTextOcrRequired(false)
      setIsPdfTextExtracting(false)
      setPdfFile({ name: file.name, path: AbsoluteFilePathSchema.parse(file.path) })
      return
    }

    resetPdfMode()
    if (isImageFileMetadata(file)) {
      await startOcr(file)
    } else {
      await readFile(file)
    }
  }

  const handleSelectFile = async () => {
    const { clearFiles, isOcrRunning, isTranslationRunning, onSelectFile, selecting, setIsProcessing, t } =
      depsRef.current
    if (selecting || isTranslationRunning || isOcrRunning) return
    setIsProcessing(true)
    try {
      const [file] = await onSelectFile({ multipleSelections: false })
      if (file) {
        await processFile(file)
      }
    } catch (error) {
      logger.error('Unknown error when selecting file.', error as Error)
      toast.error(formatErrorMessageWithPrefix(error, t('translate.files.error.unknown')))
    } finally {
      clearFiles()
      setIsProcessing(false)
    }
  }

  const getSingleFile = (files: FileMetadata[] | FileList): FileMetadata | File | null => {
    if (files.length === 0) return null
    if (files.length > 1) {
      toast.error(depsRef.current.t('translate.files.error.multiple'))
      return null
    }
    return files[0]
  }

  const onDrop = async (e: DragEvent<HTMLDivElement>) => {
    const { isOcrRunning, isProcessing, isTranslationRunning, setIsProcessing, t } = depsRef.current
    if (isProcessing || isOcrRunning || isTranslationRunning) return
    setIsProcessing(true)
    try {
      const data = await getTextFromDropEvent(e).catch((error) => {
        logger.error('getTextFromDropEvent', error as Error)
        toast.error(t('translate.files.error.unknown'))
        return null
      })
      if (data) {
        appendTranslateInput(data)
      }

      const droppedFiles = await getFilesFromDropEvent(e).catch((error) => {
        logger.error('handleDrop:', error as Error)
        toast.error(t('translate.files.error.unknown'))
        return null
      })

      if (droppedFiles) {
        const file = getSingleFile(droppedFiles) as FileMetadata
        if (file) {
          await processFile(file)
        }
      }
    } catch (error) {
      logger.error('Drop processing failed', error as Error)
      toast.error(formatErrorMessageWithPrefix(error, t('translate.files.error.unknown')))
    } finally {
      setIsProcessing(false)
    }
  }

  const onPaste = async (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const { isOcrRunning, isProcessing, isTranslationRunning, setIsProcessing, t } = depsRef.current
    if (isProcessing || isOcrRunning || isTranslationRunning) return
    const hasFiles = !!event.clipboardData.files && event.clipboardData.files.length > 0
    if (!hasFiles) return
    setIsProcessing(true)
    try {
      const clipboardText = event.clipboardData.getData('text')
      if (!isEmpty(clipboardText)) {
        return
      }

      event.preventDefault()
      const file = getSingleFile(event.clipboardData.files) as File
      if (!file) return

      const filePath = window.api.file.getPathForFile(file)
      let selectedFile: FileMetadata | null

      if (!filePath) {
        if (!file.type.startsWith('image/')) {
          toast.info(t('common.file.not_supported', { type: getFileExtension(file.name) }))
          return
        }
        const tempFilePath = await window.api.file.createTempFile(file.name)
        const arrayBuffer = await file.arrayBuffer()
        const uint8Array = new Uint8Array(arrayBuffer)
        await window.api.file.write(tempFilePath, uint8Array)
        selectedFile = await getFileMetadataByPath(tempFilePath)
      } else {
        selectedFile = await getFileMetadataByPath(filePath)
      }

      if (!selectedFile) {
        toast.error(t('translate.files.error.unknown'))
        return
      }
      await processFile(selectedFile)
    } catch (error) {
      logger.error('onPaste:', error as Error)
      toast.error(t('chat.input.file_error'))
    } finally {
      setIsProcessing(false)
    }
  }

  const handlePdfHandleChange = (handle: PdfTranslationHandle | null) => {
    depsRef.current.pdfHandleRef.current = handle
    depsRef.current.setPdfHandleReady(handle !== null)
  }

  const handlePdfStatusChange = (status: PdfTranslationStatus) => depsRef.current.setPdfStatus(status)

  return {
    resetPdfMode,
    safePersist,
    appendTranslateInput,
    handleInputChange,
    onCopyInput,
    onCopyOutput,
    onExportOutputToNotes,
    onTranslate,
    onAbort,
    onHistoryItemClick,
    handleModelIdSelect,
    clearOcrTask,
    handleSelectFile,
    onDrop,
    onPaste,
    handlePdfHandleChange,
    handlePdfStatusChange
  }
}

const TranslatePage: FC = () => {
  const { t } = useTranslation()
  const [translateModelId, setTranslateModelId] = usePreference('feature.translate.model_id')
  const { models } = useModels({ enabled: true })
  const { providers: enabledProviders } = useProviders({ enabled: true })
  const enabledProviderIds = useMemo(
    () => new Set(enabledProviders.filter((provider) => !isAgentOnlyProvider(provider)).map((provider) => provider.id)),
    [enabledProviders]
  )
  const detectLanguage = useDetectLang()
  const { add: addHistory, update: updateHistory } = useTranslateHistory({
    update: { showErrorToast: false, rethrowError: false }
  })
  const { notesPath } = useNotesSettings()
  const { onSelectFile, selecting, clearFiles } = useFiles({ extensions: [...imageExts, ...textExts, ...documentExts] })
  const { setTimeoutTimer } = useTimer()
  const [sourceLanguage, setSourceLanguage] = usePreference('feature.translate.page.source_language')
  const [targetLanguage, setTargetLanguage] = usePreference('feature.translate.page.target_language')
  const [autoCopy] = usePreference('feature.translate.page.auto_copy')
  const [bidirectionalPair] = usePreference('feature.translate.page.bidirectional_pair')
  const [isScrollSyncEnabled] = usePreference('feature.translate.page.scroll_sync')
  const [isBidirectional] = usePreference('feature.translate.page.bidirectional_enabled')
  const [enableMarkdown] = usePreference('feature.translate.page.enable_markdown')

  const [translateInput, setTranslateInput] = useCache('translate.input')
  const [cachedOutput, setCachedOutput] = useCache('translate.output')
  const [translateOutput, setTranslateOutput] = useState(cachedOutput)
  const receivedOutput = useRef(cachedOutput)
  const [isDetecting, setIsDetecting] = useCache('translate.detecting')

  const {
    translate: runTranslate,
    isTranslating,
    cancel
  } = useTranslate({
    loggerContext: 'TranslatePage',
    onResponse: (text, isComplete) => {
      receivedOutput.current = text
      if (isComplete) setCachedOutput(text)
      smoothUpdate(text, isComplete)
    }
  })

  // Stop and unmount can interrupt a phrase without a final provider callback.
  useEffect(() => {
    if (!isTranslating) return
    return () => setCachedOutput(receivedOutput.current)
  }, [isTranslating, setCachedOutput])

  const {
    reset: resetOutputStream,
    update: smoothUpdate,
    pending: displayPending
  } = useSmoothStream({
    onUpdate: setTranslateOutput,
    streamDone: !isTranslating,
    initialText: translateOutput,
    unit: 'phrase',
    markdown: enableMarkdown
  })
  const [outputRevision, setOutputRevision] = useState(0)
  const [inputCopied, setInputCopied] = useTemporaryValue(false, 2000)
  const [outputCopied, setOutputCopied] = useTemporaryValue(false, 2000)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [detectedLanguage, setDetectedLanguage] = useState<TranslateLangCode | null>(null)
  const [isProcessing, setIsProcessing] = useState(false)
  const [ocrTaskId, setOcrTaskId] = useState<FileProcessingTaskId | null>(null)
  const [pdfFile, setPdfFile] = useState<PdfTranslationFile | null>(null)
  /** Set only when reopening a finished translation from history; `key` remounts the view. */
  const [restoredPdf, setRestoredPdf] = useState<{ output: PdfTranslationOutput; key: string } | null>(null)
  const [pdfStatus, setPdfStatus] = useState<PdfTranslationStatus>({ phase: 'idle', running: false })
  const [pdfHandleReady, setPdfHandleReady] = useState(false)
  const [pdfTextFallbackActive, setPdfTextFallbackActive] = useState(false)
  const [pdfTextOcrRequired, setPdfTextOcrRequired] = useState(false)
  const [isPdfTextExtracting, setIsPdfTextExtracting] = useState(false)
  const isOcrRunning = ocrTaskId !== null
  const isPdfMode = pdfFile !== null
  const isTranslationRunning = isTranslating || pdfStatus.running
  const babelDoc = useBabelDoc(isPdfMode)

  const inputScrollRef = useRef<HTMLDivElement>(null)
  const outputTextRef = useRef<HTMLDivElement>(null)
  const isProgrammaticScroll = useRef(false)
  const pdfHandleRef = useRef<PdfTranslationHandle | null>(null)
  const pdfTextCacheRef = useRef<{ filePath: string; text: string } | null>(null)
  const pdfTextRequestIdRef = useRef(0)
  const textRequestIdRef = useRef(0)
  const pdfTextFallbackStartedRef = useRef(false)
  const prePdfOutputRef = useRef<string | null>(null)

  const selectedModelId = useMemo(
    () => (translateModelId && isUniqueModelId(translateModelId) ? translateModelId : undefined),
    [translateModelId]
  )

  const modelsById = useMemo(() => new Map(models.map((model) => [model.id, model])), [models])
  const candidateModel = selectedModelId ? modelsById.get(selectedModelId) : undefined
  const selectedModel =
    candidateModel && enabledProviderIds.has(candidateModel.providerId) && !isNonChatModel(candidateModel)
      ? candidateModel
      : undefined
  const usesPdfGateway = isPdfMode && babelDoc.availability !== 'missing'
  const { isModelGatewayAvailable } = useCherryCloudModelAvailability(usesPdfGateway)
  const isSelectedPdfModelRoutable =
    !!selectedModel && isGatewayRoutableModel(selectedModel) && isModelGatewayAvailable(selectedModel)
  const selectedModelIcon = useModelLogo(selectedModel)

  const [depsRef] = useState<{ current: TranslatePageActionsDeps }>(() => ({
    current: {
      addHistory,
      autoCopy,
      babelDocAvailability: babelDoc.availability,
      babelDocInstalling: babelDoc.installing,
      bidirectionalPair,
      cancel,
      clearFiles,
      detectLanguage,
      displayPending,
      isBidirectional,
      isDetecting,
      isOcrRunning,
      isProcessing,
      isSelectedPdfModelRoutable,
      isTranslating,
      isTranslationRunning,
      notesPath,
      onSelectFile,
      pdfFile,
      pdfHandleRef,
      pdfStatus,
      pdfTextCacheRef,
      pdfTextFallbackActive,
      pdfTextFallbackStartedRef,
      pdfTextRequestIdRef,
      prePdfOutputRef,
      receivedOutput,
      resetOutputStream,
      runTranslate,
      selectedModel,
      selecting,
      setCachedOutput,
      setDetectedLanguage,
      setHistoryOpen,
      setInputCopied,
      setIsDetecting,
      setIsPdfTextExtracting,
      setIsProcessing,
      setOcrTaskId,
      setOutputCopied,
      setOutputRevision,
      setPdfFile,
      setPdfHandleReady,
      setPdfStatus,
      setPdfTextFallbackActive,
      setPdfTextOcrRequired,
      setRestoredPdf,
      setSourceLanguage,
      setTargetLanguage,
      setTimeoutTimer,
      setTranslateInput,
      setTranslateModelId,
      sourceLanguage,
      t,
      targetLanguage,
      textRequestIdRef,
      translateInput,
      updateHistory
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      addHistory,
      autoCopy,
      babelDocAvailability: babelDoc.availability,
      babelDocInstalling: babelDoc.installing,
      bidirectionalPair,
      cancel,
      clearFiles,
      detectLanguage,
      displayPending,
      isBidirectional,
      isDetecting,
      isOcrRunning,
      isProcessing,
      isSelectedPdfModelRoutable,
      isTranslating,
      isTranslationRunning,
      notesPath,
      onSelectFile,
      pdfFile,
      pdfHandleRef,
      pdfStatus,
      pdfTextCacheRef,
      pdfTextFallbackActive,
      pdfTextFallbackStartedRef,
      pdfTextRequestIdRef,
      prePdfOutputRef,
      receivedOutput,
      resetOutputStream,
      runTranslate,
      selectedModel,
      selecting,
      setCachedOutput,
      setDetectedLanguage,
      setHistoryOpen,
      setInputCopied,
      setIsDetecting,
      setIsPdfTextExtracting,
      setIsProcessing,
      setOcrTaskId,
      setOutputCopied,
      setOutputRevision,
      setPdfFile,
      setPdfHandleReady,
      setPdfStatus,
      setPdfTextFallbackActive,
      setPdfTextOcrRequired,
      setRestoredPdf,
      setSourceLanguage,
      setTargetLanguage,
      setTimeoutTimer,
      setTranslateInput,
      setTranslateModelId,
      sourceLanguage,
      t,
      targetLanguage,
      textRequestIdRef,
      translateInput,
      updateHistory
    }
  }, [
    addHistory,
    autoCopy,
    babelDoc.availability,
    babelDoc.installing,
    bidirectionalPair,
    cancel,
    clearFiles,
    depsRef,
    detectLanguage,
    displayPending,
    isBidirectional,
    isDetecting,
    isOcrRunning,
    isProcessing,
    isSelectedPdfModelRoutable,
    isTranslating,
    isTranslationRunning,
    notesPath,
    onSelectFile,
    pdfFile,
    pdfStatus,
    pdfTextFallbackActive,
    resetOutputStream,
    runTranslate,
    selectedModel,
    selecting,
    setCachedOutput,
    setInputCopied,
    setIsDetecting,
    setOutputCopied,
    setSourceLanguage,
    setTargetLanguage,
    setTimeoutTimer,
    setTranslateInput,
    setTranslateModelId,
    sourceLanguage,
    t,
    targetLanguage,
    translateInput,
    updateHistory
  ])
  const [actions] = useState(() => createTranslatePageActions(depsRef))

  const inputScrollHandler = useMemo(
    () => createInputScrollHandler(inputScrollRef, outputTextRef, isProgrammaticScroll, isScrollSyncEnabled),
    [isScrollSyncEnabled]
  )

  const outputScrollHandler = useMemo(
    () => createOutputScrollHandler(outputTextRef, inputScrollRef, isProgrammaticScroll, isScrollSyncEnabled),
    [isScrollSyncEnabled]
  )

  const translateReasoning = useTranslateReasoningEffort()

  const modelSelectorFilter = useCallback<ModelSelectorFilter>(
    (model) =>
      !isNonChatModel(model) && (!usesPdfGateway || (isGatewayRoutableModel(model) && isModelGatewayAvailable(model))),
    [usesPdfGateway, isModelGatewayAvailable]
  )

  const { handleDragEnter, handleDragLeave, handleDragOver, handleDrop: preventDrop } = useDrag<HTMLDivElement>()

  const needsModel =
    !selectedModel || (isPdfMode && babelDoc.availability === 'available' && !isSelectedPdfModelRoutable)
  const pdfModelReady =
    babelDoc.availability === 'available'
      ? pdfHandleReady && isSelectedPdfModelRoutable
      : babelDoc.availability === 'missing' && !!selectedModel
  const couldTranslate = isPdfMode
    ? pdfModelReady &&
      !babelDoc.installing &&
      targetLanguage !== UNKNOWN_LANG_CODE &&
      !pdfStatus.running &&
      !isTranslating &&
      !isProcessing
    : !isEmpty(translateInput) && !!selectedModel && !isTranslating && !isDetecting && !isProcessing && !isOcrRunning

  return (
    <div
      data-ui="translate.view"
      className="relative flex h-full flex-col overflow-hidden"
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={preventDrop}>
      {ocrTaskId && (
        <OcrTaskWatcher
          key={ocrTaskId}
          taskId={ocrTaskId}
          onCompleted={actions.appendTranslateInput}
          onSettled={actions.clearOcrTask}
        />
      )}
      <Navbar />

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex min-h-(--navbar-height) min-w-0 shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b-[0.5px] border-border px-3 py-1">
          <TranslateLanguageBar
            className="max-w-full min-w-0 flex-wrap gap-2 px-0 py-0 lg:px-0"
            sourceLanguage={sourceLanguage}
            onSourceChange={(language) =>
              void actions.safePersist(setSourceLanguage(language), 'translate source language')
            }
            targetLanguage={targetLanguage}
            onTargetChange={(language) =>
              void actions.safePersist(setTargetLanguage(language), 'translate target language')
            }
            detectedLanguage={detectedLanguage}
            isBidirectional={isPdfMode ? false : isBidirectional}
            showSourceControls={isPdfMode}
            bidirectionalPair={bidirectionalPair}
          />
          {isTranslationRunning ? (
            <Button type="button" variant="secondary" onClick={actions.onAbort}>
              <CirclePause size={14} className="lucide-custom" />
              <span>{t('common.stop')}</span>
            </Button>
          ) : (
            <Tooltip
              content={needsModel ? t('translate.settings.model_placeholder') : undefined}
              placement="bottom"
              asChild>
              <span className="inline-flex">
                <Button
                  type="button"
                  variant="emphasis"
                  onClick={actions.onTranslate}
                  disabled={!couldTranslate}
                  className="disabled:bg-muted disabled:text-foreground-disabled disabled:opacity-100 dark:disabled:bg-muted dark:disabled:text-foreground-disabled">
                  <Languages size={14} className="lucide-custom" />
                  <span>{t('translate.button.translate')}</span>
                </Button>
              </span>
            </Tooltip>
          )}
          <div className="ml-auto flex items-center gap-1">
            <ModelSelector
              multiple={false}
              selectionType="id"
              value={selectedModel?.id}
              onSelect={actions.handleModelIdSelect}
              filter={modelSelectorFilter}
              forUtilityTask
              showTagFilter={false}
              showPinnedModels
              prioritizedProviderIds={PRIORITIZED_PROVIDER_IDS}
              align="end"
              trigger={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={selectedModel?.name ?? t('translate.settings.model_placeholder')}
                  title={selectedModel?.name ?? t('translate.settings.model_placeholder')}
                  className="size-8 rounded-full p-0 shadow-none hover:bg-accent">
                  {selectedModel ? (
                    selectedModelIcon ? (
                      <span className="flex size-6 shrink-0 items-center justify-center overflow-hidden rounded-full">
                        <selectedModelIcon.Avatar size={24} />
                      </span>
                    ) : (
                      <Avatar className="size-6 rounded-full">
                        <AvatarFallback className="text-[11px]">{getModelInitial(selectedModel)}</AvatarFallback>
                      </Avatar>
                    )
                  ) : (
                    <Avatar className="size-6 rounded-full">
                      <AvatarFallback className="text-[11px]">M</AvatarFallback>
                    </Avatar>
                  )}
                </Button>
              }
            />
            {selectedModel && translateReasoning.supportsReasoning && translateReasoning.model && (
              <ModelSpeedControl
                side="bottom"
                model={translateReasoning.model}
                reasoningEffort={translateReasoning.effort}
                onReasoningEffortChange={translateReasoning.selectEffort}
              />
            )}
            <Button
              variant="ghost"
              size="icon-navbar"
              className={workspaceToolClassName}
              onClick={() =>
                setHistoryOpen((open) => {
                  const next = !open
                  if (next) setSettingsOpen(false)
                  return next
                })
              }
              aria-label={t('translate.history.title')}
              aria-pressed={historyOpen}>
              <History size={14} />
            </Button>
            <Button
              variant="ghost"
              size="icon-navbar"
              className={workspaceToolClassName}
              onClick={() =>
                setSettingsOpen((open) => {
                  const next = !open
                  if (next) setHistoryOpen(false)
                  return next
                })
              }
              aria-label={t('translate.settings.title')}
              aria-pressed={settingsOpen}>
              <SlidersHorizontal size={14} />
            </Button>
          </div>
        </div>

        {pdfFile ? (
          <Suspense
            fallback={
              <div className="flex min-h-0 flex-1 items-center justify-center" aria-busy="true">
                <LoaderCircle size={20} className="text-foreground-muted animate-spin" />
              </div>
            }>
            <PdfTranslationView
              key={restoredPdf?.key ?? pdfFile.path}
              file={pdfFile}
              restoredOutput={restoredPdf?.output}
              modelId={isSelectedPdfModelRoutable ? selectedModelId : undefined}
              sourceLangCode={sourceLanguage}
              babelDocAvailability={babelDoc.availability}
              babelDocInstalling={babelDoc.installing}
              textFallback={
                pdfTextFallbackActive
                  ? {
                      ocrRequired: pdfTextOcrRequired,
                      content: (
                        <TranslateOutputPane
                          scrollGuard={isProgrammaticScroll}
                          key={outputRevision}
                          ref={outputTextRef}
                          translatedContent={translateOutput}
                          enableMarkdown={enableMarkdown}
                          translating={displayPending || isTranslating || isDetecting || isPdfTextExtracting}
                          copied={outputCopied}
                          onCopy={actions.onCopyOutput}
                          onExportToNotes={actions.onExportOutputToNotes}
                          onScroll={outputScrollHandler}
                        />
                      )
                    }
                  : undefined
              }
              onClose={actions.resetPdfMode}
              onHandleChange={actions.handlePdfHandleChange}
              onStatusChange={actions.handlePdfStatusChange}
              onInstallBabelDoc={() => void babelDoc.install()}
              onBabelDocUnavailable={babelDoc.refresh}
            />
          </Suspense>
        ) : (
          <div className="grid min-h-0 flex-1 grid-cols-2 grid-rows-1">
            <section className="flex min-h-0 min-w-0 flex-col">
              <TranslateInputPane
                ref={inputScrollRef}
                text={translateInput}
                onTextChange={actions.handleInputChange}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                    event.preventDefault()
                    void actions.onTranslate()
                  }
                }}
                onScroll={inputScrollHandler}
                onPaste={actions.onPaste}
                onDrop={actions.onDrop}
                onSelectFile={actions.handleSelectFile}
                copied={inputCopied}
                onCopy={actions.onCopyInput}
                onCancelOcr={actions.clearOcrTask}
                disabled={isTranslating || isDetecting || isProcessing || isOcrRunning}
                ocrProcessing={isOcrRunning}
                selecting={selecting}
              />
            </section>
            <section className="flex min-h-0 min-w-0 flex-col border-l-[0.5px] border-border">
              <TranslateOutputPane
                scrollGuard={isProgrammaticScroll}
                key={outputRevision}
                ref={outputTextRef}
                translatedContent={translateOutput}
                enableMarkdown={enableMarkdown}
                translating={displayPending || isTranslating || isDetecting}
                copied={outputCopied}
                onCopy={actions.onCopyOutput}
                onExportToNotes={actions.onExportOutputToNotes}
                onScroll={outputScrollHandler}
              />
            </section>
          </div>
        )}
        <TranslateHistoryList
          isOpen={historyOpen}
          onClose={() => setHistoryOpen(false)}
          onHistoryItemClick={actions.onHistoryItemClick}
        />
        <TranslateSettings visible={settingsOpen} onClose={() => setSettingsOpen(false)} />
      </div>
    </div>
  )
}

export default TranslatePage
