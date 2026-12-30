import { isEmpty } from 'es-toolkit/compat'
import type { FC } from 'react'
import React, { Suspense, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Separator } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import type { MessageListActions } from '@renderer/components/chat/messages/types'
import { getMessageListItemModel, toMessageListItem } from '@renderer/components/chat/messages/utils/messageListItem'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import { useAssistant } from '@renderer/hooks/useAssistant'
import { useDefaultModel } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { useProjectedStream } from '@renderer/hooks/useStreamCommands'
import { useTemporaryTopic } from '@renderer/hooks/useTemporaryTopic'
import { useTheme } from '@renderer/hooks/useTheme'
import { useTopicCompletion } from '@renderer/hooks/useTopicCompletion'
import { useTopicSpeech } from '@renderer/hooks/useTopicSpeech'
import { useTopicStreamStatus } from '@renderer/hooks/useTopicStreamStatus'
import { getProviderLabelKey } from '@renderer/i18n/label'
import { openLoadedErrorDetail, showDetailOpenFailed } from '@renderer/services/appErrorDetailOpen'
import { toast } from '@renderer/services/toast'
import { autoReadService, readMessageAloud, voiceTargetManager } from '@renderer/services/voice'
import type { ExecutionFinishEvent } from '@renderer/types/message'
import { classifyError, getProviderAuthenticationFailure } from '@renderer/utils/errorClassifier'
import { serializeToastError } from '@renderer/utils/errorToast'
import { getTextFromParts } from '@renderer/utils/message/partsHelpers'
import { projectedReplies } from '@renderer/utils/message/projectedReplies'
import { isMac } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'
import { type ExecutionId, getProviderModelId } from '@shared/ai/executionIdentity'
import { isDataApiResourceNotFoundError } from '@shared/data/api/errors'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import { parseUniqueModelId } from '@shared/data/types/model'
import { type CherryReasoningMeta, readCherryMeta, withCherryMeta } from '@shared/data/types/uiParts'

import ClipboardPreview from './components/ClipboardPreview'
import type { FeatureMenusRef } from './components/FeatureMenus'
import FeatureMenus from './components/FeatureMenus'
import Footer from './components/Footer'
import InputBar from './components/InputBar'

// Lazy boundaries (S6b): the chat/translate branches carry the heavy message
// rendering chain (ChatMarkdown, CodeMirror, katex, mermaid). The default
// 'home' route never renders them, so they stay out of the first paint and
// only load when a feature is actually invoked.
const ChatWindow = React.lazy(() => import('../chat/ChatWindow'))
const TranslateWindow = React.lazy(() => import('../translate/TranslateWindow'))

// Size-stable fallback: the shell (input bar / footer) renders synchronously
// around it, so the brief local-chunk load must not collapse the layout.
const LazyBranchFallback = () => <div className="flex-1" />

const logger = loggerService.withContext('QuickAssistantView')

type MiniRoute = 'home' | 'chat' | 'translate' | 'summary' | 'explanation'

const supportsVoicePlayback = (route: MiniRoute) => route === 'chat' || route === 'summary' || route === 'explanation'

const EMPTY_INPUTS: CherryUIMessage[] = []

export function finalizeReply(msg: CherryUIMessage): CherryUIMessage {
  if (!msg.parts) return msg
  let changed = false
  const newParts = msg.parts.map((part) => {
    if ((part.type !== 'text' && part.type !== 'reasoning') || part.state !== 'streaming') return part

    changed = true
    if (part.type === 'text') return { ...part, state: 'done' as const }

    const cherry = readCherryMeta(part)
    const startedAt = cherry?.startedAt
    const thinkingMs = cherry?.thinkingMs

    let patch: Partial<CherryReasoningMeta> = {}
    if (typeof startedAt === 'number' && Number.isFinite(startedAt) && typeof thinkingMs !== 'number') {
      patch = { thinkingMs: Math.round(Math.max(0, Date.now() - startedAt)) }
    }

    return withCherryMeta({ ...part, state: 'done' }, patch)
  })
  return changed ? { ...msg, parts: newParts } : msg
}

