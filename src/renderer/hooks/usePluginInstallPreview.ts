import { useCallback, useEffect, useRef, useState } from 'react'

import { ipcApi } from '@renderer/ipc'
import type { PluginInstallPreview } from '@shared/ipc/schemas/plugin'

const releasePreview = (preview: PluginInstallPreview | null) => {
  if (!preview) return
  void ipcApi.request('plugin.install.cancel', { previewId: preview.previewId }).catch(() => {})
}

/**
 * Owns the plugin install preview that main keeps staged for this host. A preview that
 * settles after `discard()` or unmount is released and `load` resolves `null`; a held
 * preview is released on `discard()` and on unmount unless `consume()` handed it to confirm.
 */
export function usePluginInstallPreview() {
  const [preview, setPreview] = useState<PluginInstallPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const heldRef = useRef<PluginInstallPreview | null>(null)
  const generationRef = useRef(0)

  useEffect(
    () => () => {
      generationRef.current += 1
      releasePreview(heldRef.current)
      heldRef.current = null
    },
    []
  )

  const discard = useCallback(() => {
    generationRef.current += 1
    releasePreview(heldRef.current)
    heldRef.current = null
    setPreview(null)
    setLoading(false)
  }, [])

  const load = useCallback(
    async (request: () => Promise<PluginInstallPreview>): Promise<PluginInstallPreview | null> => {
      discard()
      const generation = generationRef.current
      setLoading(true)
      try {
        const result = await request()
        if (generation !== generationRef.current) {
          releasePreview(result)
          return null
        }
        heldRef.current = result
        setPreview(result)
        return result
      } catch (error) {
        if (generation !== generationRef.current) return null
        throw error
      } finally {
        if (generation === generationRef.current) setLoading(false)
      }
    },
    [discard]
  )

  const consume = useCallback(() => {
    heldRef.current = null
  }, [])

  return { preview, loading, load, discard, consume }
}
