import { isEmpty } from 'es-toolkit/compat'
import type { FC } from 'react'
import React, { Suspense, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Separator } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { toMessageListItem } from '@renderer/components/chat/messages/utils/messageListItem'
import { useAssistant } from '@renderer/hooks/useAssistant'
import { useDefaultModel } from '@renderer/hooks/useModel'
import { useProjectedStream } from '@renderer/hooks/useStreamCommands'
import { useTemporaryTopic } from '@renderer/hooks/useTemporaryTopic'
import { useTheme } from '@renderer/hooks/useTheme'
import { useTopicCompletion } from '@renderer/hooks/useTopicCompletion'
import { useTopicSpeech } from '@renderer/hooks/useTopicSpeech'
import { useTopicStreamStatus } from '@renderer/hooks/useTopicStreamStatus'
import { toast } from '@renderer/services/toast'
import { autoReadService, readMessageAloud, voiceTargetManager } from '@renderer/services/voice'
import type { ExecutionFinishEvent } from '@renderer/types/message'
import { getTextFromParts } from '@renderer/utils/message/partsHelpers'
import { projectedReplies } from '@renderer/utils/message/projectedReplies'
import { isMac } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'
import { isDataApiResourceNotFoundError } from '@shared/data/api/errors'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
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

interface QuickAssistantViewProps {
  draggable?: boolean
  windowControls?: {
    setPinned: (pinned: boolean) => void
    hide: () => void
    subscribeShown: (onShown: () => void) => () => void
  }
}

interface QuickAssistantActionsDeps {
  autoReadEnabled: boolean
  clipboardText: string
  content: string
  currentModel: { id: string; name?: string } | undefined
  isAssistantMode: boolean
  isLoading: boolean
  isTopicReady: boolean
  lastCompletedVoiceMessage: CherryUIMessage | null
  readClipboardAtStartup: boolean
  requestText: string
  route: MiniRoute
  temporaryTopicId: string | null
  userInputText: string
  windowControls: QuickAssistantViewProps['windowControls']
  clipboardReadId: React.RefObject<number>
  submittedReadId: React.RefObject<number>
  inputRef: React.RefObject<HTMLInputElement | null>
  featureMenusRef: React.RefObject<FeatureMenusRef | null>
  latestAttempt: React.RefObject<number>
  voiceScopeGenerationRef: React.RefObject<number>
  voiceScopeTopicRef: React.RefObject<string | null | undefined>
  voiceExecutionContextsRef: React.RefObject<Map<string, { topicId: string; generation: number; eligible: boolean }>>
  sendMessage: ReturnType<typeof useProjectedStream>['sendMessage']
  stopChat: ReturnType<typeof useProjectedStream>['stop']
  resetTemporaryTopic: () => void
  setIsPinnedState: React.Dispatch<React.SetStateAction<boolean>>
  setInputs: React.Dispatch<React.SetStateAction<{ topicId: string; messages: CherryUIMessage[] } | undefined>>
  setTranscript: React.Dispatch<
    React.SetStateAction<
      { topicId: string; replies: Map<string, { attemptId: number; message: CherryUIMessage }> } | undefined
    >
  >
  setClearedThrough: React.Dispatch<React.SetStateAction<number>>
  setFlowError: React.Dispatch<React.SetStateAction<string | null>>
  setIsPreparing: React.Dispatch<React.SetStateAction<boolean>>
  setLastCompletedVoiceMessage: React.Dispatch<React.SetStateAction<CherryUIMessage | null>>
  setPreviewText: React.Dispatch<React.SetStateAction<string>>
  setTranslationClipboard: React.Dispatch<React.SetStateAction<string>>
  setRequestClipboard: React.Dispatch<React.SetStateAction<string | null>>
  setRoute: React.Dispatch<React.SetStateAction<MiniRoute>>
  setUserInputText: React.Dispatch<React.SetStateAction<string>>
  t: (key: string) => string
}

