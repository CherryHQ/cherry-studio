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
import type { ComposerSerializedDraft, ComposerSerializedToken } from '../../tokens'

type PrefillActions = Pick<ComposerSurfaceActions, 'getDraft' | 'focus'>

type ComposerPrefillOptions = {
  topicId: string
  enabled: boolean
  revision?: object
  hiddenDraft?: CacheComposerDraftBase
  replaceDraft: (draft: ComposerSerializedDraft) => void
}

export interface ComposerPrefill extends Pick<ComposerSerializedDraft, 'text'> {
  /** Skill chips whose prompt text is part of `text`. */
  tokens?: ComposerSerializedToken[]
  /** Texts that earlier requests of the same caller left. A draft that is still one of them is not the user's. */
  ownTexts?: readonly string[]
  /** Leaves a draft of the user alone instead of asking to replace it. */
  onlyOwn?: boolean
  /** Moves the focus into the composer. On by default. */
  focus?: boolean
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

/** Skill chips come with the text, while a file or folder chip shows that the user added something. */
const isOwnDraft = ({ text, tokens }: ComposerSerializedDraft, ownTexts: readonly string[] = []) =>
  ownTexts.includes(text) && tokens.every((token) => token.kind === 'skill')

/**
 * Puts a text into the composer of the conversation `topicId` (an Assistant topic id, or an Agent
 * session's topic id). A non-empty draft is replaced only after the user confirms, unless they chose
 * not to be asked again.
 */
export function requestComposerPrefill(topicId: string, request: string | ComposerPrefill) {
  const prefill = typeof request === 'string' ? { text: request } : request
  pendingPrefills.set(topicId, prefill)
  void EventEmitter.emit(EVENT_NAMES.PREFILL_COMPOSER, { topicId, ...prefill })
}

// A conversation opened just to receive the text has no composer yet; it takes the text once it mounts.
const pendingPrefills = new Map<string, ComposerPrefill>()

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

  const prefill = useEffectEvent(async ({ text, tokens = [], ownTexts, onlyOwn, focus = true }: ComposerPrefill) => {
    const target = generation.current
    const draft = actionsRef.current.getDraft()
    const focusComposer = () => {
      if (focus && generation.current === target) actionsRef.current.focus('end')
    }
    const isUserDraft = hasDraftToReplace(draft, hiddenDraft) && (hiddenDraft || !isOwnDraft(draft, ownTexts))
    if (isUserDraft && onlyOwn) return
    if (isUserDraft && !cacheService.getPersist('ui.composer.prefill_confirm_hidden')) {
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
    replaceDraft({ text, tokens })
    // A chip renders at once, so `focusComposer` would already take this replacement for a newer draft.
    if (focus) actionsRef.current.focus('end')
  })

  useEffect(() => {
    if (!enabled || !layerActive) return
    const pending = pendingPrefills.get(topicId)
    if (pending !== undefined) {
      pendingPrefills.delete(topicId)
      void prefill(pending)
    }
    return EventEmitter.on(EVENT_NAMES.PREFILL_COMPOSER, (payload) => {
      const request = payload as (Partial<ComposerPrefill> & { topicId?: string }) | undefined
      if (typeof request?.text !== 'string' || request.topicId !== topicId) return
      pendingPrefills.delete(topicId)
      void prefill({ ...request, text: request.text })
    })
  }, [enabled, layerActive, topicId])
}
