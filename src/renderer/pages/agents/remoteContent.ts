import type { ContentRef } from '@cherrystudio/remote-protocol/agent'
import { ipcApi } from '@renderer/ipc'

export async function readText(
  { connectionId, sessionId }: { connectionId: string; sessionId: string },
  ref: Pick<ContentRef, 'contentId' | 'revision' | 'byteLength' | 'sha256'>,
  signal?: AbortSignal
) {
  const { contentId, revision } = ref
  if (BigInt(ref.byteLength) > 67108864n) throw new Error('Content too large')
  const bytes = new Uint8Array(Number(ref.byteLength))
  let offset = '0'
  while (true) {
    signal?.throwIfAborted()
    const page = await ipcApi.request('remote_desktop.content_read', {
      connectionId,
      params: { sessionId, contentId, revision, offset, maxBytes: 24576 }
    })
    signal?.throwIfAborted()
    const chunk = Uint8Array.from(atob(page.dataBase64), (c) => c.charCodeAt(0))
    bytes.set(chunk, Number(offset))
    if (Number(page.nextOffset) !== Number(offset) + chunk.length || (!page.eof && !chunk.length))
      throw new Error('Invalid chunk')
    offset = page.nextOffset
    if (page.eof) break
  }
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (value) =>
    value.toString(16).padStart(2, '0')
  ).join('')
  if (digest !== ref.sha256 || offset !== ref.byteLength) throw new Error('Content mismatch')
  return new TextDecoder().decode(bytes)
}
