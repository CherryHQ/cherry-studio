import path from 'node:path'
import { buffer as readStreamToBuffer } from 'node:stream/consumers'

import mime from 'mime'

import { agentSessionService } from '@data/services/AgentSessionService'
import { isCanonicalPathInside, parseLocalArtifactFileUrl } from '@main/utils/agentWebviewRequest'
import { openReadableFileSnapshot, realpath } from '@main/utils/file'
import { AbsoluteFilePathSchema, type AbsoluteFilePath } from '@shared/types/file'

export interface LocalImageReadResult {
  data: Uint8Array
  mimeType: string
}

export const MAX_LOCAL_IMAGE_BYTES = 20 * 1024 * 1024
// Bounds concurrent admitted image read bytes across all sessions in the main process.
export const MAX_IN_FLIGHT_LOCAL_IMAGE_BYTES = 64 * 1024 * 1024

let inFlightBytes = 0

const isUncPath = (value: string): boolean => /^[\\/]{2}/.test(value)
const ALLOWED_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
  'image/svg+xml',
  'image/x-icon',
  'image/vnd.microsoft.icon'
])

export async function readAgentSessionLocalImage(
  sessionId: string,
  rawSrc: string
): Promise<LocalImageReadResult | null> {
  if (!rawSrc || rawSrc.trim() !== rawSrc || /[\p{Cc}]/u.test(rawSrc)) return null

  try {
    const rawWorkspace = agentSessionService.getConversationById(sessionId).workspace.path
    if (!rawWorkspace || isUncPath(rawWorkspace)) return null
    const parsedWorkspace = AbsoluteFilePathSchema.safeParse(rawWorkspace)
    if (!parsedWorkspace.success) return null
    const canonicalRoot = await realpath(parsedWorkspace.data)
    if (isUncPath(canonicalRoot)) return null

    let candidatePath: AbsoluteFilePath
    if (/^file:/i.test(rawSrc)) {
      const url = new URL(rawSrc)
      if (url.pathname.length <= 1) return null
      const parsedUrlPath = parseLocalArtifactFileUrl(url)
      if (!parsedUrlPath || isUncPath(parsedUrlPath)) return null
      candidatePath = parsedUrlPath
    } else {
      if (isUncPath(rawSrc)) return null
      const decoded = decodeURIComponent(rawSrc.replace(/[?#].*$/, ''))
      if (!decoded || /[\p{Cc}]/u.test(decoded) || isUncPath(decoded)) return null

      const isWindowsDrive = /^[a-z]:[\\/]/i.test(decoded)
      if (/^[a-z][a-z0-9+.-]*:/i.test(decoded) && !isWindowsDrive) return null
      if (isWindowsDrive && process.platform !== 'win32') return null

      const rawCandidate =
        isWindowsDrive || decoded.startsWith('/') ? path.normalize(decoded) : path.resolve(canonicalRoot, decoded)
      if (isUncPath(rawCandidate)) return null
      const parsedCandidate = AbsoluteFilePathSchema.safeParse(rawCandidate)
      if (!parsedCandidate.success) return null
      candidatePath = parsedCandidate.data
    }

    const canonicalTarget = await realpath(candidatePath)
    if (isUncPath(canonicalTarget)) return null
    if (canonicalTarget === canonicalRoot || !isCanonicalPathInside(canonicalTarget, canonicalRoot)) return null

    const mimeType = mime.getType(canonicalTarget)
    if (!mimeType || !ALLOWED_INLINE_IMAGE_MIMES.has(mimeType)) return null

    const snapshot = await openReadableFileSnapshot(canonicalTarget)
    try {
      if (snapshot.size > MAX_LOCAL_IMAGE_BYTES) return null
      if (inFlightBytes + snapshot.size > MAX_IN_FLIGHT_LOCAL_IMAGE_BYTES) return null
      inFlightBytes += snapshot.size
      try {
        const buf = await readStreamToBuffer(snapshot.createReadStream())
        return { data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), mimeType }
      } finally {
        inFlightBytes -= snapshot.size
      }
    } finally {
      await snapshot.close().catch(() => undefined)
    }
  } catch {
    return null
  }
}
