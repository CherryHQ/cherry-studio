import type { RefObject } from 'react'
import { useEffect, useEffectEvent, useLayoutEffect } from 'react'
import { useTranslation } from 'react-i18next'

import type { ComposerSurfaceActions } from '@renderer/components/composer/ComposerSurface'
import { formatQuoteTokenPromptText } from '@renderer/components/composer/quoteToken'
import { useCurrentTabId, useIsActiveTab } from '@renderer/hooks/tab'
import { useIpcOn } from '@renderer/ipc'
import { type ComposerReplyDraft, composerReplyDraftService } from '@renderer/services/ComposerReplyDraftService'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { IpcChannel } from '@shared/IpcChannel'
import { formatAgentWebviewAnnotationPrompt } from '@shared/utils/webviewAnnotations'

import { useComposerLayerActive } from '../../ComposerContext'
import type { ComposerDraftToken } from '../../tokens'

export const createQuoteToken = (
  selectedText: string,
  label: string,
  sourceMessageId?: string
): ComposerDraftToken & { kind: 'quote'; promptText: string; description: string } => ({
  ...(sourceMessageId && { sourceMessageId }),
  id: `quote:${Date.now()}:${Math.random().toString(36).slice(2)}`,
  kind: 'quote',
  label,
  description: selectedText,
  promptText: formatQuoteTokenPromptText(selectedText)
})

const ANNOTATION_TOKEN_LABEL_MAX = 32

type QuoteInsertionActions = Pick<ComposerSurfaceActions, 'focus' | 'getDraft' | 'insertToken' | 'replaceDraft'>

/**
 * Inserts external quotes and selections addressed to this active composer.
 */
export function useComposerQuoteInsertion<T extends QuoteInsertionActions>(
  actionsRef: RefObject<T>,
  topicId: string | undefined,
  canSaveReply: boolean
): void {
  const { t } = useTranslation()
  const layerActive = useComposerLayerActive()

  const tabId = useCurrentTabId()
  const isActiveTab = useIsActiveTab()
  const insertQuote = useEffectEvent((selectedText: string, sourceMessageId?: string) => {
    if (selectedText) {
      actionsRef.current.insertToken(
        createQuoteToken(selectedText, t('selection.action.builtin.quote'), sourceMessageId)
      )
    }
  })

  useIpcOn('browser.popout.shared', ({ scope, sessionId, payload }) => {
    const expectedTopicId = scope === 'agent' ? buildAgentSessionTopicId(sessionId) : sessionId
    if (!layerActive || !isActiveTab || topicId !== expectedTopicId) return
    if (payload.kind === 'quote') {
      if (payload.text) {
        actionsRef.current.insertToken(createQuoteToken(payload.text, t('selection.action.builtin.quote')))
      }
      return
    }
    const { annotation, page, updated } = payload
    const promptText = formatAgentWebviewAnnotationPrompt({ annotation, page })
    actionsRef.current.insertToken(
      {
        id: `webview-annotation:${annotation.id}`,
        kind: 'webviewAnnotation',
        label:
          annotation.comment.length > ANNOTATION_TOKEN_LABEL_MAX
            ? `${annotation.comment.slice(0, ANNOTATION_TOKEN_LABEL_MAX)}…`
            : annotation.comment,
        description: promptText,
        promptText
      },
      updated
    )
  })

  const saveReply = useEffectEvent(({ selectedText, text, sourceMessageId }: ComposerReplyDraft) => {
    if (!layerActive || !canSaveReply) return false
    const token = createQuoteToken(selectedText, t('selection.action.builtin.quote'), sourceMessageId)
    const actions = actionsRef.current
    const draft = actions.getDraft()
    const prefix = draft.text ? draft.text + '\n\n' : ''
    const saved = actions.replaceDraft(
      {
        text: `${prefix}${token.promptText}\n${text}`,
        tokens: [...draft.tokens, { ...token, index: draft.tokens.length, textOffset: prefix.length }]
      },
      { emitUpdate: true }
    )
    if (saved) actions.focus('end')
    return saved
  })

  useLayoutEffect(() => {
    if (!layerActive || !canSaveReply || !topicId) return
    return composerReplyDraftService.register(tabId, topicId, (reply) => saveReply(reply))
  }, [canSaveReply, layerActive, tabId, topicId])

  useEffect(() => {
    if (!layerActive) return
    const offIpc = window.electron?.ipcRenderer.on(IpcChannel.App_QuoteToMain, (_, selectedText: string) => {
      insertQuote(selectedText)
    })
    const offSelection = EventEmitter.on(EVENT_NAMES.INSERT_COMPOSER_QUOTE, (payload) => {
      if (!topicId || !payload || typeof payload !== 'object') return
      if (!('topicId' in payload) || payload.topicId !== topicId) return
      if (!('text' in payload) || typeof payload.text !== 'string') return
      const sourceMessageId =
        'sourceMessageId' in payload && typeof payload.sourceMessageId === 'string'
          ? payload.sourceMessageId
          : undefined
      insertQuote(payload.text, sourceMessageId)
    })
    return () => {
      offIpc?.()
      offSelection()
    }
  }, [layerActive, topicId])
}
