import { net } from 'electron'

import type { BundleFileSource, ModelSourceId } from '../catalog/types'
import { resolveModelFileUrl } from './modelSource'

const GGUF_MAGIC = Buffer.from('GGUF')
const PROBE_TIMEOUT_MS = 3000

async function probe(source: BundleFileSource, signal: AbortSignal): Promise<number> {
  const url = resolveModelFileUrl(source.source, source.repo, source.remoteFile, source.revision)
  const controller = new AbortController()
  const started = performance.now()
  try {
    const response = await net.fetch(url, {
      headers: { Range: 'bytes=0-3' },
      signal: AbortSignal.any([signal, controller.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)])
    })
    if (!response.ok || !response.body) return Infinity

    const reader = response.body.getReader()
    let matched = 0
    let latency = Infinity
    while (matched < GGUF_MAGIC.length) {
      const { value, done } = await reader.read()
      if (done) return Infinity
      if (value.length && matched === 0) latency = performance.now() - started
      for (const byte of value.subarray(0, GGUF_MAGIC.length - matched)) {
        if (byte !== GGUF_MAGIC[matched++]) return Infinity
      }
    }
    return latency
  } catch {
    return Infinity
  } finally {
    // Also stop a server that ignored Range and started sending the entire model.
    controller.abort()
  }
}

export async function rankGgufSources(
  sources: readonly BundleFileSource[],
  preferred: readonly ModelSourceId[],
  signal: AbortSignal
): Promise<ModelSourceId[]> {
  signal.throwIfAborted()
  const candidates = preferred.map((id) => sources.find((source) => source.source === id))
  if (candidates.filter(Boolean).length < 2) return [...preferred]
  const ranked = await Promise.all(
    candidates.map(async (source, index) => ({
      id: preferred[index],
      latency: source ? await probe(source, signal) : Infinity
    }))
  )
  signal.throwIfAborted()
  // Stable sorting keeps regional preference for ties and unprobed fallback sources.
  return ranked.sort((a, b) => a.latency - b.latency).map(({ id }) => id)
}
