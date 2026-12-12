import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import inspector from 'node:inspector'
import path from 'node:path'

import { app } from 'electron'

import { application } from '@application'
import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { loggerService } from '@logger'
import { getActiveOAuthCallbackPorts } from '@main/ai/mcp/oauth/callback'

import {
  buildTlsTrustPolicy,
  DEFAULT_TLS_TRUST_POLICY,
  extractPemCertificates,
  MAX_CUSTOM_CA_FILES,
  type TlsTrustPolicy,
  type ValidatedCustomCa,
  validateCustomCaPem
} from './pure/certValidation'

const logger = loggerService.withContext('PluginHostBoundary')

export const MAX_CUSTOM_CA_FILE_BYTES = 512 * 1024 // 512 KiB
export { MAX_CUSTOM_CA_FILES }

export interface CustomCaFileInspection {
  readonly filePath: string
  readonly certificates: readonly ValidatedCustomCa[]
}

export interface LoadedTlsTrustPolicy {
  readonly policy: TlsTrustPolicy
  readonly certificates: readonly ValidatedCustomCa[]
  readonly errors: readonly string[]
}

export interface TlsPolicyProvider {
  getPolicy(): TlsTrustPolicy
  reload(): TlsTrustPolicy
  dispose(): void
}

function addValidPort(target: Set<number>, candidate: unknown): void {
  const num = typeof candidate === 'string' ? Number(candidate.trim()) : candidate
  if (typeof num === 'number' && Number.isInteger(num) && num >= 1 && num <= 65535) {
    target.add(num)
  }
}

function parsePortFromUrl(rawUrl: string | undefined): number | undefined {
  if (!rawUrl) return undefined
  try {
    const parsed = new URL(rawUrl)
    const port = Number(parsed.port)
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
  } catch {
    return undefined
  }
}

/**
 * Validates and inspects a PEM/CRT certificate file from disk without mutating preferences or state.
 */
export function inspectCustomCaFile(filePath: string, now: Date = new Date()): CustomCaFileInspection {
  const trimmed = filePath.trim()
  if (!trimmed || !path.isAbsolute(trimmed)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Custom CA certificate path must be an absolute path')
  }

  let stat: ReturnType<typeof statSync>
  try {
    stat = statSync(trimmed)
  } catch (err) {
    throw new PluginError(
      PluginErrorCode.NOT_FOUND,
      `Custom CA certificate file could not be read: ${err instanceof Error ? err.message : String(err)}`
    )
  }

  if (!stat.isFile()) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Custom CA certificate path must refer to a regular file')
  }
  if (stat.size <= 0) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Custom CA certificate file is empty')
  }
  if (stat.size > MAX_CUSTOM_CA_FILE_BYTES) {
    throw new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      `Custom CA certificate file exceeds ${MAX_CUSTOM_CA_FILE_BYTES} byte limit`
    )
  }

  const rawText = readFileSync(trimmed, 'utf8')
  const blocks = extractPemCertificates(rawText)
  const certificates = blocks.map((block) => validateCustomCaPem(block, now))

  return {
    filePath: trimmed,
    certificates
  }
}

/**
 * Loads validated custom CA certificate files into an immutable `TlsTrustPolicy`.
 * Fails closed to `DEFAULT_TLS_TRUST_POLICY` on any invalid, expired, or unreadable file.
 */
