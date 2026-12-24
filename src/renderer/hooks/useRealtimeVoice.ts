import { useSyncExternalStore } from 'react'

import { useCommandContextReader, useCommandHandler, useCommandShortcutPreferences } from '@renderer/hooks/command'
import {
  type ActiveRealtimeVoiceCall,
  type RealtimeVoiceController,
  realtimeVoiceService
} from '@renderer/services/voice'
import { getCommandShortcutLabel } from '@renderer/utils/command'
import { isMac, platform } from '@renderer/utils/platform'
import type { SupportedPlatform } from '@shared/types/command'

const currentPlatform = platform as SupportedPlatform | undefined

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

export function useRealtimeMuteShortcutLabel(): string {
  const preferences = useCommandShortcutPreferences()
  const context = useCommandContextReader()
  return getCommandShortcutLabel('voice.realtime.toggle_mute', preferences['voice.realtime.toggle_mute'], {
    context,
    isMac,
    platform: currentPlatform
  })
}
