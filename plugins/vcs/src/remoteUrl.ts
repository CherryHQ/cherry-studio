export interface ParsedGitRemoteUrl {
  readonly url: string
  readonly host: string
  readonly segments: readonly string[]
  readonly repoName: string
  readonly relativeTargetSegments: readonly string[]
  readonly canonicalKey: string
  readonly repositoryKey: string
}

const SUPPORTED_URL_SCHEMES = new Set(['https:', 'http:', 'ssh:', 'git:'])
const UNSAFE_PATH_CHARS = /[<>:"|?*\\]/
const SCP_REMOTE_PATTERN = /^(?:[^@/\s]+@)?([a-zA-Z0-9.-]+):(\/?[^:\s]+)$/
const INVALID_BRANCH_CHARS = /[\s\\~^:?*[]/

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function normalizeHost(rawHost: string, rawPort?: string): string | null {
  const host = rawHost.trim().toLowerCase()
  if (!host || host.includes('..') || UNSAFE_PATH_CHARS.test(host) || hasControlChar(host)) return null
  if (host.startsWith('.') || host.endsWith('.') || host.startsWith('-') || host.endsWith('-')) return null
  if (!/^[a-z0-9.-]+$/.test(host)) return null
  if (!rawPort) return host
  if (!/^\d{1,5}$/.test(rawPort)) return null
  return `${host}:${rawPort}`
}

function parseRepoSegments(rawPath: string): readonly string[] | null {
  let trimmed = rawPath.replace(/^\/+/, '').replace(/\/+$/, '')
  if (trimmed.endsWith('.git')) {
    trimmed = trimmed.slice(0, -'.git'.length).replace(/\/+$/, '')
  }
  if (!trimmed) return null
  const segments = trimmed.split('/')
  if (segments.length === 0) return null
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || UNSAFE_PATH_CHARS.test(segment) || hasControlChar(segment)) {
      return null
    }
  }
  return segments
}

export function parseGitRemoteUrl(raw: string): ParsedGitRemoteUrl | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('-') || /\s/.test(trimmed) || hasControlChar(trimmed)) {
    return null
  }
  if (/^(?:ext|fd)::/i.test(trimmed)) {
    return null
  }

  let host: string | null = null
  let repositoryPath = ''

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    const schemeEnd = trimmed.indexOf('://')
    const pathStart = trimmed.indexOf('/', schemeEnd + 3)
    if (pathStart >= 0) {
      const rawPath = trimmed.slice(pathStart).split(/[?#]/, 1)[0]
      for (const rawSeg of rawPath.split('/')) {
        if (rawSeg === '.' || rawSeg === '..') return null
        let decodedSeg: string
        try {
          decodedSeg = decodeURIComponent(rawSeg)
        } catch {
          return null
        }
        if (decodedSeg === '.' || decodedSeg === '..' || decodedSeg.includes('/') || decodedSeg.includes('\\')) {
          return null
        }
      }
    }
    let parsedUrl: URL
    try {
      parsedUrl = new URL(trimmed)
    } catch {
      return null
    }
    if (!SUPPORTED_URL_SCHEMES.has(parsedUrl.protocol.toLowerCase())) {
      return null
    }
    if (parsedUrl.search || parsedUrl.hash) {
      return null
    }
    host = normalizeHost(parsedUrl.hostname, parsedUrl.port)
    let decodedPath: string
    try {
      decodedPath = decodeURIComponent(parsedUrl.pathname)
    } catch {
      return null
    }
    repositoryPath = decodedPath
  } else {
    const match = trimmed.match(SCP_REMOTE_PATTERN)
    if (!match) return null
    const [, rawHost, rawPath] = match
    // Reject Windows drive-letter paths (e.g. C:\repo or C:/repo).
    if (rawHost.length === 1 && /^[a-zA-Z]$/.test(rawHost)) {
      return null
    }
    host = normalizeHost(rawHost)
    repositoryPath = rawPath
  }

  const segments = parseRepoSegments(repositoryPath)
  if (!host || !segments || segments.length === 0) {
    return null
  }

  const repositoryKey = `${host}/${repositoryPath.replace(/^\/+/, '').replace(/\/+$/, '').toLowerCase()}`
  const repoName = segments[segments.length - 1]
  const safeHostDir = host.replace(/:/g, '_')
  const relativeTargetSegments = host === 'github.com' && segments.length === 2 ? segments : [safeHostDir, ...segments]
  const canonicalKey = `${host}/${segments.map((segment) => segment.toLowerCase()).join('/')}`

  return {
    url: trimmed,
    host,
    segments,
    repoName,
    relativeTargetSegments,
    canonicalKey,
    repositoryKey
  }
}

export function isValidGitBranchName(branch: string): boolean {
  if (!branch || branch.startsWith('-')) return false
  if (INVALID_BRANCH_CHARS.test(branch) || hasControlChar(branch)) return false
  if (branch.startsWith('/') || branch.endsWith('/') || branch.includes('//')) return false
  if (branch.includes('..') || branch.includes('@{') || branch.endsWith('.')) return false
  if (branch === '@' || branch === 'HEAD' || branch.endsWith('.lock')) return false
  const parts = branch.split('/')
  return parts.every((part) => Boolean(part) && !part.startsWith('.') && !part.endsWith('.lock'))
}
