import { X509Certificate } from 'node:crypto'
import tls from 'node:tls'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'

export type TlsTrustPolicy =
  | { readonly mode: 'default' }
  | {
      readonly mode: 'append-custom-ca'
      readonly rootCAs: readonly string[]
      readonly fingerprints: readonly string[]
      readonly bundleFilePath?: string
    }

export const DEFAULT_TLS_TRUST_POLICY: TlsTrustPolicy = Object.freeze({ mode: 'default' })

export interface ValidatedCustomCa {
  readonly pem: string
  readonly subject: string
  readonly issuer: string
  readonly validTo: string
  readonly fingerprint256: string
  readonly isCa: boolean
}

export const MAX_CUSTOM_CA_FILES = 16

const BEGIN_CERT_MARKER = '-----BEGIN CERTIFICATE-----'
const END_CERT_MARKER = '-----END CERTIFICATE-----'
const PEM_BOUNDARY_RE = /-----(BEGIN|END) ([A-Z0-9 ]+)-----/g

/**
 * Extracts individual PEM certificate blocks from a certificate file or bundle string.
 * Rejects empty files, non-CERTIFICATE PEM blocks (such as private keys), or unbalanced/nested markers.
 */
export function extractPemCertificates(rawText: string): string[] {
  const blocks: string[] = []
  let openStart = -1
  PEM_BOUNDARY_RE.lastIndex = 0

  let match: RegExpExecArray | null
  while ((match = PEM_BOUNDARY_RE.exec(rawText)) !== null) {
    const [, boundaryKind, label] = match
    if (label !== 'CERTIFICATE') {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Custom CA file contains disallowed PEM block "${label}"`)
    }
    if (boundaryKind === 'BEGIN') {
      if (openStart !== -1) {
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Custom CA file contains nested CERTIFICATE blocks')
      }
      openStart = match.index
    } else {
      if (openStart === -1) {
        throw new PluginError(
          PluginErrorCode.INVALID_ARGUMENT,
          'Custom CA file contains unmatched END CERTIFICATE marker'
        )
      }
      blocks.push(rawText.slice(openStart, match.index + match[0].length).trim())
      openStart = -1
    }
  }

  if (openStart !== -1) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Custom CA file contains unclosed BEGIN CERTIFICATE block')
  }
  if (blocks.length === 0) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Custom CA file contains no PEM CERTIFICATE blocks')
  }
  return blocks
}

/**
 * Parses and validates a single PEM-encoded X.509 certificate for custom CA trust.
 * Rejects malformed PEMs, multi-certificate or unbalanced bundles, and expired or not-yet-valid certificates.
 */
export function validateCustomCaPem(pem: string, now: Date = new Date()): ValidatedCustomCa {
  const trimmed = pem.trim()
  if (!trimmed) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Custom CA PEM is empty')
  }

  const beginCount = trimmed.split(BEGIN_CERT_MARKER).length - 1
  const endCount = trimmed.split(END_CERT_MARKER).length - 1
  const beginIndex = trimmed.indexOf(BEGIN_CERT_MARKER)
  const endIndex = trimmed.indexOf(END_CERT_MARKER)
  if (beginCount !== 1 || endCount !== 1 || beginIndex === -1 || endIndex <= beginIndex) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Custom CA PEM must contain exactly one CERTIFICATE block')
  }

  let cert: X509Certificate
  try {
    cert = new X509Certificate(trimmed)
  } catch (err) {
    throw new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      `Invalid X.509 certificate PEM: ${err instanceof Error ? err.message : String(err)}`
    )
  }

  const validFromMs = Date.parse(cert.validFrom)
  const validToMs = Date.parse(cert.validTo)
  const nowMs = now.getTime()

  if (Number.isNaN(validFromMs) || Number.isNaN(validToMs)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Certificate has invalid validity timestamps')
  }
  if (nowMs < validFromMs) {
    throw new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      `Certificate is not yet valid (validFrom: ${cert.validFrom})`
    )
  }
  if (nowMs > validToMs) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Certificate is expired (validTo: ${cert.validTo})`)
  }

  return {
    pem: trimmed,
    subject: cert.subject,
    issuer: cert.issuer,
    validTo: cert.validTo,
    fingerprint256: cert.fingerprint256,
    isCa: cert.ca
  }
}

export interface BuildTlsTrustPolicyInput {
  readonly enabled: boolean
  readonly pems: readonly string[]
  readonly bundleFilePath?: string
  readonly now?: Date
}

/**
 * Builds an immutable `TlsTrustPolicy`. When disabled or empty, returns `{ mode: 'default' }`.
 * When enabled, appends validated PEMs to `tls.rootCertificates` so public HTTPS trust stays intact.
 */
export function buildTlsTrustPolicy(input: BuildTlsTrustPolicyInput): TlsTrustPolicy {
  if (!input.enabled || input.pems.length === 0) {
    return DEFAULT_TLS_TRUST_POLICY
  }

  const seenFingerprints = new Set<string>()
  const customPems: string[] = []
  const fingerprints: string[] = []

  for (const rawPem of input.pems) {
    const validated = validateCustomCaPem(rawPem, input.now)
    if (seenFingerprints.has(validated.fingerprint256)) continue
    seenFingerprints.add(validated.fingerprint256)
    customPems.push(validated.pem)
    fingerprints.push(validated.fingerprint256)
  }

  return {
    mode: 'append-custom-ca',
    rootCAs: [...tls.rootCertificates, ...customPems],
    fingerprints,
    ...(input.bundleFilePath !== undefined ? { bundleFilePath: input.bundleFilePath } : {})
  }
}

/** Stable comparison key for hot-reloading dispatchers when `TlsTrustPolicy` changes. */
export function getTlsTrustPolicyKey(policy: TlsTrustPolicy): string {
  if (policy.mode === 'default') return 'default'
  return `append-custom-ca:${policy.fingerprints.join(',')}:${policy.bundleFilePath ?? ''}`
}