// A reply Main synthesized before its first chunk has no metadata; its execution still names the dispatched model.
function withExecutionModel(message: CherryUIMessage, executionId: string): CherryUIMessage {
  const modelId = getProviderModelId(executionId as ExecutionId)
  if (message.metadata?.modelId || !modelId) return message
  return { ...message, metadata: { ...message.metadata, modelId } }
}

interface QuickAssistantViewProps {
  draggable?: boolean
  windowControls?: {
    setPinned: (pinned: boolean) => void
    hide: () => void
    subscribeShown: (onShown: () => void) => () => void
  }
}

const QuickAssistantView: FC<QuickAssistantViewProps> = ({ draggable = false, windowControls }) => {
  const [readClipboardAtStartup] = usePreference('feature.quick_assistant.read_clipboard_at_startup')
  const [quickAssistantId] = usePreference('feature.quick_assistant.assistant_id')
  const [autoReadEnabled] = usePreference('feature.voice.auto_read.enabled')
  const [windowStyle] = usePreference('ui.window_style')
  const { theme } = useTheme()
  const { t } = useTranslation()

  const [route, setRoute] = useState<MiniRoute>('home')
  const [requestClipboard, setRequestClipboard] = useState<string | null>(null)
  const [userInputText, setUserInputText] = useState('')
  const [previewText, setPreviewText] = useState('')
  const [translationClipboard, setTranslationClipboard] = useState('')
  const clipboardText = route === 'translate' ? translationClipboard : previewText
  const [isPinned, setIsPinnedState] = useState(false)

  const setIsPinned = useCallback(
    (next: boolean) => {
      windowControls?.setPinned(next)
      setIsPinnedState(next)
    },
    [windowControls]
  )

  const viewRef = useRef<HTMLDivElement>(null)
  const clipboardReadId = useRef(0)
  const submittedReadId = useRef(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const featureMenusRef = useRef<FeatureMenusRef>(null)

  const { quickModel: quickApiModel } = useDefaultModel()
  const {
    assistant: chosenAssistant,
    model: chosenApiModel,
    error: assistantError
  } = useAssistant(quickAssistantId ?? '')
  const isAssistantMode = Boolean(quickAssistantId) && !isDataApiResourceNotFoundError(assistantError, 'Assistant')
  const currentAssistant = isAssistantMode ? chosenAssistant : undefined
  const currentModel = isAssistantMode ? chosenApiModel : quickApiModel

  // Lease a temporary topic for the quick-assistant conversation.
  // Lifecycle is tied to this component; resetting the conversation drops and leases a new one.
  const {
    topicId: temporaryTopicId,
    ready: isTopicReady,
    reset: resetTemporaryTopic
  } = useTemporaryTopic({ enabled: !isAssistantMode || !!currentAssistant, assistantId: currentAssistant?.id })

  const requestText = useMemo(() => {
    const trimmedUserInput = userInputText.trim()
    const context = requestClipboard ?? clipboardText
    if (!context) return trimmedUserInput
    if (!trimmedUserInput || context === trimmedUserInput) return context
    return `${context}\n\n${trimmedUserInput}`
  }, [clipboardText, requestClipboard, userInputText])

  const [isPreparing, setIsPreparing] = useState(false)
  const [flowError, setFlowError] = useState<{
    message: string
    cause: unknown
    providerId?: string
    modelId?: string
  } | null>(null)
  // Doctor resolves the failed model from the provider and its local model id.
  const failedModel = useMemo<{ providerId?: string; modelId?: string }>(
    () =>
      currentModel ? { providerId: currentModel.providerId, modelId: parseUniqueModelId(currentModel.id).modelId } : {},
    [currentModel]
  )
  // A failure belongs to the model it was sent with, even if settings change while it runs.
  const sentModelRef = useRef(failedModel)
  const { providers } = useProviders()
  // Built-in providers show their localized label; a custom one shows the name the user gave it.
  const providerDisplayName = useCallback(
    (providerId: string | undefined) => {
      if (!providerId) return t('error.notice.provider_fallback')
      const labelKey = getProviderLabelKey(providerId, '')
      if (labelKey) return t(labelKey)
      return providers?.find((provider) => provider.id === providerId)?.name ?? providerId
    },
    [providers, t]
  )
  // The card shows a localized conclusion; the provider's raw text stays in Details.
  const summarizeFlowError = useCallback(
    (cause: unknown) => {
      const sentModel = sentModelRef.current
      const serialized = serializeToastError(cause)
      const { category, i18nKey } = classifyError(serialized, sentModel.providerId)
      // A sign-in failure names the provider that must re-authenticate, not necessarily the chat model's.
      const provider = providerDisplayName(
        getProviderAuthenticationFailure(serialized)?.providerId ?? sentModel.providerId
      )
      const message = category === 'unknown' ? t('error.diagnosis.unknown') : t(i18nKey, { provider })
      return { message, cause, ...sentModel }
    },
    [providerDisplayName, t]
  )

  const [inputs, setInputs] = useState<{ topicId: string; messages: CherryUIMessage[] }>()
  const {
    projection,
    sendMessage,
    stop: stopChat
  } = useProjectedStream(temporaryTopicId ?? '', (_err, cause, executionId) => {
    setIsPreparing(false)
    // A failed execution already shows its error card in the reply; a second notice would repeat it.
    if (!executionId) setFlowError(summarizeFlowError(cause))
  })

  // The reply's error card records the same quick-assistant occurrence as the flow notice.
  const openReplyErrorDetail = useCallback<NonNullable<MessageListActions['openErrorDetail']>>(
    ({ message, error, localizedErrorMessage }) => {
      // Main may resolve the model itself, so the reply's own model outranks the send-time snapshot.
      const replyModel = getMessageListItemModel(message)
      const failedModel = replyModel
        ? { providerId: replyModel.provider, modelId: replyModel.id }
        : sentModelRef.current
      const open = () => {
        void import('@renderer/services/AppErrorDetailService')
          .then(({ buildInlineErrorDetailRequest }) =>
            openLoadedErrorDetail(
              buildInlineErrorDetailRequest({
                error,
                source: 'quickAssistant',
                operation: 'quick_assistant.send',
                ...(localizedErrorMessage ? { message: localizedErrorMessage } : {}),
                ...failedModel,
                recordId: message.id
              })
            )
          )
          .catch(() => showDetailOpenFailed(open))
      }
      open()
    },
    []
  )

  // Local inputs and projected assistant messages share the existing message list.
  const { activeExecutions, isPending } = useTopicStreamStatus(temporaryTopicId ?? '')
  const [lastCompletedVoiceMessage, setLastCompletedVoiceMessage] = useState<CherryUIMessage | null>(null)
  const voiceScopeGenerationRef = useRef(0)
  const voiceScopeTopicRef = useRef(temporaryTopicId)
  const voiceExecutionContextsRef = useRef(
    new Map<string, { topicId: string; generation: number; eligible: boolean }>()
  )

  useEffect(() => {
    if (voiceScopeTopicRef.current === temporaryTopicId) return
    setInputs(undefined)
    setIsPreparing(false)
    voiceScopeTopicRef.current = temporaryTopicId
    voiceScopeGenerationRef.current += 1
    voiceExecutionContextsRef.current.clear()
    setLastCompletedVoiceMessage(null)
  }, [temporaryTopicId])

  useEffect(() => {
    if (!temporaryTopicId || voiceScopeTopicRef.current !== temporaryTopicId) return
    for (const execution of activeExecutions) {
      const key = `${execution.executionId}:${execution.attemptId}`
      if (voiceExecutionContextsRef.current.has(key)) continue
      voiceExecutionContextsRef.current.set(key, {
        topicId: temporaryTopicId,
        generation: voiceScopeGenerationRef.current,
        eligible: supportsVoicePlayback(route)
      })
    }
  }, [activeExecutions, route, temporaryTopicId])

  const handleExecutionFinish = useCallback(
    (executionId: string, { attemptId, message, isAbort, isError }: ExecutionFinishEvent) => {
      const key = `${executionId}:${attemptId}`
      const context = voiceExecutionContextsRef.current.get(key)
      if (!context) return
      voiceExecutionContextsRef.current.delete(key)
      if (context.topicId !== temporaryTopicId || context.generation !== voiceScopeGenerationRef.current) {
        return
      }

      void autoReadService.consume({
        enabled: autoReadEnabled,
        message,
        attemptId,
        isAbort,
        isError,
        eligible: context.eligible
      })

      if (
        context.eligible &&
        message.role === 'assistant' &&
        !isAbort &&
        !isError &&
        getTextFromParts(message.parts ?? []).trim()
      ) {
        setLastCompletedVoiceMessage(message)
      }
    },
    [autoReadEnabled, temporaryTopicId]
  )
  const topicId = temporaryTopicId ?? ''
  const [transcript, setTranscript] = useState<{
    topicId: string
    replies: Map<string, { attemptId: number; message: CherryUIMessage }>
  }>()
  const [clearedThrough, setClearedThrough] = useState(0)
  const latestAttempt = useRef(0)
  for (const execution of activeExecutions) latestAttempt.current = Math.max(latestAttempt.current, execution.attemptId)
  for (const execution of projection?.executions ?? [])
    latestAttempt.current = Math.max(latestAttempt.current, execution.attemptId)
  useTopicSpeech(topicId, activeExecutions, autoReadEnabled, (executionId, event) => {
    const context = voiceExecutionContextsRef.current.get(`${executionId}:${event.attemptId}`)
    if (
      !context ||
      context.topicId !== temporaryTopicId ||
      context.generation !== voiceScopeGenerationRef.current ||
      event.attemptId <= clearedThrough
    )
      return
    autoReadService.update({ ...event, enabled: autoReadEnabled, eligible: context.eligible, scope: topicId })
  })
  useTopicCompletion(topicId, activeExecutions, (executionId, event) => {
    if (event.attemptId <= clearedThrough) return
    latestAttempt.current = Math.max(latestAttempt.current, event.attemptId)
    setTranscript((previous) => {
      const saved = previous?.topicId === topicId ? previous.replies : undefined
      if ((saved?.get(event.message.id)?.attemptId ?? 0) >= event.attemptId) return previous
      const replies = new Map(saved)
      replies.set(event.message.id, {
        attemptId: event.attemptId,
        message: finalizeReply(withExecutionModel(event.message, executionId))
      })
      return { topicId, replies }
    })
    handleExecutionFinish(executionId, event)
  })

  const { allAssistants, activeMessageId } = useMemo(() => {
    const replies = new Map(transcript?.topicId === topicId ? transcript.replies : undefined)
    let activeMessageId: string | undefined
    for (const { execution, message } of projectedReplies(projection, activeExecutions)) {
      if (execution.attemptId <= clearedThrough || (replies.get(message.id)?.attemptId ?? 0) >= execution.attemptId)
        continue
      replies.set(message.id, {
        attemptId: execution.attemptId,
        message: withExecutionModel(message, execution.executionId)
      })
      if (execution.status === 'active') activeMessageId = message.id
    }
    return { allAssistants: Array.from(replies.values(), ({ message }) => message), activeMessageId }
  }, [transcript, topicId, projection, activeExecutions, clearedThrough])

  useEffect(() => {
    if (isPending) setIsPreparing(false)
  }, [isPending])

  const userMessages = inputs?.topicId === topicId ? inputs.messages : EMPTY_INPUTS
  const partsByMessageId = useMemo<Record<string, CherryMessagePart[]>>(() => {
    const next: Record<string, CherryMessagePart[]> = {}
    for (const message of [...userMessages, ...allAssistants]) {
      next[message.id] = message.parts ?? []
    }
    return next
  }, [allAssistants, userMessages])

  const displayMessages = useMemo<CherryUIMessage[]>(() => {
    const out: CherryUIMessage[] = []
    const turns = Math.max(userMessages.length, allAssistants.length)
    for (let i = 0; i < turns; i++) {
      const u = userMessages[i]
      if (u) {
        out.push(u)
      }
      const a = allAssistants[i]
      if (a) {
        out.push({
          ...a,
          metadata: {
            ...a.metadata,
            status: a.id === activeMessageId && isPending ? 'pending' : 'success'
          }
        })
      }
    }
    return out
  }, [userMessages, allAssistants, activeMessageId, isPending])

  const messageItems = useMemo(
    () =>
      displayMessages.map((message) =>
        toMessageListItem(message, {
          assistantId: currentAssistant?.id,
          topicId: temporaryTopicId ?? ''
        })
      ),
    [currentAssistant?.id, displayMessages, temporaryTopicId]
  )

  const latestAssistantUIMsg = useMemo(() => allAssistants[allAssistants.length - 1], [allAssistants])

  const content = useMemo(
    () => (latestAssistantUIMsg ? getTextFromParts(latestAssistantUIMsg.parts as CherryMessagePart[]) : ''),
    [latestAssistantUIMsg]
  )

  const isStreaming = isPending

  const clear = useCallback(() => {
    void stopChat()
    setInputs(undefined)
    setTranscript(undefined)
    setClearedThrough(latestAttempt.current)
    setFlowError(null)
    setIsPreparing(false)
  }, [stopChat])

  const isLoading = isPreparing || isStreaming
  const isOutputted = messageItems.some((message) => message.role === 'assistant')
  const dictationTargetId =
    temporaryTopicId && (route === 'home' || route === 'chat') ? `quick-assistant-input:${temporaryTopicId}` : undefined

  useEffect(() => {
    if (!temporaryTopicId || !dictationTargetId) return

    return voiceTargetManager.bind({
      targetId: dictationTargetId,
      owner: window,
      sourceEntityId: temporaryTopicId,
      captureReplaceRange: () => {
        const input = inputRef.current
        if (!input || input.selectionStart === null || input.selectionEnd === null) return null
        return { from: input.selectionStart, to: input.selectionEnd }
      },
      replaceRange: ({ from, to }, text) => {
        const input = inputRef.current
        if (!input || from < 0 || to < from || to > input.value.length) return false
        const next = `${input.value.slice(0, from)}${text}${input.value.slice(to)}`
        const caret = from + text.length
        setUserInputText(next)
        queueMicrotask(() => inputRef.current?.setSelectionRange(caret, caret))
        return true
      }
    })
  }, [dictationTargetId, temporaryTopicId])

  useEffect(() => {
    if (route === 'home') {
      setRequestClipboard(null)
      setFlowError(null)
      clear()
    }
  }, [route, clear])

  const focusInput = useCallback(() => {
    inputRef.current?.focus()
  }, [])

  const readClipboard = useCallback(async () => {
    const readId = ++clipboardReadId.current
    let text = ''
    if (readClipboardAtStartup && document.hasFocus()) {
      try {
        text = await navigator.clipboard.readText()
      } catch (clipboardError) {
        logger.warn('Failed to read clipboard:', clipboardError as Error)
      }
    }
    if (readId !== clipboardReadId.current) return
    const freshText = text.trim()
    setPreviewText(freshText)
    // A submission owns its translation, while Home still needs the completed preview.
    if (readId !== submittedReadId.current) setTranslationClipboard(freshText)
  }, [readClipboardAtStartup])

  const clearClipboard = useCallback(async () => {
    clipboardReadId.current++
    setRequestClipboard((current) => (current === null ? null : ''))
    setPreviewText('')
    focusInput()
  }, [focusInput])

  const onWindowShow = useEffectEvent(async () => {
    // Home actions can submit before the new clipboard read settles.
    setPreviewText('')
    await readClipboard()
    focusInput()
  })

  useEffect(() => windowControls?.subscribeShown(onWindowShow), [windowControls])

  useEffect(() => {
    void readClipboard()
  }, [readClipboard])

  // The input box and inline UI Buttons both send through this, so a Button keeps the chosen model.
  const submitText = useCallback(
    async (text: string) => {
      if (!isTopicReady || !temporaryTopicId) return false
      setFlowError(null)
      setIsPreparing(true)
      sentModelRef.current = failedModel
      const input: CherryUIMessage = { id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] }
      setInputs((previous) => ({
        topicId: temporaryTopicId,
        messages: previous?.topicId === temporaryTopicId ? [...previous.messages, input] : [input]
      }))
      const options = !isAssistantMode && currentModel ? { body: { mentionedModels: [currentModel.id] } } : undefined
      if (!(await sendMessage({ text }, options))) {
        // Rejected turns never get a reply. Keeping one would shift every later answer by one question.
        setInputs((previous) =>
          previous?.topicId === temporaryTopicId
            ? { ...previous, messages: previous.messages.filter((message) => message.id !== input.id) }
            : previous
        )
        return false
      }
      setRequestClipboard('')
      return true
    },
    [currentModel, failedModel, isAssistantMode, isTopicReady, sendMessage, temporaryTopicId]
  )

  const handleSendMessage = useCallback(
    async (prompt?: string) => {
      if (isEmpty(requestText)) return
      if (!isTopicReady || !temporaryTopicId) return

      // A clipboard-only question is an editable draft, not independent context.
      const clipboardOnlyQuestion = !prompt && !userInputText.trim()
      const draft = clipboardOnlyQuestion ? requestText : userInputText
      if (clipboardOnlyQuestion) setUserInputText(draft)
      const context = clipboardText === userInputText.trim() ? '' : clipboardText
      setRequestClipboard((current) => (clipboardOnlyQuestion ? '' : (current ?? context)))
      try {
        if (await submitText([prompt, requestText].filter(Boolean).join('\n\n'))) {
          setUserInputText((current) => (current === draft ? '' : current))
        }
      } catch (streamError) {
        const resolvedError = streamError instanceof Error ? streamError : new Error('An error occurred')
        setIsPreparing(false)
        setFlowError(summarizeFlowError(streamError))
        logger.error('Error fetching result:', resolvedError)
      }
    },
    [clipboardText, isTopicReady, requestText, submitText, summarizeFlowError, temporaryTopicId, userInputText]
  )

  const handlePause = useCallback(() => {
    void stopChat()
  }, [stopChat])

  const resetConversation = useCallback(() => {
    // Drop the current temporary topic and let useTemporaryTopic lease a fresh one.
    voiceScopeGenerationRef.current += 1
    voiceScopeTopicRef.current = null
    voiceExecutionContextsRef.current.clear()
    setLastCompletedVoiceMessage(null)
    resetTemporaryTopic()
    clear()
  }, [clear, resetTemporaryTopic])

  const handleEsc = useCallback(() => {
    if (isLoading) {
      handlePause()
      return
    }

    if (route === 'home') {
      windowControls?.hide()
      return
    }

    resetConversation()
    featureMenusRef.current?.resetSelectedIndex()
    setFlowError(null)
    setRoute('home')
    setUserInputText('')
  }, [windowControls, handlePause, isLoading, resetConversation, route])

  const handleCopy = useCallback(() => {
    if (!content) return
    void navigator.clipboard.writeText(content)
    toast.success(t('message.copy.success'))
  }, [content, t])

  const handleReadAloud = useCallback(() => {
    if (isLoading || !lastCompletedVoiceMessage?.parts) return
    void readMessageAloud({
      messageId: lastCompletedVoiceMessage.id,
      parts: lastCompletedVoiceMessage.parts,
      focusOnClose: focusInput
    })
  }, [focusInput, isLoading, lastCompletedVoiceMessage])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.key === 'Process') {
      return
    }

    switch (e.code) {
      case 'Enter':
      case 'NumpadEnter':
        if (isLoading) return
        e.preventDefault()
        if (requestText) {
          if (route === 'home') {
            featureMenusRef.current?.useFeature()
          } else {
            setRoute('chat')
            void handleSendMessage()
            focusInput()
          }
        }
        break
      case 'Backspace':
        if (userInputText.length === 0) {
          void clearClipboard()
        }
        break
      case 'ArrowUp':
        if (route === 'home') {
          e.preventDefault()
          featureMenusRef.current?.prevFeature()
        }
        break
      case 'ArrowDown':
        if (route === 'home') {
          e.preventDefault()
          featureMenusRef.current?.nextFeature()
        }
        break
      case 'Escape':
        handleEsc()
        break
    }
  }

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setUserInputText(e.target.value)
  }

  const backgroundColor = useMemo(() => {
    if (!isMac) {
      return 'var(--popover)'
    }
    if (isMac && windowStyle === 'transparent' && theme === ThemeMode.light) {
      return 'transparent'
    }
    return 'var(--background)'
  }, [windowStyle, theme])

  const inputPlaceholder = useMemo(() => {
    if (clipboardText && route === 'home') {
      return t('quickAssistant.input.placeholder.title')
    }
    return t('quickAssistant.input.placeholder.empty', {
      model: currentAssistant?.name ?? currentModel?.name ?? ''
    })
  }, [clipboardText, route, t, currentAssistant, currentModel])

  const baseFooterProps = useMemo(
    () => ({
      route,
      loading: isLoading,
      onEsc: handleEsc,
      setIsPinned,
      isPinned,
      shortcutScopeRef: windowControls ? undefined : viewRef
    }),
    [route, isLoading, handleEsc, setIsPinned, isPinned, windowControls]
  )

  switch (route) {
    case 'chat':
    case 'summary':
    case 'explanation':
      return (
        <div
          ref={viewRef}
          data-ui="quick-assistant.view"
          className={containerClassName(draggable)}
          style={{ backgroundColor }}>
          {route === 'chat' && (currentAssistant || currentModel) && (
            <>
              <InputBar
                text={userInputText}
                model={currentModel}
                placeholder={inputPlaceholder}
                loading={isLoading}
                inputRef={inputRef}
                dictationTargetId={dictationTargetId}
                handleKeyDown={handleKeyDown}
                handleChange={handleChange}
              />
              <Separator className="my-2.5" />
            </>
          )}
          {['summary', 'explanation'].includes(route) && (
            <div className="mt-2.5">
              <ClipboardPreview clipboardText={clipboardText} clearClipboard={clearClipboard} t={t} />
            </div>
          )}
          <Suspense fallback={<LazyBranchFallback />}>
            <ChatWindow
              draggable={draggable}
              route={route}
              assistant={currentAssistant ?? null}
              isOutputted={isOutputted || Boolean(flowError)}
              messages={messageItems}
              partsByMessageId={partsByMessageId}
              sendMessage={submitText}
              openErrorDetail={openReplyErrorDetail}
            />
          </Suspense>
          {flowError && (
            <ErrorNotice
              variant="inline"
              className="mb-3"
              title={flowError.message}
              detail={
                <ErrorDetailAction
                  error={flowError.cause}
                  message={flowError.message}
                  source="quickAssistant"
                  operation="quick_assistant.send"
                  providerId={flowError.providerId}
                  modelId={flowError.modelId}
                />
              }
            />
          )}

          <Separator className="my-2.5" />
          <Footer
            key="footer"
            {...baseFooterProps}
            onCopy={handleCopy}
            onReadAloud={lastCompletedVoiceMessage ? handleReadAloud : undefined}
          />
        </div>
      )

    case 'translate':
      return (
        <div
          ref={viewRef}
          data-ui="quick-assistant.view"
          className={containerClassName(draggable)}
          style={{ backgroundColor }}>
          <Suspense fallback={<LazyBranchFallback />}>
            <TranslateWindow text={requestText} />
          </Suspense>
          <Separator className="my-2.5" />
          <Footer key="footer" {...baseFooterProps} />
        </div>
      )

    default:
      return (
        <div
          ref={viewRef}
          data-ui="quick-assistant.view"
          className={containerClassName(draggable)}
          style={{ backgroundColor }}>
          {(currentAssistant || currentModel) && (
            <InputBar
              text={userInputText}
              model={currentModel}
              placeholder={inputPlaceholder}
              loading={isLoading}
              inputRef={inputRef}
              dictationTargetId={dictationTargetId}
              handleKeyDown={handleKeyDown}
              handleChange={handleChange}
            />
          )}
          <Separator className="my-2.5" />
          <ClipboardPreview clipboardText={clipboardText} clearClipboard={clearClipboard} t={t} />
          {/* Padding keeps the feature rows' halos inside this clip; the margin cancels it. */}
          <main className="-m-[3px] flex flex-1 flex-col overflow-hidden p-[3px]">
            <FeatureMenus
              setRoute={(nextRoute) => {
                if (nextRoute === 'translate') {
                  submittedReadId.current = clipboardReadId.current
                  setTranslationClipboard(clipboardText)
                }
                setRoute(nextRoute)
              }}
              onSendMessage={handleSendMessage}
              text={requestText}
              ref={featureMenusRef}
            />
          </main>
          <Separator className="my-2.5" />
          <Footer
            key="footer"
            {...baseFooterProps}
            canUseBackspace={userInputText.length > 0 || clipboardText.length === 0}
            clearClipboard={clearClipboard}
          />
        </div>
      )
  }
}

const containerClassName = (draggable: boolean) =>
  cn(
    'flex h-full w-full flex-1 flex-col px-2.5 py-2',
    draggable ? '[-webkit-app-region:drag]' : '[-webkit-app-region:no-drag]'
  )

export default QuickAssistantView
