import { ArrowRight, ChevronDown, CircleHelp, Globe2, Settings2 } from 'lucide-react'
import type { FC } from 'react'
import React, { Suspense, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverContent, PopoverTrigger, Tooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { preferenceService } from '@data/PreferenceService'
import { loggerService } from '@logger'
import { toMessageListItem } from '@renderer/components/chat/messages/utils/messageListItem'
import { CodeBlockWrapLinesContext } from '@renderer/components/CodeBlockView/wrapLinesContext'
import CopyButton from '@renderer/components/CopyButton'
import LanguageSelect from '@renderer/components/LanguageSelect'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { translation, StreamStyleContext, StreamWait } from '@renderer/components/StreamText'
import { detectLanguageOrUnknown, useDetectLang, useLanguages, useTranslate } from '@renderer/hooks/translate'
import { useDefaultModel } from '@renderer/hooks/useModel'
import { cn } from '@renderer/utils/style'
import { pickBidirectionalTarget, UNKNOWN_LANG_CODE } from '@renderer/utils/translate'
import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'
import type { SelectionActionItem, TranslateLangCode } from '@shared/data/preference/preferenceTypes'
import { BUILTIN_LANGUAGE } from '@shared/data/presets/translateLanguages'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { TranslateLanguage } from '@shared/data/types/translate'

import { getSelectionActionErrorMessage } from '../errorMessage'
import { ResultReadAloudButton } from './ResultReadAloudButton'
import { ResultSaveToNotesButton } from './ResultSaveToNotesButton'
import WindowFooter from './WindowFooter'

// Lazy boundary (S6b): keeps the heavy message-content chain out of the action
// window's first paint. Preloaded on mount so the chunk downloads in parallel
// with the translate request (React.lazy alone would wait for the response);
// the module cache dedupes the two import() calls.
const importActionResultContent = () => import('./ActionResultContent')
const ActionResultContent = React.lazy(importActionResultContent)

interface Props {
  action: SelectionActionItem
  sourceEntityId: string
}

const logger = loggerService.withContext('ActionTranslate')
const logSaveLanguageError = (error: unknown) => logger.warn('Failed to save the translate language', error as Error)
const TRANSLATION_MESSAGE_ID = 'selection-translation-result'
const TRANSLATION_TOPIC_ID = 'selection-translation'
const ActionTranslate: FC<Props> = ({ action, sourceEntityId }) => {
  const { t } = useTranslation()
  const selectedText = action.selectedText

  const [language] = usePreference('app.language')
  const [autoDetectionMethod] = usePreference('feature.translate.auto_detection_method')
  const { languages, getLanguage } = useLanguages()
  const isLanguagesLoaded = languages !== undefined
  const detectLanguage = useDetectLang()
  const { quickModel } = useDefaultModel()
  const detectionModelId = autoDetectionMethod === 'franc' ? undefined : quickModel?.id
  // Read once, not subscribed: the pair is session-local, so saves from other windows must not retarget it.
  const [savedLangCodes, setSavedLangCodes] = useState<{
    preferred: TranslateLangCode
    alter: TranslateLangCode
  } | null>(null)

  useEffect(() => {
    void preferenceService
      .getMultiple({
        preferred: 'feature.translate.action.preferred_lang',
        alter: 'feature.translate.action.alter_lang'
      })
      .then(setSavedLangCodes)
      .catch((error) => {
        logger.error('Failed to read the saved translate language pair; using defaults', error as Error)
        setSavedLangCodes({
          preferred: DefaultPreferences.default['feature.translate.action.preferred_lang'],
          alter: DefaultPreferences.default['feature.translate.action.alter_lang']
        })
      })
  }, [])

  const [targetLanguage, setTargetLanguage] = useState<TranslateLanguage>(
    BUILTIN_LANGUAGE.zhCN as unknown as TranslateLanguage
  )

  const [alterLanguage, setAlterLanguage] = useState<TranslateLanguage>(
    BUILTIN_LANGUAGE.enUS as unknown as TranslateLanguage
  )
  const [detectedLanguage, setDetectedLanguage] = useState<TranslateLanguage | null>(null)
  const [actualTargetLanguage, setActualTargetLanguage] = useState<TranslateLanguage>(targetLanguage)

  const [showOriginal, setShowOriginal] = useState(false)
  const [initialized, setInitialized] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [content, setContent] = useState('')

  // Use useRef for values that shouldn't trigger re-renders
  const targetLangRef = useRef(targetLanguage)

  // It's called only in initialization.
  // It will change target/alter language, so fetchResult will be triggered. Be careful!
  const updateLanguagePair = useCallback(() => {
    if (!isLanguagesLoaded || !savedLangCodes) {
      logger.silly('[updateLanguagePair] Languages or saved language codes are not loaded. Skip.')
      return
    }

    // The stored default is zh-cn, so preserve the matching UI-locale fallback for zh-TW.
    const preferredLangCode =
      language === 'zh-TW' && savedLangCodes.preferred === BUILTIN_LANGUAGE.zhCN.langCode
        ? BUILTIN_LANGUAGE.zhTW.langCode
        : savedLangCodes.preferred

    const targetLang = getLanguage(preferredLangCode)
    if (targetLang) {
      setTargetLanguage(targetLang)
      setActualTargetLanguage(targetLang)
      targetLangRef.current = targetLang
    } else {
      logger.warn('[updateLanguagePair] Unknown target language; fallback to zh-CN')
    }

    const alterLang = getLanguage(savedLangCodes.alter)
    if (alterLang) {
      setAlterLanguage(alterLang)
    }
  }, [getLanguage, isLanguagesLoaded, savedLangCodes, language])

  // Initialize values only once
  const initialize = useCallback(async () => {
    if (initialized) {
      logger.silly('[initialize] Already initialized.')
      return
    }

    // Only try to initialize when languages and saved language codes are loaded, so updateLanguagePair would not fail.
    if (!isLanguagesLoaded || !savedLangCodes) {
      logger.silly('[initialize] Languages or saved language codes not loaded. Skip initialization.')
      return
    }

    // Edge case
    if (selectedText === undefined) {
      logger.error('[initialize] No selected text.')
      return
    }
    logger.silly('[initialize] Start initialization.')

    updateLanguagePair()
    logger.silly('[initialize] UpdateLanguagePair completed.')

    setInitialized(true)
  }, [initialized, isLanguagesLoaded, savedLangCodes, selectedText, updateLanguagePair])

  // Try to initialize when:
  // 1. action.selectedText change (generally will not)
  // 2. isLanguagesLoaded / savedLangCodes change (only initialize when both loaded)
  // 3. updateLanguagePair change (depend on translateLanguages and isLanguagesLoaded)
  useEffect(() => {
    void initialize()
  }, [initialize])

  const [isDetecting, setIsDetecting] = useState(false)
  const [isPreparing, setIsPreparing] = useState(false)
  const [completionError, setCompletionError] = useState<string | null>(null)

  const {
    translate: runTranslate,
    isTranslating,
    cancel: cancelTranslate
  } = useTranslate({
    loggerContext: 'ActionTranslate',
    showErrorToast: false,
    rethrowError: true,
    onResponse: (text) => {
      setIsPreparing(false)
      setContent(text)
    }
  })

  const translationParts = useMemo<CherryMessagePart[]>(
    () => (content ? [{ type: 'text', text: content, state: isTranslating ? 'streaming' : 'done' }] : []),
    [content, isTranslating]
  )

  const partsMap = useMemo<Record<string, CherryMessagePart[]>>(
    () => ({ [TRANSLATION_MESSAGE_ID]: translationParts }),
    [translationParts]
  )

  const latestAssistantMessage = useMemo(() => {
    return toMessageListItem(
      {
        id: TRANSLATION_MESSAGE_ID,
        role: 'assistant',
        parts: translationParts,
        metadata: {
          status: isTranslating ? 'pending' : 'success'
        }
      },
      { topicId: TRANSLATION_TOPIC_ID }
    )
  }, [isTranslating, translationParts])

  const isStreaming = isTranslating || isDetecting || isPreparing
  const error = completionError

  const clear = useCallback(() => {
    cancelTranslate()
    setContent('')
    setCompletionError(null)
    setIsDetecting(false)
    setIsPreparing(false)
  }, [cancelTranslate])

  const requestIdRef = useRef(0)
  const fetchResult = useCallback(async () => {
    if (!selectedText || !initialized) return
    const requestId = ++requestIdRef.current
    clear()

    setIsDetecting(true)
    const sourceLanguageCode = await detectLanguageOrUnknown(selectedText, detectLanguage, (error) => {
      logger.error('Error detecting language:', error as Error)
    })
    if (requestId !== requestIdRef.current) return
    setIsDetecting(false)

    const detectedLang = getLanguage(sourceLanguageCode) ?? null
    setDetectedLanguage(detectedLang)

    if (sourceLanguageCode === UNKNOWN_LANG_CODE) {
      logger.debug('Unknown source language. Just use target language.')
    } else {
      logger.debug('Detected Language: ', { sourceLanguage: sourceLanguageCode })
    }

    const translateLang = pickBidirectionalTarget(sourceLanguageCode, targetLanguage, alterLanguage)
    setActualTargetLanguage(translateLang)

    setCompletionError(null)
    setIsPreparing(true)

    try {
      await runTranslate(selectedText, translateLang)
    } catch (err) {
      if (requestId !== requestIdRef.current) return
      setContent('')
      setCompletionError(getSelectionActionErrorMessage(err, t))
    } finally {
      if (requestId === requestIdRef.current) setIsPreparing(false)
    }
  }, [selectedText, initialized, clear, detectLanguage, getLanguage, alterLanguage, targetLanguage, runTranslate, t])

  useEffect(() => {
    // Kick the result-renderer chunk off immediately — rendering waits for the
    // response content, but the download must overlap the request latency.
    importActionResultContent().catch((error) => {
      logger.warn('Failed to preload ActionResultContent chunk:', error as Error)
    })
  }, [])

  const stoppedRef = useRef(false)
  const lastTriggerRef = useRef<{
    selectedText: string | undefined
    initialized: boolean
    targetLangCode: TranslateLangCode
    alterLangCode: TranslateLangCode
  } | null>(null)

  const translateSelection = useEffectEvent(() => {
    void fetchResult()
  })
  useEffect(() => {
    const prevTrigger = lastTriggerRef.current
    const isPrimaryTriggerChange =
      prevTrigger === null ||
      prevTrigger.selectedText !== selectedText ||
      prevTrigger.initialized !== initialized ||
      prevTrigger.targetLangCode !== targetLanguage.langCode ||
      prevTrigger.alterLangCode !== alterLanguage.langCode

    lastTriggerRef.current = {
      selectedText,
      initialized,
      targetLangCode: targetLanguage.langCode,
      alterLangCode: alterLanguage.langCode
    }

    if (isPrimaryTriggerChange) {
      stoppedRef.current = false
    }

    if (!stoppedRef.current) {
      translateSelection()
    }

    return () => {
      requestIdRef.current += 1
    }
  }, [selectedText, initialized, targetLanguage.langCode, alterLanguage.langCode, detectionModelId])

  const handleChangeLanguage = useCallback(
    (newTargetLanguage: TranslateLanguage, newAlterLanguage: TranslateLanguage) => {
      if (!initialized) {
        return
      }
      setTargetLanguage(newTargetLanguage)
      targetLangRef.current = newTargetLanguage
      setAlterLanguage(newAlterLanguage)

      preferenceService
        .set('feature.translate.action.preferred_lang', newTargetLanguage.langCode)
        .catch(logSaveLanguageError)
      preferenceService
        .set('feature.translate.action.alter_lang', newAlterLanguage.langCode)
        .catch(logSaveLanguageError)
    },
    [initialized]
  )

  // Handle direct target language change from the main dropdown
  const handleDirectTargetChange = useCallback(
    (langCode: TranslateLangCode) => {
      if (!initialized) return
      const newLang = getLanguage(langCode)
      if (!newLang) return
      setActualTargetLanguage(newLang)

      // Update settings: if new target equals current target, keep as is
      // Otherwise, swap if needed or just update target
      if (newLang.langCode !== targetLanguage.langCode && newLang.langCode !== alterLanguage.langCode) {
        // New language is different from both, update target
        setTargetLanguage(newLang)
        targetLangRef.current = newLang
        preferenceService.set('feature.translate.action.preferred_lang', newLang.langCode).catch(logSaveLanguageError)
      }
    },
    [initialized, getLanguage, targetLanguage.langCode, alterLanguage.langCode]
  )

  // Settings popover content
  const settingsContent = useMemo(
    () => (
      <div className="flex flex-col gap-2">
        <div className="flex min-w-[180px] cursor-default flex-col gap-1.5 py-1">
          <span className="text-xs text-muted-foreground">{t('translate.preferred_target')}</span>
          <LanguageSelect
            value={targetLanguage.langCode}
            className="w-full [&>div]:w-full"
            listHeight={160}
            size="small"
            onChange={(value) => {
              const next = getLanguage(value)
              if (next) handleChangeLanguage(next, alterLanguage)
              setSettingsOpen(false)
            }}
            disabled={isTranslating}
          />
        </div>
        <div className="flex min-w-[180px] cursor-default flex-col gap-1.5 py-1">
          <span className="text-xs text-muted-foreground">{t('translate.alter_language')}</span>
          <LanguageSelect
            value={alterLanguage.langCode}
            className="w-full [&>div]:w-full"
            listHeight={160}
            size="small"
            onChange={(value) => {
              const next = getLanguage(value)
              if (next) handleChangeLanguage(targetLanguage, next)
              setSettingsOpen(false)
            }}
            disabled={isTranslating}
          />
        </div>
      </div>
    ),
    [t, targetLanguage, alterLanguage, isTranslating, getLanguage, handleChangeLanguage]
  )

  const handlePause = () => {
    stoppedRef.current = true
    requestIdRef.current += 1
    cancelTranslate()
    setIsDetecting(false)
    setIsPreparing(false)
  }

  const handleRegenerate = () => {
    stoppedRef.current = false
    void fetchResult()
  }

  const detectedLanguageLabel = detectedLanguage?.value || t('translate.detected.language')

  return (
    <>
      <div className="flex w-full min-w-0 flex-1 flex-col items-center">
        <div className="flex w-full flex-wrap items-center gap-x-1.5 gap-y-1">
          <div className="flex min-w-0 shrink items-center gap-1.5">
            {/* Detected language display (read-only) */}
            <div className="flex min-w-0 items-center rounded bg-muted px-2 py-1 text-xs whitespace-nowrap text-muted-foreground">
              {isDetecting ? (
                <span className="min-w-0 truncate">{t('translate.detecting')}</span>
              ) : (
                <>
                  <span className="mr-1 shrink-0">
                    {detectedLanguage?.emoji || <Globe2 className="inline size-3.5 align-[-2px]" />}
                  </span>
                  <OverflowTitle title={detectedLanguageLabel}>
                    <span className="min-w-0 truncate">{detectedLanguageLabel}</span>
                  </OverflowTitle>
                </>
              )}
            </div>

            <ArrowRight className="size-4 shrink-0 text-muted-foreground" />

            {/* Target language selector */}
            <LanguageSelect
              value={actualTargetLanguage.langCode}
              className="max-w-[160px] min-w-[100px]"
              listHeight={160}
              size="small"
              optionFilterProp="label"
              onChange={handleDirectTargetChange}
              disabled={isStreaming}
            />
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <Popover open={settingsOpen} onOpenChange={setSettingsOpen}>
              <Tooltip content={t('translate.language_settings')} placement="bottom">
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="size-7 shrink-0 rounded text-muted-foreground shadow-none hover:bg-accent hover:text-foreground">
                    <Settings2 size={14} />
                  </Button>
                </PopoverTrigger>
              </Tooltip>
              <PopoverContent
                align="end"
                className="w-[220px] p-2"
                onOpenAutoFocus={(event) => {
                  event.preventDefault()
                  const content = event.currentTarget as HTMLElement
                  content.focus()
                }}>
                {settingsContent}
              </PopoverContent>
            </Popover>

            <Tooltip content={t('selection.action.translate.smart_translate_tips')} placement="bottom">
              <CircleHelp className="size-3.5 shrink-0 cursor-pointer text-muted-foreground" />
            </Tooltip>

            <button
              type="button"
              onClick={() => setShowOriginal(!showOriginal)}
              className="flex cursor-pointer items-center justify-between py-1 text-xs whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground">
              <span>
                {showOriginal ? t('selection.action.window.original_hide') : t('selection.action.window.original_show')}
              </span>
              <ChevronDown size={14} className={cn('transition-transform', showOriginal && 'rotate-180')} />
            </button>
          </div>
        </div>
        {showOriginal && (
          <div className="mt-2 w-full rounded bg-muted p-2 text-xs break-words whitespace-pre-wrap text-muted-foreground">
            {action.selectedText}{' '}
            <div className="flex justify-end">
              <CopyButton
                textToCopy={action.selectedText!}
                tooltip={t('selection.action.window.original_copy')}
                size={12}
                successFeedback="icon"
              />
            </div>
          </div>
        )}
        <div className="mt-4 w-full max-w-full min-w-0 break-words whitespace-pre-wrap">
          {(isDetecting || isPreparing) && <StreamWait />}
          {content && (
            <Suspense fallback={<StreamWait />}>
              <CodeBlockWrapLinesContext value={true}>
                <StreamStyleContext value={translation}>
                  <ActionResultContent
                    key={latestAssistantMessage.id}
                    message={latestAssistantMessage}
                    partsByMessageId={partsMap}
                  />
                </StreamStyleContext>
              </CodeBlockWrapLinesContext>
            </Suspense>
          )}
        </div>
        {error && (
          <div className="mb-3 rounded border border-error-border bg-error-subtle px-3 py-2 text-[13px] break-all text-error-subtle-foreground">
            {error}
          </div>
        )}
      </div>
      <div className="min-h-3" />
      <WindowFooter loading={isStreaming} onPause={handlePause} onRegenerate={handleRegenerate} content={content}>
        {!isStreaming && !error && content.trim() && (
          <>
            <ResultReadAloudButton text={content} sourceEntityId={sourceEntityId} />
            <ResultSaveToNotesButton selectedText={selectedText} resultText={content} />
          </>
        )}
      </WindowFooter>
    </>
  )
}

export default ActionTranslate
