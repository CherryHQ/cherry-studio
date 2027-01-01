import { useEffect, useState } from 'react'

import { loggerService } from '@logger'
import {
  enumerateOutputDevices,
  type OutputDevice,
  resolveOutputDevice,
  subscribeOutputDevices
} from '@renderer/services/voice'

const logger = loggerService.withContext('LiveInterpreterSettings')

export interface SpokenOutputs {
  readonly devices: readonly OutputDevice[]
  /** The device that the system uses. */
  readonly systemDefault: string | null
  /** The device on which translations are read. Null if the chosen one is missing. */
  readonly current: string | null
}

/** Absent until they are known. */
export function useSpokenOutputs(chosen: string | null): SpokenOutputs | undefined {
  const [outputs, setOutputs] = useState<SpokenOutputs>()
  useEffect(() => {
    let latest = 0
    const refresh = () => {
      const query = ++latest
      Promise.all([enumerateOutputDevices(), resolveOutputDevice(null), resolveOutputDevice(chosen)])
        .then(
          ([devices, systemDefault, current]) => query === latest && setOutputs({ devices, systemDefault, current })
        )
        .catch((error: unknown) => logger.error('Failed to list the output devices', error as Error))
    }
    refresh()
    const unsubscribe = subscribeOutputDevices(refresh)
    return () => {
      latest = -1
      unsubscribe()
    }
  }, [chosen])
  return outputs
}
