import { useEffect, useRef, useState } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import { preferenceService } from '@data/PreferenceService'
import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { resolveOutputDevice, subscribeOutputDevices } from '@renderer/services/voice'
import type { InputFor } from '@shared/ipc/types'

import { SpokenPlayer } from './SpokenPlayer'

const logger = loggerService.withContext('SpokenTranslation')
const DEVICE_KEY = 'feature.interpretation.spoken.device_id'

function report(input: InputFor<'ai.interpretation.spoken.report'>): void {
  void ipcApi
    .request('ai.interpretation.spoken.report', input)
    .catch((error: unknown) => logger.warn('Failed to report a reading', error as Error))
}

/** Plays the translations that the main process wants to be heard in this window. */
export function useSpokenTranslation(): void {
  const [chosenOutput] = usePreference(DEVICE_KEY)
  const [volume] = usePreference('feature.interpretation.spoken.volume')
  const [player] = useState(() => new SpokenPlayer())
  const outputRef = useRef<string | null | undefined>(undefined)

  useEffect(() => player.setVolume(volume / 100), [player, volume])

  useIpcOn('ai.interpretation.spoken.requested', (request) => {
    if (!request) {
      player.stop()
      return
    }
    if (!outputRef.current) return
    const { readingId, audio } = request
    player.play(audio, outputRef.current).then(
      (ended) => {
        if (ended) report({ type: 'ended', readingId })
      },
      (error: unknown) => {
        logger.warn('A translation could not be played', error as Error)
        report({ type: 'failed', readingId })
      }
    )
  })

  useEffect(() => {
    let latest = 0
    const update = async () => {
      const turn = ++latest
      // The page can open before the setting is there. Its default is another device, perhaps a loud one.
      const output = await preferenceService
        .get(DEVICE_KEY)
        .then(resolveOutputDevice)
        .catch((error: unknown) => {
          logger.warn('The output devices are unknown', error as Error)
          return null
        })
      if (turn !== latest || output === outputRef.current) return
      outputRef.current = output
      // The main process answers a moment later, and headphones may just have been unplugged.
      player.stop()
      report({ type: 'output', deviceId: output })
    }
    void update()
    const unsubscribe = subscribeOutputDevices(() => void update())
    return () => {
      latest += 1
      unsubscribe()
    }
  }, [player, chosenOutput])

  useEffect(() => {
    const stop = () => player.stop()
    window.addEventListener('beforeunload', stop)
    return () => {
      window.removeEventListener('beforeunload', stop)
      stop()
      // The window can stay without this page, for example with an error page in its place.
      outputRef.current = undefined
      report({ type: 'closed' })
    }
  }, [player])
}
