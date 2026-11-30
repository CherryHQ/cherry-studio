import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'
import type { ExecutionContentUpdate } from '@renderer/types/message'
import { getTextFromParts, joinMessageText } from '@renderer/utils/message/partsHelpers'
import { SpeechInputKind, SpeechOutputKind } from '@shared/ai/voice'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'
import type { CherryUIMessage } from '@shared/data/types/message'
import type { VoiceErrorReason } from '@shared/ipc/errors/voice'

import { IncrementalReadableText } from './incrementalReadableText'
import { normalizeReadableText } from './readableText'
import { speechPlaybackService } from './SpeechPlaybackService'
import { SpeechTextInput } from './SpeechTextInput'
import { VoiceDomainError, voiceService } from './VoiceService'

const MAX_COMPLETION_KEYS = 256
type AutoReadFailure = VoiceErrorReason | 'text_limit'

type AutoReadPlayback = Pick<typeof speechPlaybackService, 'start' | 'stopAutoRead'>

export interface AutoReadCompletion {
  readonly enabled: boolean
  readonly message: CherryUIMessage
  readonly attemptId: number
  readonly isAbort: boolean
  readonly isError: boolean
  readonly eligible?: boolean
  readonly scope?: string
}

type AutoReadUpdate = ExecutionContentUpdate & Pick<AutoReadCompletion, 'enabled' | 'eligible' | 'scope'>

export type AutoReadResult =
  | { status: 'started'; key: string }
  | {
      status: 'skipped'
      key: string
      reason:
        | 'duplicate'
        | 'disabled'
        | 'ineligible'
        | 'aborted'
        | 'error'
        | 'empty'
        | 'too_short'
        | 'busy'
        | 'too_long'
    }
  | { status: 'failed'; key: string; reason: VoiceErrorReason }

interface AutoReadServiceOptions {
  supportsStreaming?: () => Promise<boolean>
  playback?: AutoReadPlayback
  reportError?: (reason: AutoReadFailure) => void
  minChars?: number
}

function normalizeMinChars(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return getDefaultValue('feature.voice.auto_read.min_chars')
  return Math.max(0, Math.floor(value))
}

function countReadableChars(text: string): number {
  return normalizeReadableText(text).replace(/\s+/g, '').length
}

const errorTranslationKeys: Partial<Record<AutoReadFailure, string>> = {
  text_limit: 'settings.voice.auto_read.text_limit',
  model_required: 'settings.voice.status.unconfigured',
  voice_unavailable: 'settings.voice.status.voice_unavailable',
  unsupported: 'settings.voice.status.unsupported',
  asset_required: 'settings.voice.status.asset_required',
  operation_failed: 'settings.voice.status.operation_failed'
}

function reportAutoReadError(reason: AutoReadFailure): void {
  const key = errorTranslationKeys[reason] ?? 'settings.voice.status.operation_failed'
  toast.error(i18n.t(key))
}

interface StreamingRead {
  readonly key: string
  readonly scope?: string
  readonly messageId: string
  readonly controller: AbortController
  readonly parser: IncrementalReadableText
  readonly input: SpeechTextInput
  text: string
  bufferedText: string
  bufferedChars: number
  parts?: Map<string, { text: string; next?: string }>
  firstTextPartId?: string
  lastTextPartId?: string
  final: boolean
  fallback: boolean
  checked: boolean
  started: boolean
  version: number
  outcome?: AutoReadResult
  draining?: Promise<void>
}

async function supportsTextStreaming(): Promise<boolean> {
  const [preferences, catalog] = await Promise.all([
    voiceService.readSpeechPreferenceInput(),
    voiceService.listModels()
  ])
  const model = catalog.models.find((model) => model.id === (preferences.modelId ?? catalog.defaultSpeechModelId))
  return (
    model?.voiceCapabilities.speech?.some(
      (operation) => operation.input === SpeechInputKind.TextStream && operation.output === SpeechOutputKind.PcmStream
    ) ?? false
  )
}

export class AutoReadService {
  readonly #playback: AutoReadPlayback
  readonly #reportError: (reason: AutoReadFailure) => void
  readonly #completionKeys = new Set<string>()
  #enabled: boolean | undefined
  #minChars: number
  readonly #streams = new Map<string, StreamingRead>()
  readonly #supportsStreaming: () => Promise<boolean>

  constructor(options: AutoReadServiceOptions = {}) {
    this.#supportsStreaming = options.supportsStreaming ?? supportsTextStreaming
    this.#playback = options.playback ?? speechPlaybackService
    this.#reportError = options.reportError ?? reportAutoReadError
    this.#minChars = normalizeMinChars(options.minChars)
  }

  setMinChars(minChars: number): void {
    this.#minChars = normalizeMinChars(minChars)
  }

