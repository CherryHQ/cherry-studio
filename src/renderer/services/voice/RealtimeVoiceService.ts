import type { VoiceVendorId } from '@cherrystudio/voice-runtime/contracts'
import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'
import type { VoiceErrorReason } from '@shared/ipc/errors/voice'

import { RealtimeVoiceController, type RealtimeVoiceOptions } from './RealtimeVoiceController'
import { toVoiceDomainError, voiceService } from './VoiceService'

export interface RealtimeMicPrimer {
  readonly denied: boolean
}

export interface ActiveRealtimeVoiceCall {
  readonly id: string
  readonly topicId: string
  readonly agentName?: string
  readonly modelName: string
  readonly providerName: string
  readonly vendorId: VoiceVendorId
  readonly options: RealtimeVoiceOptions
  readonly controller: RealtimeVoiceController
  readonly startedAt: number
  readonly connectedAt?: number
  readonly minimized: boolean
  readonly sessionVisible: boolean
  readonly primer?: RealtimeMicPrimer
  readonly startError?: VoiceErrorReason
  readonly busy: boolean
  readonly handedOffTurnCount?: number
  readonly handingOff?: boolean
}

export interface OpenRealtimeVoiceCallInput {
  readonly topicId: string
  readonly agentName?: string
  readonly modelName: string
  readonly providerName: string
  readonly vendorId: VoiceVendorId
  readonly options: RealtimeVoiceOptions
}

export function isMediaPermissionDeniedError(error: unknown): boolean {
  if (
    error instanceof DOMException &&
    ['NotAllowedError', 'PermissionDeniedError', 'SecurityError'].includes(error.name)
  ) {
    return true
  }
  return (
    typeof error === 'object' &&
    error !== null &&
    'reason' in error &&
    ['microphone_permission', 'permission_denied', 'denied'].includes(String(error.reason))
  )
}

function realtimeErrorKey(reason: VoiceErrorReason): string {
  switch (reason) {
    case 'busy':
      return 'settings.voice.playback.error.busy'
    case 'microphone_permission':
    case 'microphone_unavailable':
    case 'microphone_unreadable':
    case 'recording_failed':
    case 'timeout':
      return `settings.voice.status.${reason}`
    default:
      return 'settings.voice.status.operation_failed'
  }
}

export class RealtimeVoiceService {
  private unsubscribeController?: () => void
  pillOffset = { x: 0, y: 0 }

