import { preferenceService } from '@renderer/data/PreferenceService'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { isVoiceRecognitionOff } from '@renderer/utils/voiceRecognitionPreference'
import {
  isTranscriptionModelId,
  isSpeechModelId,
  TranscriptionLanguageSource,
  MAX_SPEECH_SPEED,
  MIN_SPEECH_SPEED,
  type LocalVoiceModelId,
  type LocalTranscriptionModelId
} from '@shared/ai/localVoice'
import { isCloudVoiceModelId, TranscriptionInputKind, TranscriptionOutputKind } from '@shared/ai/voice'
import type { TranscriptRevision, SpeechPcmChunk } from '@shared/ai/voice'
import type { SpeechStreamEvent, SpeechStreamIdentity } from '@shared/ai/voice'
import type { Model } from '@shared/data/types/model'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { voiceErrorCodes, type VoiceErrorReason } from '@shared/ipc/errors/voice'
import type { voiceRequestSchemas, VoiceSessionEvent, VoiceSessionState } from '@shared/ipc/schemas/voice'
import type { EventPayload, InputFor, OutputFor } from '@shared/ipc/types'

import { enumerateMicrophones, microphoneErrorReason, type MicrophoneDevice } from './microphoneDevices'
import { getDefaultVoiceLanguage } from './voiceLanguage'

type VoiceRoute = keyof typeof voiceRequestSchemas
export type VoiceCommandEvent = Extract<VoiceSessionEvent, { type: 'command' }>
type VoiceStateEvent = Extract<VoiceSessionEvent, { type: 'state' }>

interface VoiceIpc {
  request<R extends VoiceRoute>(
    route: R,
    ...args: InputFor<R> extends void ? [] : [input: InputFor<R>]
  ): Promise<OutputFor<R>>
  on<
    E extends
      | 'ai.voice.session_event'
      | 'ai.voice.stream_event'
      | 'ai.voice.transcript_event'
      | 'ai.voice.realtime_event'
  >(
    event: E,
    callback: (payload: EventPayload<E>) => void
  ): () => void
}

interface VoiceServiceOptions {
  ipc?: VoiceIpc
  ownerWindow?: Window
  createId?: () => string
  readTranscriptionPreferences?: () => Promise<{ modelId: string; language: string }>
  readSpeechPreferences?: () => Promise<{ modelId: string; voice: string; language: string; speed: number }>
}

type SessionReservationKind = 'install' | 'recording' | 'speech'

interface SessionReservation {
  readonly token: symbol
  readonly generation: number
  readonly kind: SessionReservationKind
}

interface PendingAdmission extends SessionReservation {
  readonly revision: number
}

interface SpeechSequence {
  readonly reservationToken: symbol
  readonly chunkCount?: number
  nextChunkIndex?: number
  outputId?: string
  activeSpeechToken?: symbol
  activeReleaseToken?: symbol
}

export interface VoiceOperation<T> {
  readonly sessionId: string
  readonly requestId: string
  readonly result: Promise<T>
}

export type StartRecordingInput = Omit<InputFor<'ai.voice.recording.start'>, 'sessionId' | 'requestId'> & {
  sessionId?: string
  requestId?: string
}

export type CreateRecordingInput = Omit<InputFor<'file.voice_recording.create'>, 'mimeType'>

export type TranscriptionInput = Omit<InputFor<'ai.transcription.generate'>, 'requestId'> & {
  requestId?: string
}

export type SpeechInput = Omit<InputFor<'ai.speech.generate'>, 'sessionId' | 'requestId'> & {
  sessionId?: string
  requestId?: string
}

export type InstallTranscriptionAssetInput = Omit<
  InputFor<'ai.transcription.asset.install'>,
  'sessionId' | 'requestId'
> & {
  sessionId?: string
  requestId?: string
}

export interface StreamingTranscription extends VoiceOperation<{ text: string }> {
  readonly ready: Promise<void>
  write(chunk: SpeechPcmChunk): Promise<void>
  finish(frames: number): Promise<void>
}

export interface ResolvedTranscriptionPreferences {
  readonly streaming?: boolean
  readonly modelId?: Model['id']
  readonly language?: InputFor<'ai.transcription.generate'>['language']
}

export interface ResolvedSpeechPreferences {
  readonly modelId: Model['id']
  readonly voice: string
  readonly language?: string
  readonly speed: number
}

export interface SpeechPreferenceInput {
  readonly modelId?: Model['id']
  readonly voice?: string
  readonly language?: string
  readonly speed: number
}

const reasonByCode = new Map<string, VoiceErrorReason>(
  Object.entries(voiceErrorCodes).map(([reason, code]) => [code, reason as VoiceErrorReason])
)

export class VoiceDomainError extends Error {
  constructor(readonly reason: VoiceErrorReason) {
    super(reason)
    this.name = 'VoiceDomainError'
  }
}

