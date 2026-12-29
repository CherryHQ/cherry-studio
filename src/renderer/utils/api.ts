import { trim } from 'es-toolkit/compat'

import { formatApiHost, isBareVertexApiHost, withoutTrailingSlash } from '@shared/utils/api'

// Re-export from shared, for backward compatibility
export {
  formatApiHost,
  formatApiKeys,
  hasApiVersion,
  isFullImageRequestUrl,
  isWithTrailingSharp,
  joinApiKeyString,
  maskApiKey,
  normalizeFullImageRequestUrl,
  splitApiKeyString,
  withoutTrailingSharp,
  withoutTrailingSlash
} from '@shared/utils/api'

/**
 * Build the Vertex AI host URL.
 *
 * Caller supplies the v2 source-of-truth fields directly: `apiHost` from
 * `Provider.endpointConfigs[…].baseUrl`, `project` and `location` from
 * `Provider.authConfig` (`iam-gcp` discriminator). No Redux access.
 */
export function formatVertexApiHost(input: { apiHost?: string; project: string; location: string }): string {
  const { apiHost, project, location } = input
  const trimmedHost = withoutTrailingSlash(trim(apiHost ?? ''))
  if (!trimmedHost || isBareVertexApiHost(trimmedHost)) {
    const host =
      location === 'global' ? 'https://aiplatform.googleapis.com' : `https://${location}-aiplatform.googleapis.com`
    return `${formatApiHost(host)}/projects/${project}/locations/${location}`
  }
  return formatApiHost(trimmedHost)
}

const IPV6_HOSTNAME_REGEX = /^\[[0-9a-fA-F:]+\]$/
const FORBIDDEN_HOST_CHAR_REGEX = /[\s%#/:<>?@[\\\]^|]/

const HTTP_AUTHORITY_REGEX = /^https?:\/\/([^/?#\\]+)/i

function hasValidRawHttpAuthority(trimmedUrl: string): boolean {
  const authorityMatch = HTTP_AUTHORITY_REGEX.exec(trimmedUrl)
  if (!authorityMatch) {
    return false
  }
  const authority = authorityMatch[1]
  // URL strips tabs and newlines before parsing. Check the original host and port, excluding userinfo.
  const rawHostPort = authority.slice(authority.lastIndexOf('@') + 1)
  return Boolean(rawHostPort) && !/\s/.test(rawHostPort)
}

function hasForbiddenDomainChar(hostname: string): boolean {
  if (FORBIDDEN_HOST_CHAR_REGEX.test(hostname)) {
    return true
  }
  for (let i = 0; i < hostname.length; i += 1) {
    const code = hostname.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) {
      return true
    }
  }
  return false
}

/**
 * 验证 API 主机地址是否合法。
 *
 * @param {string} apiHost - 需要验证的 API 主机地址。
 * @returns {boolean} 如果是合法的 URL 则返回 true，否则返回 false。
 */
export function validateApiHost(apiHost: string): boolean {
  // 允许apiHost为空
  const trimmed = trim(apiHost)
  if (!trimmed) {
    return true
  }
  if (!hasValidRawHttpAuthority(trimmed)) {
    return false
  }
  try {
    const url = new URL(trimmed)
    // 验证协议是否为 http 或 https
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return false
    }
    if (!url.hostname) {
      return false
    }
    // Chromium can encode forbidden hostname characters (e.g. example%20.com)
    // that Node rejects when the main process sends the request.
    if (!IPV6_HOSTNAME_REGEX.test(url.hostname) && hasForbiddenDomainChar(url.hostname)) {
      return false
    }
    return true
  } catch {
    return false
  }
}
