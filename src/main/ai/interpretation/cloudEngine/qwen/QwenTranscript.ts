import { isDone, type TextState, type Utterance } from '../cloudLink'
import type { QwenEvent } from './qwenEvents'

/** An answer takes a few seconds at most. One that never comes must not keep its utterance open for ever. */
const ANSWER_LIMIT_MS = 20_000
/** Enough to recognise an event that comes after its utterance or its translation was given up. */
const MAX_REMEMBERED = 200

interface Translation {
  originalId?: string
  text: string
  state: TextState
}

/**
 * Puts the events of one connection together. Original and translation have IDs of their own, and the event that
 * links them can arrive after the first words of either.
 */
export class QwenTranscript {
  private readonly utterances = new Map<string, Utterance>()
  private readonly translations = new Map<string, Translation>()
  /** The translation of each response, for a response that ends without naming it. */
  private readonly responses = new Map<string, string>()
  private readonly endedAt = new Map<string, number>()
  private readonly over = new Set<string>()
  private lastEndMs = 0

  constructor(private readonly publish: (utterance: Utterance) => void) {}

  apply(event: QwenEvent): void {
    switch (event.type) {
      case 'input_audio_buffer.speech_started':
        this.update(event.item_id, {
          startMs: event.audio_start_ms,
          ...(event.speaker_id != null && { speaker: `${event.speaker_id}` })
        })
        return
      case 'input_audio_buffer.speech_stopped':
        this.lastEndMs = event.audio_end_ms
        this.expectAnswer(event.item_id)
        this.update(event.item_id, { endMs: event.audio_end_ms })
        return
      case 'conversation.item.input_audio_transcription.delta':
        this.update(event.item_id, {
          original: (this.utterances.get(event.item_id)?.original ?? '') + event.delta
        })
        return
      case 'conversation.item.input_audio_transcription.completed':
        this.expectAnswer(event.item_id)
        this.update(event.item_id, {
          original: event.transcript,
          originalState: 'complete',
          ...(isLanguage(event.language) && { language: event.language }),
          // Nothing was said, so nothing will be translated.
          ...(!event.transcript.trim() && { translationState: 'complete' })
        })
        return
      case 'conversation.item.input_audio_transcription.failed':
        this.expectAnswer(event.item_id)
        this.update(event.item_id, { originalState: 'failed' })
        return
      case 'conversation.item.created':
        if (event.item.role === 'assistant' && event.previous_item_id) {
          if (this.over.has(event.previous_item_id)) return this.forget(event.item.id)
          this.translate(event.item.id, { originalId: event.previous_item_id })
        }
        return
      case 'response.text.delta':
        if (this.over.has(event.item_id)) return
        this.responses.set(event.response_id, event.item_id)
        this.translate(event.item_id, { text: (this.translations.get(event.item_id)?.text ?? '') + event.delta })
        return
      case 'response.text.done':
        if (this.over.has(event.item_id)) return
        // Also sent when a translation was interrupted. Only the end of the response says whether it is complete.
        this.responses.set(event.response_id, event.item_id)
        this.translate(event.item_id, { text: event.text })
        return
      case 'response.done': {
        const { id, status, output } = event.response
        const itemId = output?.[0]?.id ?? this.responses.get(id)
        this.responses.delete(id)
        if (!itemId || this.over.has(itemId)) return
        const isComplete = status === 'completed' && !!this.translations.get(itemId)?.text
        this.translate(itemId, { state: isComplete ? 'complete' : 'failed' })
      }
    }
  }

  /** Gives up on answers that are long overdue. */
  checkOverdue(): void {
    for (const [id, endedAt] of this.endedAt) {
      if (performance.now() - endedAt >= ANSWER_LIMIT_MS) this.giveUp(id)
    }
  }

  private expectAnswer(id: string): void {
    if (!this.over.has(id) && !this.endedAt.has(id)) this.endedAt.set(id, performance.now())
  }

  private giveUp(id: string): void {
    const { originalState, translationState } = this.utterances.get(id)!
    this.update(id, {
      originalState: originalState === 'open' ? 'failed' : originalState,
      translationState: translationState === 'open' ? 'failed' : translationState
    })
    for (const [itemId, { originalId }] of this.translations) {
      if (originalId === id) this.forget(itemId)
    }
  }

  /** Drops a translation that nobody waits for any more, with all that has arrived of it. */
  private forget(itemId: string): void {
    this.translations.delete(itemId)
    for (const [responseId, answer] of this.responses) if (answer === itemId) this.responses.delete(responseId)
    this.ignore(itemId)
  }

  private ignore(id: string): void {
    this.over.add(id)
    if (this.over.size > MAX_REMEMBERED) this.over.delete(this.over.values().next().value!)
  }

  private translate(itemId: string, change: Partial<Translation>): void {
    const translation = { text: '', state: 'open' as TextState, ...this.translations.get(itemId), ...change }
    this.translations.set(itemId, translation)
    const { originalId, text, state } = translation
    // It is already over, or it never began: both leave nothing to translate.
    if (state !== 'open' && (!originalId || !this.utterances.has(originalId))) this.translations.delete(itemId)
    if (!originalId || !this.utterances.has(originalId)) return
    this.update(originalId, { translation: text, translationState: state })
    if (state !== 'open') this.translations.delete(itemId)
  }

  private update(id: string, change: Partial<Utterance>): void {
    if (this.over.has(id)) return
    const before = this.utterances.get(id)
    const utterance: Utterance = {
      id,
      startMs: this.lastEndMs,
      original: '',
      originalState: 'open',
      translation: '',
      translationState: 'open',
      ...before,
      ...change
    }
    if (isDone(utterance)) {
      this.utterances.delete(id)
      this.endedAt.delete(id)
      this.ignore(id)
    } else {
      this.utterances.set(id, utterance)
    }
    this.publish(utterance)
  }
}

const isLanguage = (language?: string | null): language is string => !!language && /^[a-z]{2,3}$/.test(language)