export function toVoiceDomainError(error: unknown): VoiceDomainError {
  if (error instanceof VoiceDomainError) return error
  if (error instanceof Error && error.name === 'AbortError') return new VoiceDomainError('aborted')
  if (error instanceof IpcError) return new VoiceDomainError(reasonByCode.get(error.code) ?? 'operation_failed')
  return new VoiceDomainError('operation_failed')
}

export class VoiceService {
  private readonly ipc: VoiceIpc
  private readonly ownerWindow: Window
  private readonly createId: () => string
  private readonly readTranscriptionPreferences: NonNullable<VoiceServiceOptions['readTranscriptionPreferences']>
  private readonly readSpeechPreferences: NonNullable<VoiceServiceOptions['readSpeechPreferences']>
  private readonly streamListeners = new Set<(event: SpeechStreamEvent) => void>()
  private unsubscribeStream?: () => void
  private readonly stateListeners = new Set<() => void>()
  private readonly commandListeners = new Set<(event: VoiceCommandEvent) => void>()
  private readonly interruptionListeners = new Set<() => void>()
  private readonly reservations = new Map<string, SessionReservation>()
  private readonly tombstones = new Map<string, symbol>()
  private readonly pendingMaterializations = new Map<string, symbol>()
  private readonly pendingAdmissions = new Map<string, PendingAdmission>()
  private readonly speechSequences = new Map<string, SpeechSequence>()
  private readonly commandRevisions = new Map<string, number>()
  private snapshot: VoiceSessionState = { phase: 'idle', revision: 0 }
  private initialization?: { generation: number; promise: Promise<void> }
  private unsubscribeEvent?: () => void
  private subscriptionGeneration?: number
  private currentOwnedSessionId?: string
  private lifecycleGeneration = 0

  constructor(options: VoiceServiceOptions = {}) {
    this.ipc = options.ipc ?? ipcApi
    this.ownerWindow = options.ownerWindow ?? window
    this.createId = options.createId ?? (() => crypto.randomUUID())
    this.readTranscriptionPreferences =
      options.readTranscriptionPreferences ??
      (() =>
        preferenceService.getMultiple({
          modelId: 'feature.voice.recognition.model_id',
          language: 'feature.voice.recognition.language'
        }))
    this.readSpeechPreferences =
      options.readSpeechPreferences ??
      (() =>
        preferenceService.getMultiple({
          modelId: 'feature.voice.speech.model_id',
          voice: 'feature.voice.speech.voice_id',
          language: 'feature.voice.speech.language',
          speed: 'feature.voice.speech.speed'
        }))
  }

  async resolveTranscriptionPreferences(
    captured?: ResolvedTranscriptionPreferences | null
  ): Promise<ResolvedTranscriptionPreferences | null> {
    const input = captured === undefined ? await this.readTranscriptionPreferenceInput() : captured
    if (input === null) return null
    const resolved = await this.resolveTranscriptionConfiguration({
      ...(input.modelId && { modelId: input.modelId }),
      language: input.language
    })
    if (resolved.status.status !== 'ready') throw new VoiceDomainError(resolved.status.reason ?? 'model_required')
    return {
      modelId: resolved.modelId,
      language: resolved.language,
      streaming: resolved.capabilities?.transcription?.some(
        (operation) =>
          operation.input === TranscriptionInputKind.PcmStream && operation.output === TranscriptionOutputKind.Revisions
      )
    }
  }

  async readTranscriptionPreferenceInput(): Promise<ResolvedTranscriptionPreferences | null> {
    const preferences = await this.readTranscriptionPreferences()
    if (isVoiceRecognitionOff(preferences.modelId)) return null
    const storedModelId = preferences.modelId.trim()
    let modelId: Model['id'] | undefined
    if (storedModelId) {
      if (!isTranscriptionModelId(storedModelId) && !isCloudVoiceModelId(storedModelId))
        throw new VoiceDomainError('unsupported')
      modelId = storedModelId
    }
    if (modelId && isCloudVoiceModelId(modelId)) return { modelId }
    const locale = this.optionalLanguage(preferences.language)
    const language: ResolvedTranscriptionPreferences['language'] = locale
      ? { source: TranscriptionLanguageSource.Explicit, locale }
      : {
          source: TranscriptionLanguageSource.Interface,
          locale: getDefaultVoiceLanguage(i18n.resolvedLanguage ?? i18n.language)
        }
    return { modelId, language }
  }

  async readSpeechPreferenceInput(): Promise<SpeechPreferenceInput> {
    const preferences = await this.readSpeechPreferences()
    const storedModelId = preferences.modelId.trim()
    let modelId: Model['id'] | undefined
    if (storedModelId) {
      if (!isSpeechModelId(storedModelId) && !isCloudVoiceModelId(storedModelId))
        throw new VoiceDomainError('unsupported')
      modelId = storedModelId
    }
    if (
      !Number.isFinite(preferences.speed) ||
      preferences.speed < MIN_SPEECH_SPEED ||
      preferences.speed > MAX_SPEECH_SPEED
    ) {
      throw new VoiceDomainError('invalid_request')
    }
    const voice = preferences.voice.trim()
    const language =
      this.optionalLanguage(preferences.language) ?? getDefaultVoiceLanguage(i18n.resolvedLanguage ?? i18n.language)
    return {
      ...(modelId && { modelId }),
      ...(voice && { voice }),
      language,
      speed: preferences.speed
    }
  }

