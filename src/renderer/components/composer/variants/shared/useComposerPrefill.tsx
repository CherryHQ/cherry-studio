import type { RefObject } from 'react'
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Checkbox, ControlRow } from '@cherrystudio/ui'
import { cacheService } from '@renderer/data/CacheService'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { popup } from '@renderer/services/popup'
import type { CacheComposerDraftBase } from '@shared/data/cache/cacheValueTypes'

import { useComposerLayerActive } from '../../ComposerContext'
import type { ComposerSurfaceActions } from '../../ComposerSurfaceRuntime'
import type { ComposerSerializedDraft } from '../../tokens'

type PrefillActions = Pick<ComposerSurfaceActions, 'getDraft' | 'focus'>

type ComposerPrefillOptions = {
  topicId: string
  enabled: boolean
  revision?: object
  hiddenDraft?: CacheComposerDraftBase
  replaceDraft: (text: string) => void
}

// An empty queue editor can still cover a draft that the replacement would overwrite.
export function hasDraftToReplace(visible: ComposerSerializedDraft, stored?: CacheComposerDraftBase) {
  return Boolean(
    visible.text.trim() ||
    visible.tokens.length ||
    stored?.text.trim() ||
    stored?.tokens.length ||
    stored?.files.length ||
    stored?.knowledgeBaseIds.length
  )
}

/**
 * Puts `text` into the composer of the conversation `topicId` (an Assistant topic id, or an Agent
 * session's topic id). A non-empty draft is replaced only after the user confirms, unless they chose
 * not to be asked again.
 */
export function requestComposerPrefill(topicId: string, text: string) {
  pendingPrefills.set(topicId, text)
  void EventEmitter.emit(EVENT_NAMES.PREFILL_COMPOSER, { topicId, text })
}

// A conversation opened just to receive the text has no composer yet; it takes the text once it mounts.
const pendingPrefills = new Map<string, string>()

/**
 * Applies {@link requestComposerPrefill} requests addressed to this composer. `EventEmitter` is
 * window-wide, so the payload's `topicId` must match — otherwise every mounted composer would take it.
 */
export function useComposerPrefill(
  actionsRef: RefObject<PrefillActions>,
  { topicId, enabled, revision, hiddenDraft, replaceDraft }: ComposerPrefillOptions
): void {
  const { t } = useTranslation()
  const layerActive = useComposerLayerActive()
  const dontAskId = useId()

  const generation = useRef(0)
  useLayoutEffect(
    () => () => {
      generation.current++
    },
    [enabled, hiddenDraft, layerActive, revision, topicId]
  )

  const prefill = useEffectEvent(async (text: string) => {
    const target = generation.current
    const draft = actionsRef.current.getDraft()
    const focusComposer = () => {
      if (generation.current === target) actionsRef.current.focus('end')
    }
    if (hasDraftToReplace(draft, hiddenDraft) && !cacheService.getPersist('ui.composer.prefill_confirm_hidden')) {
      let hideNextTime = false
      const confirmed = await popup.confirm({
        title: t('chat.input.prefill.replace_title'),
        content: (
          <div className="flex flex-col gap-3">
            <span>{t('chat.input.prefill.replace_content')}</span>
            <ControlRow
              as="div"
              control={
                <Checkbox id={dontAskId} size="sm" onCheckedChange={(checked) => (hideNextTime = checked === true)} />
              }>
              <label htmlFor={dontAskId} className="cursor-pointer text-foreground">
                {t('chat.input.prefill.dont_ask_again')}
              </label>
            </ControlRow>
          </div>
        ),
        okText: t('chat.input.prefill.replace'),
        focusOnClose: focusComposer
      })
      if (!confirmed || generation.current !== target) return
      // Only a confirmed replace remembers the choice; cancelling keeps asking.
      if (hideNextTime) cacheService.setPersist('ui.composer.prefill_confirm_hidden', true)
    }
    replaceDraft(text)
    focusComposer()
  })

  useEffect(() => {
    if (!enabled || !layerActive) return
    const pending = pendingPrefills.get(topicId)
    if (pending !== undefined) {
      pendingPrefills.delete(topicId)
      void prefill(pending)
    }
    return EventEmitter.on(EVENT_NAMES.PREFILL_COMPOSER, (payload) => {
      const request = payload as { topicId?: string; text?: string } | undefined
      if (typeof request?.text !== 'string' || request.topicId !== topicId) return
      pendingPrefills.delete(topicId)
      void prefill(request.text)
    })
  }, [enabled, layerActive, topicId])
}
