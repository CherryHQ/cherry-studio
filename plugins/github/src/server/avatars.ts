import type { QueryClient } from '@cherrystudio/plugin-sdk/server'

import { avatarUrlLimit } from '../pageCalls'
import { readGitHub } from './githubQueries'

const maxBytes = 128 * 1024
const avatarFields = new Set(['avatarUrl', 'authorAvatarUrl', 'viewerAvatarUrl', 'ownerAvatarUrl'])

function avatarSource(value: string, host: string) {
  if (value.length > avatarUrlLimit || !URL.canParse(value)) return
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password) return
  if (url.host === 'avatars.githubusercontent.com') {
    url.searchParams.set('s', '64')
  } else if (url.host !== 'avatars.' + host && !(url.host === host && url.pathname.startsWith('/avatars/'))) {
    return
  }
  return url.href
}

async function download(url: string, signal: AbortSignal) {
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    credentials: 'omit',
    redirect: 'error'
  })
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (
    !response.ok ||
    !response.body ||
    !mime ||
    !/^image\/(?:png|jpeg|gif|webp|avif)$/.test(mime) ||
    Number(response.headers.get('content-length')) > maxBytes
  ) {
    await response.body?.cancel()
    return null
  }
  const chunks: Uint8Array[] = []
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.byteLength
    if (bytes > maxBytes) return null
    chunks.push(chunk)
  }
  return bytes ? 'data:' + mime + ';base64,' + Buffer.concat(chunks).toString('base64') : null
}

// A page may request only portraits GitHub supplied for its own model and subsequent reads.
export function pageAvatars(query: QueryClient, host: string) {
  const sources = new Map<string, string>()
  function remember(value: unknown) {
    if (!value || typeof value !== 'object') return
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'object') remember(item)
      else if (typeof item === 'string' && avatarFields.has(key)) {
        const src = avatarSource(item, host)
        if (!src) continue
        sources.delete(item)
        sources.set(item, src)
        if (sources.size > 2048) sources.delete(sources.keys().next().value!)
      }
    }
  }
  async function read(urls: string[], signal: AbortSignal) {
    return Promise.all(
      urls.map(async (url) => {
        const src = sources.get(url)
        if (!src) return null
        return readGitHub(
          query,
          { kind: 'avatar', host, params: src },
          async (child) => {
            try {
              return await download(src, child)
            } catch {
              child.throwIfAborted()
              return null
            }
          },
          { signal, staleTime: 5 * 60_000 }
        )
      })
    )
  }
  return { remember, read }
}