  async setEnabled(enabled: boolean): Promise<void> {
    const wasEnabled = this.#enabled
    this.#enabled = enabled
    if (wasEnabled === true && !enabled) {
      for (const record of this.#streams.values()) this.#cancel(record)
      try {
        await this.#playback.stopAutoRead()
      } catch {
        this.#reportError('operation_failed')
      }
    }
  }

  update(input: AutoReadUpdate): void {
    if (input.type !== 'snapshot') return this.#changeText(input)
    const key = `auto-read:${input.message.id}:${input.attemptId}`
    if (this.#completionKeys.has(key)) return
    if (!input.enabled || this.#enabled === false || input.eligible === false || input.message.role !== 'assistant') {
      const record = this.#streams.get(key)
      if (record) this.#cancel(record)
      if (!input.enabled || this.#enabled === false || record) this.#claim(key)
      return
    }
    let record = this.#streams.get(key)
    if (!record) {
      if (this.#streams.size >= 8) {
        this.#claim(key)
        return
      }
      record = {
        key,
        scope: input.scope,
        messageId: input.message.id,
        controller: new AbortController(),
        parser: new IncrementalReadableText(),
        input: new SpeechTextInput(),
        text: '',
        bufferedText: '',
        bufferedChars: 0,
        final: false,
        fallback: false,
        checked: false,
        started: false,
        version: 0
      }
      this.#streams.set(key, record)
      const owned = record
      void owned.input.closed.then(() => {
        if (this.#streams.get(key) === owned) {
          this.#claim(key)
          this.#streams.delete(key)
        }
      })
    }
    if (record.final || record.fallback) return
    record.parts = undefined
    record.lastTextPartId = undefined
    record.firstTextPartId = undefined
    const ids = input.message.partIds
    if (ids || input.message.parts.length === 0) {
      const parts: NonNullable<StreamingRead['parts']> = new Map()
      for (const [index, part] of input.message.parts.entries()) {
        if (part.type === 'text') {
          const id = ids![index]
          if (record.lastTextPartId) parts.get(record.lastTextPartId)!.next = id
          else record.firstTextPartId = id
          parts.set(id, { text: part.text })
          record.lastTextPartId = id
        }
      }
      record.parts = parts
      record.text = joinMessageText([...parts.values()].map((part) => part.text))
    } else record.text = getTextFromParts(input.message.parts ?? [])
    this.#updated(record)
  }

  #changeText(input: Exclude<AutoReadUpdate, { type: 'snapshot' }>): void {
    const record = this.#streams.get(`auto-read:${input.messageId}:${input.attemptId}`)
    if (!record || record.final || record.fallback) return
    if (!input.enabled || input.eligible === false || this.#enabled === false) {
      this.#cancel(record)
      return
    }
    const parts = record.parts
    if (!parts) return
    const slot = parts.get(input.partId)
    if (input.type === 'text-open') {
      if (slot) return
      const after = input.afterTextPartId && parts.get(input.afterTextPartId)
      if (input.afterTextPartId && !after) return
      const next = after ? after.next : record.firstTextPartId
      parts.set(input.partId, { text: '', next })
      if (after) after.next = input.partId
      else record.firstTextPartId = input.partId
      if (!next) record.lastTextPartId = input.partId
      return
    }
    if (!slot || (input.type === 'text-append' && (slot.text.length !== input.offset || !input.text))) return
    const previous = slot.text
    slot.text = input.type === 'text-append' ? previous + input.text : input.text
    if (input.type === 'text-correct' || record.lastTextPartId !== input.partId) {
      const ordered: string[] = []
      for (let id = record.firstTextPartId; id; id = parts.get(id)!.next) ordered.push(parts.get(id)!.text)
      record.text = joinMessageText(ordered)
    } else if (previous.trim()) record.text += input.text
    else if (input.text.trim()) record.text += record.text ? `\n\n${slot.text}` : slot.text
    this.#updated(record)
  }

  #updated(record: StreamingRead): void {
    if (record.text.length > 20_000) {
      this.#cancel(record)
      this.#reportError('text_limit')
      return
    }
    record.version++
    this.#drain(record)
  }

  cancelScope(scope: string): void {
    for (const record of this.#streams.values()) if (record.scope === scope) this.#cancel(record)
  }

  #cancel(record: StreamingRead): void {
    this.#claim(record.key)
    this.#streams.delete(record.key)
    record.controller.abort()
    record.input.cancel()
  }

  #drain(record: StreamingRead): void {
    if (record.draining || record.fallback) return
    let drainedVersion = record.version
    record.draining = (async () => {
      if (!record.checked) {
        record.fallback = !(await this.#supportsStreaming())
        record.checked = true
        if (record.fallback) return
      }
      while (!record.controller.signal.aborted) {
        const version = record.version
        drainedVersion = version
        const text = record.parser.update(record.text, record.final)
        if (record.started) {
          if (text) record.input.push(text)
        } else {
          if (text) {
            record.bufferedText += text
            record.bufferedChars = countReadableChars(record.parser.committedSource)
          }
          if (record.bufferedText && record.bufferedChars >= this.#minChars) {
            const initialText = record.bufferedText
            record.bufferedText = ''
            record.started = true
            const result = await this.#playback.start({
              text: initialText,
              textInput: record.input,
              signal: record.controller.signal,
              trigger: 'auto_read',
              mode: 'selection',
              sourceLabel: 'message',
              sourceEntityId: record.messageId
            })
            if (result.status !== 'started') {
              record.outcome = { status: 'skipped', key: record.key, reason: 'too_long' }
              this.#cancel(record)
              return
            }
            if (record.controller.signal.aborted) return
          }
        }
        if (version !== record.version) continue
        if (record.final) {
          this.#claim(record.key)
          if (record.started) {
            record.input.finish()
          } else {
            record.outcome = {
              status: 'skipped',
              key: record.key,
              reason: record.bufferedText ? 'too_short' : 'empty'
            }
            this.#cancel(record)
          }
        }
        return
      }
    })()
      .catch((error: unknown) => {
        this.#cancel(record)
        const reason =
          error instanceof RangeError
            ? 'text_limit'
            : error instanceof VoiceDomainError
              ? error.reason
              : 'operation_failed'
        record.outcome =
          reason === 'text_limit' || reason === 'aborted' || reason === 'busy'
            ? { status: 'skipped', key: record.key, reason: reason === 'text_limit' ? 'too_long' : reason }
            : { status: 'failed', key: record.key, reason }
        if (reason !== 'aborted' && reason !== 'busy') this.#reportError(reason)
      })
      .finally(() => {
        record.draining = undefined
        if (
          !record.controller.signal.aborted &&
          !record.fallback &&
          this.#streams.get(record.key) === record &&
          record.version !== drainedVersion
        ) {
          this.#drain(record)
        }
      })
  }

  async consume(input: AutoReadCompletion): Promise<AutoReadResult> {
    const key = `auto-read:${input.message.id}:${input.attemptId}`
    const record = this.#streams.get(key)
    if (record && !record.final) {
      if (input.isAbort || input.isError || !input.enabled || input.eligible === false) {
        this.#cancel(record)
        return { status: 'skipped', key, reason: input.isAbort ? 'aborted' : input.isError ? 'error' : 'disabled' }
      }
      record.text = getTextFromParts(input.message.parts ?? [])
      record.parts = undefined
      record.final = true
      record.version++
      if (record.draining) await record.draining
      if (!record.fallback && !record.controller.signal.aborted) {
        this.#drain(record)
        await record.draining
      }
      if (record.outcome) return record.outcome
      if (record.controller.signal.aborted) return { status: 'skipped', key, reason: 'aborted' }
      if (!record.fallback)
        return record.started ? { status: 'started', key } : { status: 'skipped', key, reason: 'empty' }
      this.#streams.delete(key)
      record.input.cancel()
    }
    if (this.#completionKeys.has(key)) return { status: 'skipped', key, reason: 'duplicate' }
    this.#claim(key)

    if (!input.enabled || this.#enabled === false) return { status: 'skipped', key, reason: 'disabled' }
    if (input.eligible === false || input.message.role !== 'assistant') {
      return { status: 'skipped', key, reason: 'ineligible' }
    }
    if (input.isAbort) return { status: 'skipped', key, reason: 'aborted' }
    if (input.isError) return { status: 'skipped', key, reason: 'error' }

    const text = getTextFromParts(input.message.parts ?? [])
    try {
      const readableChars = countReadableChars(text)
      if (readableChars === 0) return { status: 'skipped', key, reason: 'empty' }
      if (readableChars < this.#minChars) return { status: 'skipped', key, reason: 'too_short' }

      const result = await this.#playback.start({
        text,
        trigger: 'auto_read',
        mode: 'document',
        confirmed: false,
        sourceLabel: 'message',
        sourceEntityId: input.message.id
      })
      if (result.status === 'started') return { status: 'started', key }
      return { status: 'skipped', key, reason: 'too_long' }
    } catch (error) {
      const reason = error instanceof VoiceDomainError ? error.reason : 'operation_failed'
      if (reason === 'busy' || reason === 'aborted') return { status: 'skipped', key, reason }
      this.#reportError(reason)
      return { status: 'failed', key, reason }
    }
  }

  #claim(key: string): void {
    this.#completionKeys.add(key)
    if (this.#completionKeys.size <= MAX_COMPLETION_KEYS) return
    const oldest = this.#completionKeys.values().next().value
    if (oldest) this.#completionKeys.delete(oldest)
  }
}

export const autoReadService = new AutoReadService()