  async resolveSpeechPreferences(): Promise<ResolvedSpeechPreferences> {
    const input = await this.readSpeechPreferenceInput()
    const resolved = await this.resolveSpeechConfiguration({
      ...(input.modelId && { modelId: input.modelId }),
      ...(input.voice && { voice: input.voice }),
      language: input.language,
      speed: input.speed
    })
    if (!resolved.modelId || !resolved.voice || resolved.status.status !== 'ready')
      throw new VoiceDomainError(resolved.status.reason ?? 'voice_unavailable')
    return { modelId: resolved.modelId, voice: resolved.voice, language: resolved.language, speed: resolved.speed }
  }

  resolveTranscriptionConfiguration(
    input: InputFor<'ai.voice.transcription.resolve'> & { modelId?: LocalTranscriptionModelId }
  ): Promise<OutputFor<'ai.voice.transcription.resolve'> & { modelId?: LocalTranscriptionModelId }>
  resolveTranscriptionConfiguration(
    input: InputFor<'ai.voice.transcription.resolve'>
  ): Promise<OutputFor<'ai.voice.transcription.resolve'>>
  resolveTranscriptionConfiguration(input: InputFor<'ai.voice.transcription.resolve'>) {
    return this.invoke(() => this.ipc.request('ai.voice.transcription.resolve', input))
  }

  resolveSpeechConfiguration(input: InputFor<'ai.voice.speech.resolve'>) {
    return this.invoke(() => this.ipc.request('ai.voice.speech.resolve', input))
  }

  initialize(): Promise<void> {
    if (this.initialization) return this.initialization.promise

    const generation = this.lifecycleGeneration

    try {
      this.subscriptionGeneration = generation
      this.unsubscribeStream = this.ipc.on('ai.voice.stream_event', (event) => {
        if (generation === this.lifecycleGeneration) this.streamListeners.forEach((listener) => listener(event))
      })
      this.unsubscribeEvent = this.ipc.on('ai.voice.session_event', (event) => this.handleEvent(generation, event))
      this.ownerWindow.addEventListener('beforeunload', this.handleBeforeUnload)
    } catch (error) {
      this.detach(generation)
      return Promise.reject(toVoiceDomainError(error))
    }

    const initialization = this.invoke(() => this.ipc.request('ai.voice.session.state'))
      .then((state) => {
        if (generation === this.lifecycleGeneration && this.subscriptionGeneration === generation) {
          this.applyState(state)
        }
      })
      .catch((error: unknown) => {
        this.detach(generation)
        if (this.initialization?.generation === generation) this.initialization = undefined
        throw error
      })
    this.initialization = { generation, promise: initialization }
    return initialization
  }

  subscribe = (listener: () => void): (() => void) => {
    this.stateListeners.add(listener)
    return () => this.stateListeners.delete(listener)
  }

  getSnapshot = (): VoiceSessionState => this.snapshot

  subscribeCommands = (listener: (event: VoiceCommandEvent) => void): (() => void) => {
    this.commandListeners.add(listener)
    return () => this.commandListeners.delete(listener)
  }

  subscribeInterruptions = (listener: () => void): (() => void) => {
    this.interruptionListeners.add(listener)
    return () => this.interruptionListeners.delete(listener)
  }

  listModels(): Promise<OutputFor<'ai.voice.models.list'>> {
    return this.invoke(() => this.ipc.request('ai.voice.models.list'))
  }

  describeModel(modelId: string) {
    return this.invoke(() => this.ipc.request('ai.voice.model.describe', { modelId }))
  }

  downloadModel(modelId: LocalVoiceModelId) {
    return this.invoke(() => this.ipc.request('ai.voice.model.download', { modelId }))
  }

  cancelModelDownload(modelId: LocalVoiceModelId) {
    return this.invoke(() => this.ipc.request('ai.voice.model.cancel_download', { modelId }))
  }

  removeModel(modelId: LocalVoiceModelId) {
    return this.invoke(() => this.ipc.request('ai.voice.model.remove', { modelId }))
  }

  listTranscriptionLocales(modelId: LocalTranscriptionModelId): Promise<OutputFor<'ai.transcription.locales.list'>> {
    return this.invoke(() => this.ipc.request('ai.transcription.locales.list', { modelId }))
  }

  getModelStatus(input: InputFor<'ai.voice.model.status'>): Promise<OutputFor<'ai.voice.model.status'>> {
    return this.invoke(() => this.ipc.request('ai.voice.model.status', input))
  }

  listVoices(modelId: Model['id']): Promise<OutputFor<'ai.speech.voices.list'>> {
    return this.invoke(() => this.ipc.request('ai.speech.voices.list', { modelId }))
  }