  private active?: ActiveRealtimeVoiceCall
  private transitionToken = 0
  private pendingTeardown: Promise<void> = Promise.resolve()
  private pendingOpenTopicId?: string
  private readonly listeners = new Set<() => void>()
  private readonly sessionVisibleCounts = new Map<string, number>()
  private readonly sessionReturnHandlers = new Map<string, Set<() => void>>()
  private readonly failedArchiveSessions = new Set<string>()

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): ActiveRealtimeVoiceCall | undefined => this.active

  registerSessionReturn(topicId: string, onReturn: () => void): () => void {
    let handlers = this.sessionReturnHandlers.get(topicId)
    if (!handlers) {
      handlers = new Set()
      this.sessionReturnHandlers.set(topicId, handlers)
    }
    handlers.add(onReturn)
    return () => {
      handlers.delete(onReturn)
      if (handlers.size === 0) this.sessionReturnHandlers.delete(topicId)
    }
  }

  requestReturnToSession(topicId: string): void {
    const handlers = this.sessionReturnHandlers.get(topicId)
    if (!handlers) return
    for (const handler of [...handlers]) handler()
  }

  private notifyPersistFailed(sessionId?: string): void {
    if (sessionId) this.failedArchiveSessions.add(sessionId)
    toast.error({
      title: i18n.t('voice.realtime.end_failed'),
      ...(sessionId && {
        action: {
          label: i18n.t('common.retry'),
          onClick: () => void this.retryFailedArchive(sessionId)
        }
      })
    })
  }

  async retryFailedArchive(sessionId: string): Promise<boolean> {
    try {
      const result = await voiceService.endRealtime({ sessionId })
      if (result?.persistFailed) {
        this.notifyPersistFailed(sessionId)
        return false
      }
      this.failedArchiveSessions.delete(sessionId)
      toast.success(i18n.t('common.success'))
      return true
    } catch {
      this.notifyPersistFailed(sessionId)
      return false
    }
  }

  async openCall(
    input: OpenRealtimeVoiceCallInput,
    controllerFactory: () => RealtimeVoiceController = () => new RealtimeVoiceController()
  ): Promise<void> {
    if (this.active?.topicId === input.topicId) {
      this.transitionToken += 1
      this.pendingOpenTopicId = undefined
      if (this.active.minimized) this.setMinimized(this.active.id, false)
      return
    }
    const token = ++this.transitionToken
    this.pendingOpenTopicId = input.topicId
    if (this.active) {
      void this.endActiveCall(this.active)
    }
    await this.pendingTeardown
    if (this.transitionToken !== token) return
    this.pendingOpenTopicId = undefined
    const call: ActiveRealtimeVoiceCall = {
      id: crypto.randomUUID(),
      topicId: input.topicId,
      agentName: input.agentName,
      modelName: input.modelName,
      providerName: input.providerName,
      vendorId: input.vendorId,
      options: input.options,
      controller: controllerFactory(),
      startedAt: Date.now(),
      minimized: false,
      sessionVisible: false,
      busy: true
    }
    this.active = call
    this.emit()
    await this.requestMicrophoneAndStart(call.id, false)
  }

  setMinimized(callId: string, minimized: boolean): void {
    if (this.active?.id !== callId || this.active.minimized === minimized) return
    this.patch(callId, { minimized })
  }

  registerSessionVisible(callId: string): () => void {
    const next = (this.sessionVisibleCounts.get(callId) ?? 0) + 1
    this.sessionVisibleCounts.set(callId, next)
    if (this.active?.id === callId && !this.active.sessionVisible) {
      this.patch(callId, { sessionVisible: true })
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (this.sessionVisibleCounts.get(callId) ?? 1) - 1
      if (remaining <= 0) {
        this.sessionVisibleCounts.delete(callId)
        if (this.active?.id === callId && this.active.sessionVisible) {
          this.patch(callId, { sessionVisible: false })
        }
      } else {
        this.sessionVisibleCounts.set(callId, remaining)
      }
    }
  }

  selectDevice(callId: string, kind: 'input' | 'output', id: string | null): void {
    if (this.active?.id !== callId) return
    const key = kind === 'input' ? 'microphoneDeviceId' : 'outputDeviceId'
    this.patch(callId, { options: { ...this.active.options, [key]: id } })
  }

  async handOff(callId: string): Promise<boolean> {
    const call = this.active
    if (call?.id !== callId || call.handingOff) return false
    const turnCount = call.controller.getSnapshot().turns.length
    if (call.handedOffTurnCount === turnCount) return true
    this.patch(callId, { handingOff: true })
    try {
      const accepted = await call.controller.handOffToAgent()
      if (accepted) this.patch(callId, { handedOffTurnCount: turnCount })
      return accepted
    } finally {
      this.patch(callId, { handingOff: false })
    }
  }

  async continueMicPrimer(callId: string): Promise<void> {
    if (this.active?.id !== callId || this.active.busy) return
    await this.requestMicrophoneAndStart(callId, true)
  }

  async retryMicStart(callId: string): Promise<void> {
    if (this.active?.id !== callId || this.active.busy) return
    await this.requestMicrophoneAndStart(callId, false)
  }

  private endActiveCall(current: ActiveRealtimeVoiceCall): Promise<void> {
    const sessionId = current.controller.getSessionId?.()
    this.clearCall(current.id)
    const teardown = current.controller
      .end()
      .then((result) => {
        if (result?.persistFailed) {
          this.notifyPersistFailed(sessionId)
        }
      })
      .catch(() => {
        this.notifyPersistFailed(sessionId)
      })
    this.pendingTeardown = this.pendingTeardown.then(
      () => teardown,
      () => teardown
    )
    return teardown
  }

  endCall(topicId?: string): Promise<void> {
    const current = this.active
    if (current && (!topicId || current.topicId === topicId)) {
      this.transitionToken += 1
      this.pendingOpenTopicId = undefined
      return this.endActiveCall(current)
    }
    if (!topicId || this.pendingOpenTopicId === topicId) {
      this.transitionToken += 1
      this.pendingOpenTopicId = undefined
      return this.pendingTeardown
    }
    return Promise.resolve()
  }

  private clearCall(callId: string): void {
    if (this.active?.id !== callId) return
    this.unsubscribeController?.()
    this.unsubscribeController = undefined
    this.sessionVisibleCounts.delete(callId)
    this.active = undefined
    this.emit()
  }

  resetForTest(): void {
    this.unsubscribeController?.()
    this.unsubscribeController = undefined
    this.pillOffset = { x: 0, y: 0 }
    this.active = undefined
    this.transitionToken = 0
    this.pendingTeardown = Promise.resolve()
    this.pendingOpenTopicId = undefined
    this.sessionVisibleCounts.clear()
    this.sessionReturnHandlers.clear()
    this.failedArchiveSessions.clear()
    this.listeners.clear()
  }

  private emit(): void {
    for (const listener of this.listeners) listener()
  }

  private patch(callId: string, changes: Partial<ActiveRealtimeVoiceCall>): boolean {
    if (this.active?.id !== callId) return false
    this.active = { ...this.active, ...changes }
    this.emit()
    return true
  }

  private async requestMicrophoneAndStart(callId: string, confirmed: boolean): Promise<void> {
    const target = this.active
    if (!target || target.id !== callId) return
    this.patch(callId, { busy: true, startError: undefined })
    try {
      const status = await voiceService.getMicrophoneStatus().catch(() => 'unknown' as const)
      if (this.active?.id !== callId) return
      const denied = status === 'denied' || status === 'restricted'
      if (denied || (!confirmed && status !== 'granted')) {
        this.patch(callId, {
          busy: false,
          primer: { denied }
        })
        return
      }
      if (!this.patch(callId, { primer: undefined, startedAt: Date.now(), connectedAt: undefined })) return
      await target.controller.start(target.options)
      if (this.active?.id !== callId) {
        // Release microphone and Main lease if another call replaced or ended this one mid-start.
        await target.controller.end().catch(() => undefined)
        return
      }
      // Only a successful start owns a live call. A rejected start keeps its permission or retry UI.
      const onChange = () => {
        const snapshot = target.controller.getSnapshot()
        if (snapshot.phase === 'closed' || snapshot.phase === 'error') {
          this.clearCall(callId)
          if (snapshot.phase === 'error' && snapshot.error && snapshot.error !== 'aborted') {
            toast.error(i18n.t(realtimeErrorKey(snapshot.error)))
          }
        }
      }
      this.unsubscribeController = target.controller.subscribe(onChange)
      onChange()
      this.patch(callId, { busy: false, connectedAt: Date.now() })
    } catch (error) {
      if (this.active?.id !== callId) return
      if (isMediaPermissionDeniedError(error)) {
        this.patch(callId, {
          busy: false,
          primer: { denied: true },
          startError: undefined
        })
      } else {
        this.patch(callId, {
          busy: false,
          startError: toVoiceDomainError(error).reason
        })
      }
    }
  }
}

export const realtimeVoiceService = new RealtimeVoiceService()
