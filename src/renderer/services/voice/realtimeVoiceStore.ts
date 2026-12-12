import { useSyncExternalStore } from 'react'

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
  readonly modelName: string
  readonly providerName: string
  readonly options: RealtimeVoiceOptions
  readonly controller: RealtimeVoiceController
  readonly startedAt: number
  readonly primer?: RealtimeMicPrimer
  readonly startError?: VoiceErrorReason
  readonly busy: boolean
  readonly handedOffTurnCount?: number
  readonly handingOff?: boolean
}

export interface OpenRealtimeVoiceCallInput {
  readonly topicId: string
  readonly modelName: string
  readonly providerName: string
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

class RealtimeVoiceStore {
  private active?: ActiveRealtimeVoiceCall
  private readonly listeners = new Set<() => void>()

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): ActiveRealtimeVoiceCall | undefined => this.active

  async openCall(
    input: OpenRealtimeVoiceCallInput,
    controllerFactory: () => RealtimeVoiceController = () => new RealtimeVoiceController()
  ): Promise<void> {
    if (this.active?.topicId === input.topicId) return
    if (this.active) {
      await this.endCall()
    }
    const call: ActiveRealtimeVoiceCall = {
      id: crypto.randomUUID(),
      topicId: input.topicId,
      modelName: input.modelName,
      providerName: input.providerName,
      options: input.options,
      controller: controllerFactory(),
      startedAt: Date.now(),
      busy: true
    }
    this.active = call
    this.emit()
    await this.requestMicrophoneAndStart(call.id, false)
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

  async endCall(topicId?: string): Promise<void> {
    const current = this.active
    if (!current) return
    if (topicId && current.topicId !== topicId) return
    this.active = undefined
    this.emit()
    const result = await current.controller.end().catch(() => {
      toast.error(i18n.t('voice.realtime.end_failed'))
      return undefined
    })
    if (result?.persistFailed) {
      toast.error(i18n.t('voice.realtime.end_failed'))
    }
  }

  resetForTest(): void {
    this.active = undefined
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
      if (!this.patch(callId, { primer: undefined, startedAt: Date.now() })) return
      await target.controller.start(target.options)
      this.patch(callId, { busy: false })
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

export const realtimeVoiceStore = new RealtimeVoiceStore()

export function useActiveRealtimeVoice(topicId?: string): ActiveRealtimeVoiceCall | undefined {
  const active = useSyncExternalStore(realtimeVoiceStore.subscribe, realtimeVoiceStore.getSnapshot)
  if (!active || !topicId || active.topicId !== topicId) return undefined
  return active
}

export function useHasActiveRealtimeVoice(topicId?: string): boolean {
  return Boolean(useActiveRealtimeVoice(topicId))
}