  installTranscriptionAsset(
    input: InstallTranscriptionAssetInput
  ): VoiceOperation<OutputFor<'ai.transcription.asset.install'>> {
    const { sessionId = this.createId(), requestId = this.createId(), ...payload } = input
    const reservation = this.reserveSession(sessionId, 'install')
    if (!reservation) return this.rejectedOperation(sessionId, requestId, 'busy')
    return {
      sessionId,
      requestId,
      result: this.invoke(() =>
        this.ipc.request('ai.transcription.asset.install', { sessionId, requestId, ...payload })
      ).finally(() => {
        this.releaseReservation(sessionId, reservation.token)
      })
    }
  }

  async testMicrophone(
    signal: AbortSignal,
    deviceId: string | null,
    onReady: (devices: readonly MicrophoneDevice[]) => void,
    onLevel: (level: number) => void
  ): Promise<void> {
    await this.initialize()
    signal.throwIfAborted()
    const operation = this.startRecording({ source: 'settings' })
    const interrupted = new AbortController()
    const lifetime = AbortSignal.any([signal, interrupted.signal])
    const unsubscribe = this.subscribe(() => {
      if (this.snapshot.phase === 'idle' || this.snapshot.sessionId !== operation.sessionId) interrupted.abort()
    })
    const unsubscribeInterruption = this.subscribeInterruptions(() => interrupted.abort())
    let stream: MediaStream | undefined
    let context: AudioContext | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    try {
      await operation.result
      lifetime.throwIfAborted()
      stream = await navigator.mediaDevices.getUserMedia({
        audio: deviceId === null ? true : { deviceId: { exact: deviceId } },
        video: false
      })
      lifetime.throwIfAborted()
      const devices = await enumerateMicrophones()
      lifetime.throwIfAborted()
      context = new AudioContext()
      const analyser = context.createAnalyser()
      analyser.fftSize = 256
      context.createMediaStreamSource(stream).connect(analyser)
      await context.resume()
      lifetime.throwIfAborted()
      onReady(devices)
      const samples = new Float32Array(analyser.fftSize)
      timer = setInterval(() => {
        analyser.getFloatTimeDomainData(samples)
        const rms = Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length)
        onLevel(Math.min(100, Math.round(rms * 400)))
      }, 100)
      await new Promise<void>((resolve, reject) => {
        const stop = () => resolve()
        lifetime.addEventListener('abort', stop, { once: true })
        for (const track of stream!.getTracks())
          track.onended = () => {
            lifetime.removeEventListener('abort', stop)
            reject(new VoiceDomainError('microphone_unavailable'))
          }
        if (lifetime.aborted) stop()
      })
    } catch (error) {
      if (lifetime.aborted) return
      if (error instanceof VoiceDomainError) throw error
      throw new VoiceDomainError(microphoneErrorReason(error))
    } finally {
      unsubscribe()
      unsubscribeInterruption()
      if (timer !== undefined) clearInterval(timer)
      stream?.getTracks().forEach((track) => {
        track.onended = null
        track.stop()
      })
      try {
        await context?.close()
      } finally {
        await this.discardSession(operation.sessionId)
      }
    }
  }

  getMicrophoneStatus(): Promise<OutputFor<'ai.voice.microphone.status'>> {
    return this.invoke(() => this.ipc.request('ai.voice.microphone.status'))
  }

  openSystemVoiceSettings(): Promise<void> {
    return this.invoke(() => this.ipc.request('ai.voice.resources.open_settings'))
  }

  openMicrophoneSettings(): Promise<void> {
    return this.invoke(() => this.ipc.request('ai.voice.microphone.open_settings'))
  }

  startRealtime(input: InputFor<'ai.voice.realtime.start'>, signal?: AbortSignal) {
    return this.invoke(async () => {
      if (signal?.aborted) throw new VoiceDomainError('aborted')
      if (input.reconnect) {
        const { sessionId, modelId, preferWebRtc } = input
        return this.ipc.request('ai.voice.realtime.start', { sessionId, modelId, preferWebRtc, reconnect: true })
      }
      const preferencesPromise = preferenceService.getMultiple({
        language: 'feature.voice.realtime.language',
        vadEagerness: 'feature.voice.realtime.vad_eagerness',
        noiseReduction: 'feature.voice.realtime.noise_reduction'
      })
      const preferences = signal
        ? await new Promise<Awaited<typeof preferencesPromise>>((resolve, reject) => {
            if (signal.aborted) {
              reject(new VoiceDomainError('aborted'))
              return
            }
            const onAbort = () => reject(new VoiceDomainError('aborted'))
            signal.addEventListener('abort', onAbort, { once: true })
            void preferencesPromise.then(
              (value) => {
                signal.removeEventListener('abort', onAbort)
                resolve(value)
              },
              (error) => {
                signal.removeEventListener('abort', onAbort)
                reject(error)
              }
            )
          })
        : await preferencesPromise
      if (signal?.aborted) throw new VoiceDomainError('aborted')
      const language =
        input.language ?? (preferences.language || getDefaultVoiceLanguage(i18n.resolvedLanguage ?? i18n.language))
      return this.ipc.request('ai.voice.realtime.start', {
        ...input,
        language: this.optionalLanguage(language),
        vadEagerness: input.vadEagerness ?? preferences.vadEagerness,
        noiseReduction: input.noiseReduction ?? preferences.noiseReduction
      })
    })
  }

  writeRealtimeAudio(input: InputFor<'ai.voice.realtime.audio'>): Promise<void> {
    return this.invoke(() => this.ipc.request('ai.voice.realtime.audio', input))
  }

  writeRealtimeText(input: InputFor<'ai.voice.realtime.text'>): Promise<void> {
    return this.invoke(() => this.ipc.request('ai.voice.realtime.text', input))
  }

  interruptRealtime(input: InputFor<'ai.voice.realtime.interrupt'>): Promise<void> {
    return this.invoke(() => this.ipc.request('ai.voice.realtime.interrupt', input))
  }

  controlRealtimeWork(input: InputFor<'ai.voice.realtime.work'>) {
    return this.invoke(() => this.ipc.request('ai.voice.realtime.work', input))
  }

  recordRealtimeTurn(input: InputFor<'ai.voice.realtime.turn'>): Promise<void> {
    return this.invoke(() => this.ipc.request('ai.voice.realtime.turn', input))
  }

  endRealtime(input: InputFor<'ai.voice.realtime.end'>) {
    return this.invoke(() => this.ipc.request('ai.voice.realtime.end', input))
  }

  subscribeRealtime(listener: (payload: EventPayload<'ai.voice.realtime_event'>) => void): () => void {
    return this.ipc.on('ai.voice.realtime_event', listener)
  }

  startRecording(input: StartRecordingInput = {}): VoiceOperation<OutputFor<'ai.voice.recording.start'>> {
    const { sessionId = this.createId(), requestId = this.createId(), ...payload } = input
    const admission = this.beginAdmission(sessionId, 'recording')
    if (!admission) return this.rejectedOperation(sessionId, requestId, 'busy')
    const result = this.invoke(() =>
      this.ipc.request('ai.voice.recording.start', { sessionId, requestId, ...payload })
    ).then(
      async (state) => {
        if (!this.isReservationCurrent(sessionId, admission)) {
          await this.discardMaterialized(sessionId, admission.token)
          throw new VoiceDomainError('aborted')
        }
        this.applyState(state)
        if (this.pendingAdmissions.get(sessionId)?.token === admission.token) {
          if (this.snapshot.revision === admission.revision) this.promoteAdmission(sessionId, admission.token)
          else this.releasePendingAdmission(sessionId, admission.token)
        }
        return state
      },
      async (error: unknown) => {
        if (admission.generation !== this.lifecycleGeneration) {
          this.releasePendingMaterialization(sessionId, admission.token)
          await this.discardTombstone(sessionId, admission.token)
          throw new VoiceDomainError('aborted')
        }
        this.releasePendingAdmission(sessionId, admission.token)
        throw error
      }
    )
    return { sessionId, requestId, result }
  }

  createRecording(input: CreateRecordingInput): Promise<OutputFor<'file.voice_recording.create'>> {
    return this.invoke(() =>
      this.ipc.request('file.voice_recording.create', { ...input, mimeType: 'audio/webm;codecs=opus' })
    )
  }

  startStreamingTranscription(
    input: Omit<InputFor<'ai.voice.transcription.start'>, 'requestId'>,
    onRevision: (update: TranscriptRevision) => void
  ): StreamingTranscription {
    const identity = { sessionId: input.sessionId, requestId: this.createId() }
    let resolveReady!: () => void
    let rejectReady!: (error: unknown) => void
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    const unsubscribe = this.ipc.on('ai.voice.transcript_event', (event) => {
      if (event.sessionId !== identity.sessionId || event.requestId !== identity.requestId) return
      if (event.type === 'ready') resolveReady()
      else onRevision(event.update)
    })
    const result = this.invoke(() => this.ipc.request('ai.voice.transcription.start', { ...input, ...identity }))
      .catch((error: unknown) => {
        rejectReady(error)
        throw error
      })
      .finally(unsubscribe)
    void result.catch(() => undefined)
    void ready.catch(() => undefined)
    return {
      ...identity,
      ready,
      result,
      write: (chunk) =>
        this.invoke(() =>
          this.ipc.request('ai.voice.input.write', { ...identity, ...chunk, samples: new Float32Array(chunk.samples) })
        ),
      finish: (frames) => this.invoke(() => this.ipc.request('ai.voice.input.finish', { ...identity, frames }))
    }
  }

  transcribe(input: TranscriptionInput): VoiceOperation<OutputFor<'ai.transcription.generate'>> {
    const { requestId = this.createId(), ...payload } = input
    return {
      sessionId: input.sessionId,
      requestId,
      result: this.invoke(() => this.ipc.request('ai.transcription.generate', { ...payload, requestId }))
    }
  }

  retryTranscription(input: TranscriptionInput): VoiceOperation<OutputFor<'ai.transcription.generate'>> {
    return this.transcribe(input)
  }

  abortTranscription(operation: Pick<VoiceOperation<unknown>, 'sessionId' | 'requestId'>): Promise<void> {
    const { sessionId, requestId } = operation
    return this.invoke(() => this.ipc.request('ai.transcription.abort', { sessionId, requestId }))
  }

  generateSpeech(input: SpeechInput): VoiceOperation<OutputFor<'ai.speech.generate'>> {
    const { sessionId = this.createId(), requestId = this.createId(), ...payload } = input
    const prepared = this.prepareSpeech(sessionId, input)
    if (!prepared) return this.rejectedOperation(sessionId, requestId, 'busy')
    const { admission, reservation, sequence, speechToken } = prepared
    return {
      sessionId,
      requestId,
      result: this.invoke(() => this.ipc.request('ai.speech.generate', { sessionId, requestId, ...payload })).then(
        async (result) => {
          if (!this.isReservationCurrent(sessionId, reservation)) {
            await this.discardMaterialized(sessionId, reservation.token)
            throw new VoiceDomainError('aborted')
          }
          sequence.activeSpeechToken = undefined
          sequence.outputId = result.output.id
          if (admission && this.pendingAdmissions.get(sessionId)?.token === admission.token) {
            if (this.snapshot.revision === admission.revision) this.promoteAdmission(sessionId, admission.token)
            else this.releasePendingAdmission(sessionId, admission.token)
          }
          return result
        },
        async (error: unknown) => {
          if (sequence.activeSpeechToken === speechToken) sequence.activeSpeechToken = undefined
          if (reservation.generation !== this.lifecycleGeneration) {
            this.releasePendingMaterialization(sessionId, reservation.token)
            await this.discardTombstone(sessionId, reservation.token)
            throw new VoiceDomainError('aborted')
          }
          if (admission) this.releasePendingAdmission(sessionId, admission.token)
          throw error
        }
      )
    }
  }

  writeSpeechText(input: InputFor<'ai.voice.text.write'>): Promise<void> {
    return this.invoke(() => this.ipc.request('ai.voice.text.write', input))
  }

  finishSpeechText(input: InputFor<'ai.voice.text.finish'>): Promise<void> {
    return this.invoke(() => this.ipc.request('ai.voice.text.finish', input))
  }

  subscribeStream = (listener: (event: SpeechStreamEvent) => void): (() => void) => {
    this.streamListeners.add(listener)
    return () => this.streamListeners.delete(listener)
  }

  attachStream(identity: SpeechStreamIdentity): Promise<void> {
    return this.invoke(() => this.ipc.request('ai.voice.stream.attach', identity))
  }

  acknowledgeStream(identity: SpeechStreamIdentity, frames: number): Promise<void> {
    return this.invoke(() => this.ipc.request('ai.voice.stream.acknowledge', { ...identity, frames }))
  }

  abortSpeech(operation: Pick<VoiceOperation<unknown>, 'sessionId' | 'requestId'>): Promise<void> {
    const { sessionId, requestId } = operation
    return this.invoke(() => this.ipc.request('ai.speech.abort', { sessionId, requestId }))
  }

  releaseOutput(input: InputFor<'ai.voice.output.release'>): Promise<void> {
    const reservation = this.reservations.get(input.sessionId)
    const sequence = this.speechSequences.get(input.sessionId)
    if (
      !reservation ||
      reservation.kind !== 'speech' ||
      this.currentOwnedSessionId !== input.sessionId ||
      sequence?.reservationToken !== reservation.token ||
      sequence.outputId !== input.outputId ||
      sequence.activeReleaseToken
    ) {
      return Promise.reject(new VoiceDomainError('busy'))
    }
    const releaseToken = Symbol(input.sessionId)
    sequence.activeReleaseToken = releaseToken
    return this.invoke(() => this.ipc.request('ai.voice.output.release', input)).then(
      () => {
        if (reservation.generation !== this.lifecycleGeneration) {
          throw new VoiceDomainError('aborted')
        }
        if (this.isReservationCurrent(input.sessionId, reservation) && sequence.activeReleaseToken === releaseToken) {
          sequence.activeReleaseToken = undefined
          sequence.outputId = undefined
          if (sequence.nextChunkIndex !== undefined) sequence.nextChunkIndex += 1
        }
      },
      (error: unknown) => {
        if (sequence.activeReleaseToken === releaseToken) sequence.activeReleaseToken = undefined
        if (reservation.generation !== this.lifecycleGeneration) {
          throw new VoiceDomainError('aborted')
        }
        throw error
      }
    )
  }

  reportPlayback(input: InputFor<'ai.voice.playback.report'>): Promise<OutputFor<'ai.voice.playback.report'>> {
    return this.invoke(() => this.ipc.request('ai.voice.playback.report', input)).then((state) => {
      this.applyState(state)
      return state
    })
  }

  controlPlayback(input: InputFor<'ai.voice.playback.control'>): Promise<OutputFor<'ai.voice.playback.control'>> {
    return this.invoke(() => this.ipc.request('ai.voice.playback.control', input)).then((state) => {
      this.applyState(state)
      return state
    })
  }

  async discardSession(sessionId: string): Promise<void> {
    const reservation = this.reservations.get(sessionId)
    await this.invoke(() => this.ipc.request('ai.voice.session.discard', { sessionId }))
    if (reservation) this.releaseOwnedSession(sessionId, reservation.token)
  }

  async teardown(): Promise<void> {
    const tombstones = this.beginTeardown()
    const results = await Promise.allSettled(
      tombstones.map(([sessionId, token]) => this.discardTombstone(sessionId, token))
    )
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failure) throw failure.reason
  }

  private handleEvent(generation: number, event: VoiceSessionEvent): void {
    if (generation !== this.lifecycleGeneration || this.subscriptionGeneration !== generation) return
    if (event.type === 'state') {
      this.applyState(event)
      return
    }
    if (event.type === 'interruption') {
      this.interruptionListeners.forEach((listener) => listener())
      return
    }
    if (event.playback) {
      if (this.reservations.get(event.sessionId)?.kind !== 'speech') return
      const previous = this.commandRevisions.get(event.sessionId) ?? -1
      // Lease revocation is terminal even when it reuses the latest playback command revision.
      if (event.command !== 'stop' && event.playback.commandRevision <= previous) return
      this.commandRevisions.set(event.sessionId, event.playback.commandRevision)
      this.commandListeners.forEach((listener) => listener(event))
      return
    }
    if (event.revision < this.snapshot.revision || event.sessionId !== this.currentOwnedSessionId) return
    if (this.snapshot.phase === 'idle' || this.snapshot.sessionId !== event.sessionId) return
    this.commandListeners.forEach((listener) => listener(event))
  }

  private readonly handleBeforeUnload = (): void => {
    const tombstones = this.beginTeardown()
    void Promise.all(tombstones.map(([sessionId, token]) => this.discardTombstone(sessionId, token))).catch(
      () => undefined
    )
  }

  private applyState(state: VoiceSessionState | VoiceStateEvent): boolean {
    if (state.revision <= this.snapshot.revision) return false
    if (!('type' in state)) {
      this.snapshot = state
    } else if (state.phase === 'idle') {
      this.snapshot = { phase: 'idle', revision: state.revision }
    } else {
      this.snapshot = {
        phase: state.phase,
        revision: state.revision,
        sessionId: state.sessionId,
        ...(state.source && { source: state.source }),
        ...(state.trigger && { trigger: state.trigger }),
        ...(state.playback && { playback: state.playback }),
        ...(state.reason && { reason: state.reason })
      }
    }
    this.reconcileOwnership(this.snapshot)
    this.stateListeners.forEach((listener) => listener())
    return true
  }

  private detach(generation?: number): void {
    if (generation !== undefined && this.subscriptionGeneration !== generation) return
    this.unsubscribeStream?.()
    this.unsubscribeStream = undefined
    this.unsubscribeEvent?.()
    this.unsubscribeEvent = undefined
    this.subscriptionGeneration = undefined
    this.ownerWindow.removeEventListener('beforeunload', this.handleBeforeUnload)
  }

  private reserveSession(sessionId: string, kind: SessionReservationKind): SessionReservation | undefined {
    if (this.reservations.has(sessionId) || this.tombstones.has(sessionId)) return undefined
    const reservation = { token: Symbol(sessionId), generation: this.lifecycleGeneration, kind }
    this.reservations.set(sessionId, reservation)
    return reservation
  }

  private beginAdmission(sessionId: string, kind: 'recording' | 'speech'): PendingAdmission | undefined {
    const reservation = this.reserveSession(sessionId, kind)
    if (!reservation) return undefined
    const admission = { ...reservation, revision: this.snapshot.revision }
    this.pendingAdmissions.set(sessionId, admission)
    return admission
  }

  private promoteAdmission(sessionId: string, token: symbol): void {
    if (this.pendingAdmissions.get(sessionId)?.token !== token) return
    const previous = this.currentOwnedSessionId
    if (previous && previous !== sessionId) {
      const previousReservation = this.reservations.get(previous)
      if (previousReservation) this.releaseOwnedSession(previous, previousReservation.token)
    }
    this.pendingAdmissions.delete(sessionId)
    this.currentOwnedSessionId = sessionId
  }

  private releasePendingAdmission(sessionId: string, token: symbol): void {
    if (this.pendingAdmissions.get(sessionId)?.token !== token) return
    this.pendingAdmissions.delete(sessionId)
    if (this.currentOwnedSessionId !== sessionId) this.releaseReservation(sessionId, token)
  }

  private releaseOwnedSession(sessionId: string, token: symbol): void {
    if (this.reservations.get(sessionId)?.token !== token) return
    if (this.pendingAdmissions.get(sessionId)?.token === token) this.pendingAdmissions.delete(sessionId)
    this.releaseReservation(sessionId, token)
    if (this.currentOwnedSessionId === sessionId) this.currentOwnedSessionId = undefined
  }

  private releaseReservation(sessionId: string, token: symbol): void {
    if (this.reservations.get(sessionId)?.token !== token) return
    this.reservations.delete(sessionId)
    this.commandRevisions.delete(sessionId)
    if (this.speechSequences.get(sessionId)?.reservationToken === token) this.speechSequences.delete(sessionId)
  }

  private releaseTombstone(sessionId: string, token: symbol): void {
    if (this.tombstones.get(sessionId) === token) this.tombstones.delete(sessionId)
  }

  private releasePendingMaterialization(sessionId: string, token: symbol): void {
    if (this.pendingMaterializations.get(sessionId) === token) this.pendingMaterializations.delete(sessionId)
  }

  private isReservationCurrent(sessionId: string, reservation: SessionReservation): boolean {
    return (
      reservation.generation === this.lifecycleGeneration &&
      this.reservations.get(sessionId)?.token === reservation.token
    )
  }

  private reconcileOwnership(state: VoiceSessionState): void {
    if (state.phase === 'idle') {
      if (this.currentOwnedSessionId) {
        const reservation = this.reservations.get(this.currentOwnedSessionId)
        if (reservation) this.releaseOwnedSession(this.currentOwnedSessionId, reservation.token)
      }
      return
    }
    const admission = this.pendingAdmissions.get(state.sessionId)
    if (admission) {
      this.promoteAdmission(state.sessionId, admission.token)
      return
    }
    if (this.currentOwnedSessionId && this.currentOwnedSessionId !== state.sessionId) {
      const reservation = this.reservations.get(this.currentOwnedSessionId)
      if (reservation) this.releaseOwnedSession(this.currentOwnedSessionId, reservation.token)
    }
  }

  private beginTeardown(): Array<[string, symbol]> {
    this.detach()
    this.lifecycleGeneration += 1
    this.initialization = undefined
    this.streamListeners.clear()
    this.stateListeners.clear()
    this.commandListeners.clear()
    this.interruptionListeners.clear()
    this.reservations.forEach((reservation, sessionId) => {
      const sequence = this.speechSequences.get(sessionId)
      if (this.pendingAdmissions.get(sessionId)?.token === reservation.token || sequence?.activeSpeechToken) {
        this.pendingMaterializations.set(sessionId, reservation.token)
      }
      this.tombstones.set(sessionId, reservation.token)
    })
    this.pendingAdmissions.clear()
    this.reservations.clear()
    this.speechSequences.clear()
    this.commandRevisions.clear()
    this.currentOwnedSessionId = undefined
    return [...this.tombstones.entries()]
  }

  private prepareSpeech(
    sessionId: string,
    input: SpeechInput
  ):
    | {
        admission?: PendingAdmission
        reservation: SessionReservation
        sequence: SpeechSequence
        speechToken: symbol
      }
    | undefined {
    let admission: PendingAdmission | undefined
    let reservation = this.reservations.get(sessionId)
    let sequence = this.speechSequences.get(sessionId)

    if (this.currentOwnedSessionId === sessionId) {
      if (
        !reservation ||
        reservation.kind !== 'speech' ||
        !sequence ||
        sequence.reservationToken !== reservation.token ||
        sequence.activeSpeechToken ||
        sequence.activeReleaseToken ||
        (sequence.outputId && input.retryAttemptId === undefined) ||
        input.chunkIndex === undefined ||
        input.chunkCount === undefined ||
        input.chunkCount !== sequence.chunkCount ||
        input.chunkIndex !== sequence.nextChunkIndex
      ) {
        return undefined
      }
    } else {
      if (input.chunkIndex !== undefined && input.chunkIndex !== 0) return undefined
      admission = this.beginAdmission(sessionId, 'speech')
      if (!admission) return undefined
      reservation = admission
      sequence = {
        reservationToken: admission.token,
        chunkCount: input.chunkCount,
        nextChunkIndex: input.chunkIndex
      }
      this.speechSequences.set(sessionId, sequence)
    }

    const speechToken = Symbol(sessionId)
    sequence.activeSpeechToken = speechToken
    return { admission, reservation, sequence, speechToken }
  }

  private async discardMaterialized(sessionId: string, token: symbol): Promise<void> {
    this.releasePendingMaterialization(sessionId, token)
    this.tombstones.set(sessionId, token)
    await this.discardTombstone(sessionId, token)
  }

  private async discardTombstone(sessionId: string, token: symbol): Promise<void> {
    await this.invoke(() => this.ipc.request('ai.voice.session.discard', { sessionId }))
    if (this.pendingMaterializations.get(sessionId) !== token) this.releaseTombstone(sessionId, token)
  }

  private rejectedOperation<T>(sessionId: string, requestId: string, reason: VoiceErrorReason): VoiceOperation<T> {
    return { sessionId, requestId, result: Promise.reject(new VoiceDomainError(reason)) }
  }

  private invoke<T>(operation: () => Promise<T>): Promise<T> {
    return Promise.resolve()
      .then(operation)
      .catch((error: unknown) => {
        throw toVoiceDomainError(error)
      })
  }

  private optionalLanguage(value: string): string | undefined {
    const language = value.trim()
    return language && language.toLowerCase() !== 'auto' ? language : undefined
  }
}

export const voiceService = new VoiceService()
