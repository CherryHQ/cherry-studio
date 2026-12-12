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

const BEGIN_CERT_MARKER = '-----BEGIN CERTIFICATE-----'
const PEM_CERT_BLOCK_RE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g

/**
 * Extracts individual PEM certificate blocks from a certificate file or bundle string.
 * Rejects files containing zero valid PEM certificate blocks.
 */
export function extractPemCertificates(rawText: string): string[] {
  const matches = rawText.match(PEM_CERT_BLOCK_RE)
  if (!matches || matches.length === 0) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Custom CA file contains no PEM CERTIFICATE blocks')
  }
  return matches.map((block) => block.trim())
}

/**
 * Parses and validates a single PEM-encoded X.509 certificate for custom CA trust.
 * Rejects malformed PEMs, multi-certificate bundles, and expired or not-yet-valid certificates.
 */
export function validateCustomCaPem(pem: string, now: Date = new Date()): ValidatedCustomCa {
  const trimmed = pem.trim()
  if (!trimmed) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Custom CA PEM is empty')
  }

  const markerCount = trimmed.split(BEGIN_CERT_MARKER).length - 1
  if (markerCount !== 1) {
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
