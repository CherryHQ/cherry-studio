import path from 'node:path'

import { resolveRemoteFetchUrl, sanitizeRemoteUrl } from '@main/utils/remoteUrlSafety'

import type { NativeSecurityLevel } from '../native/browserApiContract'

export const AGENT_DOWNLOAD_MAX_BYTES = 50 * 1024 * 1024
export const AGENT_SESSION_QUOTA_BYTES = 200 * 1024 * 1024

const SAFE_DOCUMENT_EXTENSIONS = new Set([
  '.pdf',
  '.csv',
  '.json',
  '.txt',
  '.md',
  '.xlsx',
  '.xls',
  '.docx',
  '.doc',
  '.pptx',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.svg'
])

const ARCHIVE_EXTENSIONS = new Set(['.zip', '.tar', '.gz', '.tgz', '.7z', '.rar', '.bz2', '.xz'])

const EXECUTABLE_EXTENSIONS = new Set([
  '.dmg',
  '.pkg',
  '.app',
  '.exe',
  '.msi',
  '.sh',
  '.command',
  '.bat',
  '.ps1',
  '.vbs',
  '.scr',
  '.crx',
  '.dll',
  '.so',
  '.dylib',
  '.jar',
  '.apk',
  '.deb',
  '.rpm'
])

const MIME_TO_EXTENSION: Record<string, string> = {
  'application/pdf': '.pdf',
  'text/csv': '.csv',
  'application/json': '.json',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'application/zip': '.zip'
}

const SAFE_DANGER_TYPES = new Set(['', 'not-dangerous', 'allowlisted-by-policy', 'deep-scanned-safe'])

export interface AgentDownloadPolicyInput {
  url: string
  urlChain?: string[]
  suggestedFilename?: string
  mimeType?: string
  totalBytes?: number
  sourceUrl?: string
  sourceSecurityLevel?: NativeSecurityLevel
  dangerType?: string
  sessionUsedBytes?: number
}

export interface AgentDownloadPolicyResult {
  decision: 'allow' | 'require_approval' | 'block'
  reason: string
  sanitizedFilename: string
  maxBytes: number
}

export function sanitizeDownloadFilename(suggestedFilename: string, url?: string, mimeType?: string): string {
  let raw = suggestedFilename.trim()
  if (!raw && url) {
    try {
      const parsed = new URL(url)
      raw = path.posix.basename(parsed.pathname)
    } catch {
      raw = ''
    }
  }

  // Strip directory segments, traversal markers, control characters, and reserved characters.
  const withoutSeparators = raw.split(/[\\/]/).pop() ?? ''
  const withoutControl = Array.from(withoutSeparators, (ch) => {
    const code = ch.charCodeAt(0)
    return code <= 0x1f || code === 0x7f ? '_' : ch
  }).join('')
  let cleaned = withoutControl
    .replace(/[<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim()

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = 'download'
  }

  const normalizedMime = mimeType?.split(';')[0]?.trim().toLowerCase() ?? ''
  if (!path.extname(cleaned) && normalizedMime && MIME_TO_EXTENSION[normalizedMime]) {
    cleaned += MIME_TO_EXTENSION[normalizedMime]
  }

  if (cleaned.length > 180) {
    const ext = path.extname(cleaned).slice(0, 20)
    const stem = cleaned.slice(0, 180 - ext.length)
    cleaned = `${stem}${ext}`
  }

  return cleaned
}

export function isBlockedDownloadUrl(rawUrl: string): { blocked: boolean; reason?: string } {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { blocked: true, reason: 'Invalid download URL' }
  }

  if (parsed.protocol === 'blob:' || parsed.protocol === 'data:') {
    return { blocked: false }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { blocked: true, reason: `Blocked protocol: ${parsed.protocol}` }
  }

  try {
    sanitizeRemoteUrl(rawUrl, undefined, false)
  } catch (error) {
    return { blocked: true, reason: error instanceof Error ? error.message : 'Blocked remote address' }
  }

  return { blocked: false }
}

/**
 * Enforces SSRF protection including DNS resolution before dispatching a
 * download request or following a redirect hop.
 */
