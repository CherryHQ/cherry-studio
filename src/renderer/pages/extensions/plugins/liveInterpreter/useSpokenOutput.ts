import { useEffect, useState } from 'react'

import { loggerService } from '@logger'
import {
  enumerateOutputDevices,
  type OutputDevice,
  resolveOutputDevice,
  subscribeOutputDevices
} from '@renderer/services/voice'

const logger = loggerService.withContext('LiveInterpreterSettings')

interface ResolvedOutput {
  readonly chosen: string | null
  /** The device that the system uses. */
  readonly systemDefault: string | null
  /** The device on which translations are read. Null if the chosen one is missing. */
  readonly current: string | null
  readonly isCurrent: () => boolean
}

export interface SpokenOutputs {
  readonly devices: readonly OutputDevice[]
  readonly resolved?: ResolvedOutput
}

/** Keep the device options available while resolving the active output. */
export function useSpokenOutputs(chosen: string | null): SpokenOutputs | undefined {
  const [outputs, setOutputs] = useState<SpokenOutputs>()
  useEffect(() => {
    let latest = 0
    const refresh = () => {
      const query = ++latest
      const isCurrent = () => query === latest
      setOutputs((previous) => (previous?.resolved ? { devices: previous.devices } : previous))
      const system = resolveOutputDevice(null)
      Promise.all([enumerateOutputDevices(), system, chosen === null ? system : resolveOutputDevice(chosen)])
        .then(([devices, systemDefault, current]) => {
          if (isCurrent()) setOutputs({ devices, resolved: { chosen, systemDefault, current, isCurrent } })
        })
        .catch((error: unknown) => {
          if (isCurrent()) logger.error('Failed to list the output devices', error as Error)
        })
    }
    refresh()
    const unsubscribe = subscribeOutputDevices(refresh)
    return () => {
      latest = -1
      unsubscribe()
    }
  }, [chosen])
  const resolved = outputs?.resolved
  if (resolved?.chosen === chosen && resolved.isCurrent()) return outputs
  return outputs && { devices: outputs.devices }
}