function createQuickAssistantActions(depsRef: { current: QuickAssistantActionsDeps }) {
  const setIsPinned = (next: boolean) => {
    const { setIsPinnedState, windowControls } = depsRef.current
    windowControls?.setPinned(next)
    setIsPinnedState(next)
  }

  const handleExecutionFinish = (
    executionId: string,
    { attemptId, message, isAbort, isError }: ExecutionFinishEvent
  ) => {
    const {
      autoReadEnabled,
      setLastCompletedVoiceMessage,
      temporaryTopicId,
      voiceExecutionContextsRef,
      voiceScopeGenerationRef
    } = depsRef.current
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
  }

  const clear = () => {
    const { latestAttempt, setClearedThrough, setFlowError, setInputs, setIsPreparing, setTranscript, stopChat } =
      depsRef.current
    void stopChat()
    setInputs(undefined)
    setTranscript(undefined)
    setClearedThrough(latestAttempt.current)
    setFlowError(null)
    setIsPreparing(false)
  }

  const focusInput = () => {
    depsRef.current.inputRef.current?.focus()
  }

  const readClipboard = async () => {
    const { clipboardReadId, readClipboardAtStartup, setPreviewText, setTranslationClipboard, submittedReadId } =
      depsRef.current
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
  }

  const clearClipboard = async () => {
    const { clipboardReadId, setPreviewText, setRequestClipboard } = depsRef.current
    clipboardReadId.current++
    setRequestClipboard((current) => (current === null ? null : ''))
    setPreviewText('')
    focusInput()
  }

  // The input box and inline UI Buttons both send through this, so a Button keeps the chosen model.
  const submitText = async (text: string) => {
    const {
      currentModel,
      isAssistantMode,
      isTopicReady,
      sendMessage,
      setFlowError,
      setInputs,
      setIsPreparing,
      setRequestClipboard,
      temporaryTopicId
    } = depsRef.current
    if (!isTopicReady || !temporaryTopicId) return false
    setFlowError(null)
    setIsPreparing(true)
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
  }

  const handleSendMessage = async (prompt?: string) => {
    const {
      clipboardText,
      isTopicReady,
      requestText,
      setFlowError,
      setIsPreparing,
      setRequestClipboard,
      setUserInputText,
      temporaryTopicId,
      userInputText
    } = depsRef.current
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
      setFlowError(resolvedError.message)
      logger.error('Error fetching result:', resolvedError)
    }
  }

  const handlePause = () => {
    void depsRef.current.stopChat()
  }

  const resetConversation = () => {
    const {
      resetTemporaryTopic,
      setLastCompletedVoiceMessage,
      voiceExecutionContextsRef,
      voiceScopeGenerationRef,
      voiceScopeTopicRef
    } = depsRef.current
    // Drop the current temporary topic and let useTemporaryTopic lease a fresh one.
    voiceScopeGenerationRef.current += 1
    voiceScopeTopicRef.current = null
    voiceExecutionContextsRef.current.clear()
    setLastCompletedVoiceMessage(null)
    resetTemporaryTopic()
    clear()
  }

  const handleEsc = () => {
    const { featureMenusRef, isLoading, route, setFlowError, setRoute, setUserInputText, windowControls } =
      depsRef.current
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
  }

  const handleCopy = () => {
    const { content, t } = depsRef.current
    if (!content) return
    void navigator.clipboard.writeText(content)
    toast.success(t('message.copy.success'))
  }

  const handleReadAloud = () => {
    const { isLoading, lastCompletedVoiceMessage } = depsRef.current
    if (isLoading || !lastCompletedVoiceMessage?.parts) return
    void readMessageAloud({
      messageId: lastCompletedVoiceMessage.id,
      parts: lastCompletedVoiceMessage.parts,
      focusOnClose: focusInput
    })
  }

  return {
    setIsPinned,
    handleExecutionFinish,
    clear,
    focusInput,
    readClipboard,
    clearClipboard,
    submitText,
    handleSendMessage,
    handlePause,
    resetConversation,
    handleEsc,
    handleCopy,
    handleReadAloud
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
  const [flowError, setFlowError] = useState<string | null>(null)

  const [inputs, setInputs] = useState<{ topicId: string; messages: CherryUIMessage[] }>()
  const {
    projection,
    sendMessage,
    stop: stopChat
  } = useProjectedStream(temporaryTopicId ?? '', (err) => {
    setIsPreparing(false)
    setFlowError(err.message)
  })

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

  const topicId = temporaryTopicId ?? ''
  const [transcript, setTranscript] = useState<{
    topicId: string
    replies: Map<string, { attemptId: number; message: CherryUIMessage }>
  }>()
  const [clearedThrough, setClearedThrough] = useState(0)
  const latestAttempt = useRef(0)
  const renderedLatestAttempt = useMemo(() => {
    let maxAttempt = 0
    for (const execution of activeExecutions) maxAttempt = Math.max(maxAttempt, execution.attemptId)
    for (const execution of projection?.executions ?? []) maxAttempt = Math.max(maxAttempt, execution.attemptId)
    return maxAttempt
  }, [activeExecutions, projection?.executions])

  useLayoutEffect(() => {
    latestAttempt.current = Math.max(latestAttempt.current, renderedLatestAttempt)
  }, [renderedLatestAttempt])

  const { allAssistants, activeMessageId } = useMemo(() => {
    const replies = new Map(transcript?.topicId === topicId ? transcript.replies : undefined)
    let activeMessageId: string | undefined
    for (const { execution, message } of projectedReplies(projection, activeExecutions)) {
      if (execution.attemptId <= clearedThrough || (replies.get(message.id)?.attemptId ?? 0) >= execution.attemptId)
        continue
      replies.set(message.id, { attemptId: execution.attemptId, message })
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
  const isLoading = isPreparing || isStreaming
  const isOutputted = messageItems.some((message) => message.role === 'assistant')
  const dictationTargetId =
    temporaryTopicId && (route === 'home' || route === 'chat') ? `quick-assistant-input:${temporaryTopicId}` : undefined

  const [depsRef] = useState<{ current: QuickAssistantActionsDeps }>(() => ({
    current: {
      autoReadEnabled,
      clipboardText,
      content,
      currentModel,
      isAssistantMode,
      isLoading,
      isTopicReady,
      lastCompletedVoiceMessage,
      readClipboardAtStartup,
      requestText,
      route,
      temporaryTopicId,
      userInputText,
      windowControls,
      clipboardReadId,
      submittedReadId,
      inputRef,
      featureMenusRef,
      latestAttempt,
      voiceScopeGenerationRef,
      voiceScopeTopicRef,
      voiceExecutionContextsRef,
      sendMessage,
      stopChat,
      resetTemporaryTopic,
      setIsPinnedState,
      setInputs,
      setTranscript,
      setClearedThrough,
      setFlowError,
      setIsPreparing,
      setLastCompletedVoiceMessage,
      setPreviewText,
      setTranslationClipboard,
      setRequestClipboard,
      setRoute,
      setUserInputText,
      t
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      autoReadEnabled,
      clipboardText,
      content,
      currentModel,
      isAssistantMode,
      isLoading,
      isTopicReady,
      lastCompletedVoiceMessage,
      readClipboardAtStartup,
      requestText,
      route,
      temporaryTopicId,
      userInputText,
      windowControls,
      clipboardReadId,
      submittedReadId,
      inputRef,
      featureMenusRef,
      latestAttempt,
      voiceScopeGenerationRef,
      voiceScopeTopicRef,
      voiceExecutionContextsRef,
      sendMessage,
      stopChat,
      resetTemporaryTopic,
      setIsPinnedState,
      setInputs,
      setTranscript,
      setClearedThrough,
      setFlowError,
      setIsPreparing,
      setLastCompletedVoiceMessage,
      setPreviewText,
      setTranslationClipboard,
      setRequestClipboard,
      setRoute,
      setUserInputText,
      t
    }
  }, [
    autoReadEnabled,
    clipboardText,
    content,
    currentModel,
    depsRef,
    isAssistantMode,
    isLoading,
    isTopicReady,
    lastCompletedVoiceMessage,
    readClipboardAtStartup,
    requestText,
    resetTemporaryTopic,
    route,
    sendMessage,
    stopChat,
    t,
    temporaryTopicId,
    userInputText,
    windowControls
  ])
  const [actions] = useState(() => createQuickAssistantActions(depsRef))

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
      replies.set(event.message.id, { attemptId: event.attemptId, message: finalizeReply(event.message) })
      return { topicId, replies }
    })
    actions.handleExecutionFinish(executionId, event)
  })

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
      actions.clear()
    }
  }, [actions, route, stopChat])

  const onWindowShow = useEffectEvent(async () => {
    // Home actions can submit before the new clipboard read settles.
    setPreviewText('')
    await actions.readClipboard()
    actions.focusInput()
  })

  useEffect(() => windowControls?.subscribeShown(onWindowShow), [windowControls])

  useEffect(() => {
    void actions.readClipboard()
  }, [actions, readClipboardAtStartup])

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
            void actions.handleSendMessage()
            actions.focusInput()
          }
        }
        break
      case 'Backspace':
        if (userInputText.length === 0) {
          void actions.clearClipboard()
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
        actions.handleEsc()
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
      onEsc: actions.handleEsc,
      setIsPinned: actions.setIsPinned,
      isPinned,
      shortcutScopeRef: windowControls ? undefined : viewRef
    }),
    [actions, route, isLoading, isPinned, windowControls]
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
              <ClipboardPreview clipboardText={clipboardText} clearClipboard={actions.clearClipboard} t={t} />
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
              sendMessage={actions.submitText}
            />
          </Suspense>
          {flowError && (
            <div className="mb-3 rounded border border-error-border bg-error-subtle px-3 py-2 text-[13px] break-all text-error-subtle-foreground">
              {flowError}
            </div>
          )}

          <Separator className="my-2.5" />
          <Footer
            key="footer"
            {...baseFooterProps}
            onCopy={actions.handleCopy}
            onReadAloud={lastCompletedVoiceMessage ? actions.handleReadAloud : undefined}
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
          <ClipboardPreview clipboardText={clipboardText} clearClipboard={actions.clearClipboard} t={t} />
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
              onSendMessage={actions.handleSendMessage}
              text={requestText}
              ref={featureMenusRef}
            />
          </main>
          <Separator className="my-2.5" />
          <Footer
            key="footer"
            {...baseFooterProps}
            canUseBackspace={userInputText.length > 0 || clipboardText.length === 0}
            clearClipboard={actions.clearClipboard}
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
