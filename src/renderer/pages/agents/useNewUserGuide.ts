import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { agentSkillToComposerToken } from '@renderer/components/composer/variants/agentComposerTokens'
import {
  type ComposerPrefill,
  requestComposerPrefill
} from '@renderer/components/composer/variants/shared/useComposerPrefill'
import { ipcApi } from '@renderer/ipc'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import {
  NEW_USER_GUIDE_TASKS,
  type NewUserGuideChoice,
  type NewUserGuideStepChoice,
  type NewUserGuideTask,
  type NewUserGuideView
} from '@shared/ai/newUserGuide'
import type { CherryUIMessage } from '@shared/data/types/message'

const logger = loggerService.withContext('useNewUserGuide')

/** A preset line appears after a short pause, so the user sees that somebody answers. */
const TYPING_MS = 700

const isTask = (choice: NewUserGuideChoice): choice is NewUserGuideTask =>
  NEW_USER_GUIDE_TASKS.some((task) => task === choice)

interface UseNewUserGuideInput {
  /** Undefined turns the hook off, for conversations that can never hold the guide. */
  sessionId?: string
  messages: CherryUIMessage[]
  isRunning: boolean
  sendMessage: (message: { text: string }) => Promise<unknown> | void
}

export interface NewUserGuide {
  /** The conversation without a preset line that is still being typed. */
  messages: CherryUIMessage[]
  isTyping: boolean
  choices: NewUserGuideView['choices']
  isTaskSent: boolean
  choose: (choice: NewUserGuideChoice, options: { keepFocus: boolean }) => Promise<void>
  dismiss: () => Promise<void>
}

export function useNewUserGuide({
  sessionId,
  messages,
  isRunning,
  sendMessage
}: UseNewUserGuideInput): NewUserGuide | undefined {
  const [language] = usePreference('app.language')
  const [snapshot, setSnapshot] = useState<{ sessionId: string; view: NewUserGuideView | null }>()
  /** IDs known when a line was asked for. A preset line outside of them is still being typed. */
  const [knownIds, setKnownIds] = useState<ReadonlySet<string>>()
  const messagesRef = useRef(messages)
  const openSessionIdRef = useRef(sessionId)
  useLayoutEffect(() => {
    messagesRef.current = messages
    openSessionIdRef.current = sessionId
  }, [messages, sessionId])
  const isChoosingRef = useRef(false)

  const refresh = useCallback(async () => {
    if (!sessionId) return
    try {
      const view = await ipcApi.request('ai.agent.guide.get', { sessionId })
      setSnapshot({ sessionId, view })
    } catch (error) {
      logger.warn('Failed to read the new-user guide', error as Error)
    }
  }, [sessionId])

  useEffect(() => {
    void refresh()
    if (!sessionId) return
    return ipcApi.on('ai.agent.guide.changed', (event) => {
      if (event.sessionId === sessionId) void refresh()
    })
    // Main words the choices in the app language, and the end of a run decides which ones there are.
  }, [refresh, sessionId, language, isRunning])

  const view = snapshot?.sessionId === sessionId ? snapshot?.view : undefined
  const phase = view?.phase

  /** Shows Typing while `answer` stores the next preset line. */
  const withTyping = useCallback(async <T>(answer: () => Promise<T>): Promise<T> => {
    setKnownIds(new Set(messagesRef.current.map(({ id }) => id)))
    try {
      const [result] = await Promise.all([answer(), new Promise((resolve) => setTimeout(resolve, TYPING_MS))])
      return result
    } finally {
      setKnownIds(undefined)
    }
  }, [])

  useEffect(() => {
    if (!sessionId || phase !== 'pending') return
    void withTyping(() => ipcApi.request('ai.agent.guide.greet', { sessionId }))
      .then((next) => setSnapshot({ sessionId, view: next }))
      .catch((error) => logger.warn('Failed to greet the user', error as Error))
  }, [phase, sessionId, withTyping])

  const answer = useCallback(
    async (choice: NewUserGuideStepChoice) => {
      if (!sessionId || !view || isChoosingRef.current) return false
      isChoosingRef.current = true
      try {
        const request = () => ipcApi.request('ai.agent.guide.choose', { sessionId, step: view.step, choice })
        const isAnswered = choice !== 'leave' && choice !== 'dismiss'
        const isAccepted = await (isAnswered ? withTyping(request) : request())
        await refresh()
        return isAccepted
      } catch (error) {
        logger.warn('Failed to record a choice of the new-user guide', error as Error)
        return false
      } finally {
        isChoosingRef.current = false
      }
    },
    [refresh, sessionId, view, withTyping]
  )

  const choose = useCallback<NewUserGuide['choose']>(
    async (choice, { keepFocus }) => {
      if (!sessionId || !view) return
      const topicId = buildAgentSessionTopicId(sessionId)
      const label = view.choices.find(({ id }) => id === choice)?.label ?? ''
      switch (choice) {
        case 'choose_invoices':
          return attachInvoices(topicId)
        case 'choose_folder':
          return attachFolder(topicId)
        case 'change':
          void EventEmitter.emit(EVENT_NAMES.FOCUS_CHAT_COMPOSER, { topicId })
          return
        case 'go_ahead':
          await sendMessage({ text: label })
          return
        case 'leave':
          // `sendMessage` goes to the open conversation, which can be another one by now.
          if ((await answer('leave')) && openSessionIdRef.current === sessionId) await sendMessage({ text: label })
          return
        default:
          if (!(await answer(choice))) return
          requestComposerPrefill(topicId, prefillOf(view, isTask(choice) ? choice : undefined, !keepFocus))
      }
    },
    [answer, sendMessage, sessionId, view]
  )
  const dismiss = useCallback(async () => {
    await answer('dismiss')
  }, [answer])

  const visibleMessages = useMemo(
    () =>
      knownIds
        ? messages.filter(({ id, role, metadata }) => !metadata?.guideLine || role === 'user' || knownIds.has(id))
        : messages,
    [knownIds, messages]
  )

  return useMemo(() => {
    if (!view) return undefined
    const isTyping = knownIds !== undefined
    return {
      messages: visibleMessages,
      isTyping,
      choices: isTyping || isRunning ? [] : view.choices,
      isTaskSent: view.isTaskSent,
      choose,
      dismiss
    }
  }, [choose, dismiss, isRunning, knownIds, view, visibleMessages])
}

/** The text of `task` behind its skill chip, or an empty text that only clears an untouched guide text. */
function prefillOf(view: NewUserGuideView, task: NewUserGuideTask | undefined, focus: boolean): ComposerPrefill {
  const chip = agentSkillToComposerToken(view.skill)
  const withChip = (text: string) => `${chip.promptText} ${text}`
  const ownTexts = Object.values(view.drafts).map(withChip)
  const draft = task && view.drafts[task]
  if (!draft) return { text: '', ownTexts, onlyOwn: true, focus }
  return { text: withChip(draft), tokens: [{ ...chip, index: 0, textOffset: 0 }], ownTexts, focus }
}

async function attachInvoices(topicId: string): Promise<void> {
  const files = await window.api.file.select({
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'PDF', extensions: ['pdf'] }]
  })
  for (const file of files ?? [])
    void EventEmitter.emit(EVENT_NAMES.ATTACH_AGENT_COMPOSER_PATH, { topicId, path: file.path, kind: 'file' })
}

async function attachFolder(topicId: string): Promise<void> {
  const path = await ipcApi.request('file.select_folder', {})
  if (path) void EventEmitter.emit(EVENT_NAMES.ATTACH_AGENT_COMPOSER_PATH, { topicId, path, kind: 'directory' })
}
