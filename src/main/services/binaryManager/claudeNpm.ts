import { net } from 'electron'
import { valid as semverValid } from 'semver'

import { CHINA_NPM_REGISTRY, OFFICIAL_NPM_REGISTRY } from '@main/utils/packageRegistry'

const PACKAGE_NAME = '@anthropic-ai/claude-code-win32-arm64'

export function claudeNpmRegistries(registry = OFFICIAL_NPM_REGISTRY): string[] {
  const base = registry.replace(/\/+$/, '')
  if (base === CHINA_NPM_REGISTRY) return [base, OFFICIAL_NPM_REGISTRY]
  if (base === OFFICIAL_NPM_REGISTRY) return [base, CHINA_NPM_REGISTRY]
  return [base]
}

/**
 * @quirk mise-windows-arm64-claude-archive: Resolve @anthropic-ai/claude-code-win32-arm64 tarball URL+SHA-512 for mise HTTP backend on Windows ARM64
 * @why Bundled mise 2026.7.14 omits the Windows ARM64 override and its npm installer generates a shim that runs Node on claude.exe (ERR_UNKNOWN_FILE_EXTENSION)
 * @revisit Remove once bundled mise ships native win32-arm64 Claude binary resolution without broken npm Node shims
 */
export async function resolveClaudeNpmPackage(
  registry: string,
  requested: string
): Promise<{ version: string; toolSpec: string }> {
  const base = registry.replace(/\/+$/, '')
  const version = semverValid(requested) ?? requested
  const response = await net.fetch(`${base}/${PACKAGE_NAME}/${encodeURIComponent(version)}`, {
    signal: AbortSignal.timeout(30_000)
  })
  if (!response.ok) throw new Error(`Claude npm metadata request failed: HTTP ${response.status}`)
  const metadata = (await response.json()) as {
    name?: unknown
    version?: unknown
    dist?: { integrity?: unknown }
  }
  const resolved = typeof metadata.version === 'string' ? semverValid(metadata.version) : null
  if (metadata.name !== PACKAGE_NAME || !resolved || (semverValid(version) && resolved !== version)) {
    throw new Error('Claude npm metadata does not match the requested platform and version')
  }
  const integrity = metadata.dist?.integrity
  const digest = typeof integrity === 'string' ? /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(integrity)?.[1] : undefined
  if (!digest) throw new Error('Claude npm package is missing a valid SHA-512 integrity digest')
  const options = {
    url: `${base}/${PACKAGE_NAME}/-/claude-code-win32-arm64-{{ version }}.tgz`,
    bin: 'claude.exe',
    strip_components: 1,
    checksum: `sha512:${Buffer.from(digest, 'base64').toString('hex')}`,
    version_list_url: `${base}/${PACKAGE_NAME}`,
    version_json_path: '$.versions.*.version'
  }
  // mise splits tool arguments on @ before parsing TOML option strings.
  const toolOptions = Object.entries(options)
    .map(([key, value]) => `${key}=${JSON.stringify(value).replaceAll('@', '\\u0040')}`)
    .join(',')
  return { version: resolved, toolSpec: `claude[${toolOptions}]@${resolved}` }
}
