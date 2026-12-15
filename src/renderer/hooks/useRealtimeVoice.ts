import { useEffect, useSyncExternalStore } from 'react'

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
  useEffect(() => {
    if (!active) return
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return
      if (!event.altKey || event.ctrlKey || event.metaKey || event.code !== 'KeyM') return
      if (
        event.target instanceof Element &&
        event.target.closest('input, textarea, select, [contenteditable], [role="textbox"], [role="combobox"]')
      ) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      controller.setMuted(!muted)
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  }, [active, controller, muted])
}
