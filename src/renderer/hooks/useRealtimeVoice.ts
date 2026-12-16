import { useSyncExternalStore } from 'react'

import { useCommandHandler } from '@renderer/hooks/command'
import {
  type ActiveRealtimeVoiceCall,
  type RealtimeVoiceController,
  realtimeVoiceService
} from '@renderer/services/voice'

export function useGlobalRealtimeVoice(): ActiveRealtimeVoiceCall | undefined {
  return useSyncExternalStore(realtimeVoiceService.subscribe, realtimeVoiceService.getSnapshot)
}

export function useActiveRealtimeVoice(topicId?: string): ActiveRealtimeVoiceCall | undefined {
  const active = useGlobalRealtimeVoice()
  if (!active || !topicId || active.topicId !== topicId) return undefined
  return active
}

export function useHasActiveRealtimeVoice(topicId?: string): boolean {
  return Boolean(useActiveRealtimeVoice(topicId))
}

export function useRealtimeMuteShortcut(controller: RealtimeVoiceController, active: boolean, muted: boolean): void {
  useCommandHandler('voice.realtime.toggle_mute', () => controller.setMuted(!muted), {
    enabled: active,
    shouldHandleKeyEvent: (event) => !event.repeat
  })
}