export function loadTlsTrustPolicyFromFiles(input: {
  readonly enabled: boolean
  readonly certPaths: readonly string[]
  readonly pinnedFingerprints?: readonly string[]
  readonly bundleOutputPath?: string
  readonly now?: Date
}): LoadedTlsTrustPolicy {
  if (!input.enabled || input.certPaths.length === 0) {
    return {
      policy: DEFAULT_TLS_TRUST_POLICY,
      certificates: [],
      errors: []
    }
  }

  const uniquePaths: string[] = []
  const seenPaths = new Set<string>()
  for (const rawPath of input.certPaths) {
    const trimmed = rawPath.trim()
    if (!trimmed || seenPaths.has(trimmed)) continue
    seenPaths.add(trimmed)
    uniquePaths.push(trimmed)
  }

  if (uniquePaths.length === 0) {
    return {
      policy: DEFAULT_TLS_TRUST_POLICY,
      certificates: [],
      errors: []
    }
  }

  if (uniquePaths.length > MAX_CUSTOM_CA_FILES) {
    return {
      policy: DEFAULT_TLS_TRUST_POLICY,
      certificates: [],
      errors: [`Too many custom CA certificate files (${uniquePaths.length} > ${MAX_CUSTOM_CA_FILES})`]
    }
  }

  const certificates: ValidatedCustomCa[] = []
  const errors: string[] = []

  for (const certPath of uniquePaths) {
    try {
      const inspected = inspectCustomCaFile(certPath, input.now)
      certificates.push(...inspected.certificates)
    } catch (err) {
      errors.push(`${certPath}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // Fail closed when any configured custom CA fails validation or reading so TLS trust never degrades silently.
  if (errors.length > 0 || certificates.length === 0) {
    return {
      policy: DEFAULT_TLS_TRUST_POLICY,
      certificates: [],
      errors
    }
  }

  // When pinned fingerprints are supplied, fail closed unless every loaded certificate matches an explicitly confirmed fingerprint.
  if (input.pinnedFingerprints !== undefined) {
    const pinnedSet = new Set(
      input.pinnedFingerprints.filter((fp): fp is string => typeof fp === 'string' && fp.trim().length > 0)
    )
    const unpinned = certificates.filter((cert) => !pinnedSet.has(cert.fingerprint256))
    if (pinnedSet.size === 0 || unpinned.length > 0) {
      return {
        policy: DEFAULT_TLS_TRUST_POLICY,
        certificates: [],
        errors: [
          pinnedSet.size === 0
            ? 'Custom CA certificates require explicit fingerprint confirmation'
            : `Unconfirmed custom CA fingerprint(s): ${unpinned.map((cert) => cert.fingerprint256).join(', ')}`
        ]
      }
    }
  }

  let bundleFilePath: string | undefined
  if (input.bundleOutputPath) {
    bundleFilePath = writeCustomCaBundleAtomically(
      input.bundleOutputPath,
      certificates.map((cert) => cert.pem)
    )
  }

  const policy = buildTlsTrustPolicy({
    enabled: true,
    pems: certificates.map((cert) => cert.pem),
    bundleFilePath,
    now: input.now
  })

  return {
    policy,
    certificates,
    errors: []
  }
}

function writeCustomCaBundleAtomically(bundleOutputPath: string, pems: readonly string[]): string {
  const dir = path.dirname(bundleOutputPath)
  mkdirSync(dir, { recursive: true })
  const tempPath = `${bundleOutputPath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tempPath, `${pems.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(tempPath, bundleOutputPath)
    return bundleOutputPath
  } catch (err) {
    try {
      rmSync(tempPath, { force: true })
    } catch {
      // Ignore cleanup error.
    }
    throw err
  }
}

/**
 * Watches host `PreferenceService` custom CA settings and translates them into a hot-reloadable
 * `TlsTrustPolicy` domain slice so broker/proxy modules never read raw preferences directly.
 */
export function createPreferenceTlsPolicyProvider(options?: { readonly bundleOutputPath?: string }): TlsPolicyProvider {
  let currentPolicy: TlsTrustPolicy = DEFAULT_TLS_TRUST_POLICY

  const reload = (): TlsTrustPolicy => {
    try {
      const prefService = application.get('PreferenceService')
      const enabled = prefService.get('feature.plugins.custom_ca.enabled') === true
      const rawPaths = prefService.get('feature.plugins.custom_ca.cert_paths')
      const certPaths = Array.isArray(rawPaths) ? rawPaths.filter((p): p is string => typeof p === 'string') : []
      const rawPinned = prefService.get('feature.plugins.custom_ca.pinned_fingerprints')
      const pinnedFingerprints = Array.isArray(rawPinned)
        ? rawPinned.filter((fp): fp is string => typeof fp === 'string')
        : []

      const loaded = loadTlsTrustPolicyFromFiles({
        enabled,
        certPaths,
        pinnedFingerprints,
        bundleOutputPath: options?.bundleOutputPath
      })

      if (loaded.errors.length > 0) {
        logger.warn('Custom CA configuration failed validation; falling back to default system TLS roots', {
          errors: loaded.errors
        })
      }
      currentPolicy = loaded.policy
    } catch {
      currentPolicy = DEFAULT_TLS_TRUST_POLICY
    }
    return currentPolicy
  }

  let unsubscribe: (() => void) | undefined
  try {
    const prefService = application.get('PreferenceService')
    reload()
    unsubscribe = prefService.subscribeMultipleChanges(
      [
        'feature.plugins.custom_ca.enabled',
        'feature.plugins.custom_ca.cert_paths',
        'feature.plugins.custom_ca.pinned_fingerprints'
      ],
      () => {
        reload()
      }
    )
  } catch {
    currentPolicy = DEFAULT_TLS_TRUST_POLICY
  }

  return {
    getPolicy: () => currentPolicy,
    reload,
    dispose: () => {
      unsubscribe?.()
      unsubscribe = undefined
    }
  }
}

/**
 * Collects Cherry Studio's live internal loopback listener ports (API gateway, Network DevTools,
 * CDP debugger, Node inspector, and IoC providers) so plugin SSRF guards always deny access to them.
 */
export function collectHostInternalLoopbackPorts(
  extraProviders?: Iterable<() => Iterable<number>>
): ReadonlySet<number> {
  const ports = new Set<number>()

  try {
    const apiGateway = application.get('ApiGatewayService')
    for (const port of apiGateway.getListeningPorts()) {
      addValidPort(ports, port)
    }
  } catch {
    // ApiGatewayService may not be registered in headless/unit environments.
  }

  try {
    const devtools =
      typeof application.getOptional === 'function'
        ? application.getOptional('MainNetworkDevtoolsService')
        : application.get('MainNetworkDevtoolsService')
    if (devtools) {
      addValidPort(ports, devtools.getListeningPort())
    }
  } catch {
    // MainNetworkDevtoolsService is dev-only and optional.
  }

  try {
    const traceBridge = application.get('ClaudeCodeTraceBridgeService')
    addValidPort(ports, traceBridge.getListeningPort())
  } catch {
    // ClaudeCodeTraceBridgeService may be inactive or unavailable in unit environments.
  }

  for (const port of getActiveOAuthCallbackPorts()) {
    addValidPort(ports, port)
  }

  try {
    addValidPort(ports, app?.commandLine?.getSwitchValue?.('remote-debugging-port'))
  } catch {
    // Ignore when Electron app commandLine is unavailable in unit tests.
  }

  try {
    addValidPort(ports, parsePortFromUrl(inspector.url()))
  } catch {
    // Ignore inspector lookup failures.
  }

  if (extraProviders) {
    for (const provider of extraProviders) {
      try {
        for (const port of provider()) {
          addValidPort(ports, port)
        }
      } catch (err) {
        logger.warn('Failed reading internal loopback ports from registered provider', err as Error)
      }
    }
  }

  return ports
}
