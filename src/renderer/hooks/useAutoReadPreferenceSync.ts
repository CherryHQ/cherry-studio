import { useEffect } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import { autoReadService } from '@renderer/services/voice'

export function useAutoReadPreferenceSync(): void {
  const [enabled] = usePreference('feature.voice.auto_read.enabled')
  const [minChars] = usePreference('feature.voice.auto_read.min_chars')
  useEffect(() => {
    void autoReadService.setEnabled(enabled)
  }, [enabled])
  useEffect(() => {
    autoReadService.setMinChars(minChars)
  }, [minChars])
}