export async function validateDownloadUrlPreRequest(
  rawUrl: string,
  signal?: AbortSignal
): Promise<{ blocked: boolean; reason?: string }> {
  const literal = isBlockedDownloadUrl(rawUrl)
  if (literal.blocked) {
    return literal
  }

  const parsed = new URL(rawUrl)
  if (parsed.protocol === 'blob:' || parsed.protocol === 'data:') {
    return { blocked: false }
  }

  try {
    await resolveRemoteFetchUrl(rawUrl, { allowPrivateNetwork: false, rejectMixedPrivateAddresses: true, signal })
    return { blocked: false }
  } catch (error) {
    return { blocked: true, reason: error instanceof Error ? error.message : 'Blocked remote address' }
  }
}

function getHttpOrigin(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin
    }
  } catch {
    return undefined
  }
  return undefined
}

export function evaluateAgentDownloadPolicy(input: AgentDownloadPolicyInput): AgentDownloadPolicyResult {
  const sanitizedFilename = sanitizeDownloadFilename(input.suggestedFilename ?? '', input.url, input.mimeType)
  const ext = path.extname(sanitizedFilename).toLowerCase()
  const sessionUsed = Math.max(0, input.sessionUsedBytes ?? 0)
  const remainingQuota = Math.max(0, AGENT_SESSION_QUOTA_BYTES - sessionUsed)
  const maxBytes = Math.min(AGENT_DOWNLOAD_MAX_BYTES, remainingQuota)

  const urlCheck = isBlockedDownloadUrl(input.url)
  if (urlCheck.blocked) {
    return {
      decision: 'block',
      reason: urlCheck.reason ?? 'Blocked download URL',
      sanitizedFilename,
      maxBytes: 0
    }
  }

  for (const hopUrl of input.urlChain ?? []) {
    const hopCheck = isBlockedDownloadUrl(hopUrl)
    if (hopCheck.blocked) {
      return {
        decision: 'block',
        reason: hopCheck.reason ?? 'Blocked redirect hop in download chain',
        sanitizedFilename,
        maxBytes: 0
      }
    }
  }

  if (input.sourceSecurityLevel === 'dangerous') {
    return {
      decision: 'block',
      reason: 'Downloads are blocked on dangerous pages',
      sanitizedFilename,
      maxBytes: 0
    }
  }

  if (input.dangerType && !SAFE_DANGER_TYPES.has(input.dangerType)) {
    return {
      decision: 'block',
      reason: `Blocked by Chromium danger classification: ${input.dangerType}`,
      sanitizedFilename,
      maxBytes: 0
    }
  }

  if (EXECUTABLE_EXTENSIONS.has(ext)) {
    return {
      decision: 'block',
      reason: `Executable or installer extension is blocked: ${ext}`,
      sanitizedFilename,
      maxBytes: 0
    }
  }

  if (remainingQuota === 0) {
    return {
      decision: 'block',
      reason: 'Session download quota exceeded',
      sanitizedFilename,
      maxBytes: 0
    }
  }

  const totalBytes = Math.max(0, input.totalBytes ?? 0)
  if (totalBytes > maxBytes) {
    return {
      decision: 'require_approval',
      reason: `Download size (${totalBytes} bytes) exceeds auto-allow limit (${maxBytes} bytes)`,
      sanitizedFilename,
      maxBytes: AGENT_SESSION_QUOTA_BYTES - sessionUsed
    }
  }

  const parsedTarget = new URL(input.url)
  if (parsedTarget.protocol === 'http:') {
    return {
      decision: 'require_approval',
      reason: 'Cleartext HTTP downloads require explicit approval',
      sanitizedFilename,
      maxBytes
    }
  }

  if (parsedTarget.protocol === 'https:') {
    const sourceOrigin = getHttpOrigin(input.sourceUrl)
    if (sourceOrigin && sourceOrigin !== parsedTarget.origin) {
      return {
        decision: 'require_approval',
        reason: `Cross-origin download (${sourceOrigin} -> ${parsedTarget.origin}) requires approval`,
        sanitizedFilename,
        maxBytes
      }
    }
  }

  if (ARCHIVE_EXTENSIONS.has(ext)) {
    return {
      decision: 'require_approval',
      reason: `Archive download (${ext}) requires approval`,
      sanitizedFilename,
      maxBytes
    }
  }

  if (!ext || !SAFE_DOCUMENT_EXTENSIONS.has(ext)) {
    return {
      decision: 'require_approval',
      reason: `Unallowlisted file extension (${ext || 'none'}) requires approval`,
      sanitizedFilename,
      maxBytes
    }
  }

  return {
    decision: 'allow',
    reason: 'Safe document/media download from same-origin non-dangerous page',
    sanitizedFilename,
    maxBytes
  }
}
