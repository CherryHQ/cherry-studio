import { useCallback, useEffect, useRef, useState } from 'react'

import { ipcApi } from '@renderer/ipc'
import type { PluginInstallPreview } from '@shared/ipc/schemas/plugin'

const releasePreview = (previewId: string | null | undefined) => {
  if (!previewId) return
  void ipcApi.request('plugin.install.cancel', { previewId }).catch(() => {})
}

/**
 * Owns the plugin install preview that main keeps staged for this host. `load` passes the
 * request a fresh `previewId`; `discard()` and unmount cancel that preview in main while it
 * is still loading, and release a held preview unless `consume()` handed it to confirm.
 * A preview that settles after `discard()` or unmount is released and `load` resolves `null`.
 */
export function usePluginInstallPreview() {
  const [preview, setPreview] = useState<PluginInstallPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const heldRef = useRef<PluginInstallPreview | null>(null)
  const loadingIdRef = useRef<string | null>(null)
  const generationRef = useRef(0)

  const releaseAll = useCallback(() => {
    generationRef.current += 1
    releasePreview(loadingIdRef.current)
    loadingIdRef.current = null
    releasePreview(heldRef.current?.previewId)
    heldRef.current = null
  }, [])

  useEffect(() => releaseAll, [releaseAll])

  const discard = useCallback(() => {
    releaseAll()
    setPreview(null)
    setLoading(false)
  }, [releaseAll])

  const load = useCallback(
    async (request: (previewId: string) => Promise<PluginInstallPreview>): Promise<PluginInstallPreview | null> => {
      discard()
      const generation = generationRef.current
      const previewId = crypto.randomUUID()
      loadingIdRef.current = previewId
      setLoading(true)
      try {
        const result = await request(previewId)
        if (generation !== generationRef.current) {
          // The cancel can reach main before the preview is registered there.
          releasePreview(result.previewId)
          return null
        }
        heldRef.current = result
        setPreview(result)
        return result
      } catch (error) {
        if (generation !== generationRef.current) return null
        throw error
      } finally {
        if (loadingIdRef.current === previewId) loadingIdRef.current = null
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
