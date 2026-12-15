import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import tls from 'node:tls'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { PluginError } from '@cherrystudio/plugin-sdk'

import {
  buildTlsTrustPolicy,
  DEFAULT_TLS_TRUST_POLICY,
  extractPemCertificates,
  getTlsTrustPolicyKey,
  MAX_CUSTOM_CA_FILES,
  validateCustomCaPem
} from '../pure/certValidation'

describe('certValidation', () => {
  let tempDir: string
  let validCaPem: string
  let nonCaLeafPem: string

  beforeAll(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'cherry-cert-test-'))

    const caKey = path.join(tempDir, 'ca.key')
    const caCert = path.join(tempDir, 'ca.pem')
    const caConf = path.join(tempDir, 'ca.cnf')
    writeFileSync(
      caConf,
      `[req]\ndistinguished_name=dn\nx509_extensions=v3_ca\nprompt=no\n[dn]\nCN=Cherry Test CA\n[v3_ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n`
    )
    execFileSync('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '30',
      '-keyout',
      caKey,
      '-out',
      caCert,
      '-config',
      caConf
    ])
    validCaPem = readFileSync(caCert, 'utf8')

    const leafKey = path.join(tempDir, 'leaf.key')
    const leafCert = path.join(tempDir, 'leaf.pem')
    const leafConf = path.join(tempDir, 'leaf.cnf')
    writeFileSync(
      leafConf,
      `[req]\ndistinguished_name=dn\nx509_extensions=v3_leaf\nprompt=no\n[dn]\nCN=leaf.local\n[v3_leaf]\nbasicConstraints=CA:FALSE\n`
    )
    execFileSync('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '30',
      '-keyout',
      leafKey,
      '-out',
      leafCert,
      '-config',
      leafConf
    ])
    nonCaLeafPem = readFileSync(leafCert, 'utf8')
  })

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('validates a valid CA PEM and inspects basicConstraints CA flag', () => {
    const info = validateCustomCaPem(validCaPem)
    expect(info.subject).toContain('CN=Cherry Test CA')
    expect(info.issuer).toContain('CN=Cherry Test CA')
    expect(info.fingerprint256).toMatch(/^[0-9A-F:]+$/)
    expect(info.isCa).toBe(true)

    const leafInfo = validateCustomCaPem(nonCaLeafPem)
    expect(leafInfo.isCa).toBe(false)
  })

  it('rejects empty, malformed, multi-cert, not-yet-valid, and expired PEMs', () => {
    expect(() => validateCustomCaPem('')).toThrow(PluginError)
    expect(() => validateCustomCaPem('not a cert')).toThrow(PluginError)
    expect(() => validateCustomCaPem(`${validCaPem}\n${nonCaLeafPem}`)).toThrow(PluginError)

    const farFuture = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)
    expect(() => validateCustomCaPem(validCaPem, farFuture)).toThrow(/expired/i)

    const farPast = new Date('2000-01-01T00:00:00Z')
    expect(() => validateCustomCaPem(validCaPem, farPast)).toThrow(/not yet valid/i)
  })

  it('defaults to { mode: "default" } when disabled or empty, and appends tls.rootCertificates when enabled', () => {
    expect(buildTlsTrustPolicy({ enabled: false, pems: [validCaPem] })).toEqual(DEFAULT_TLS_TRUST_POLICY)
    expect(buildTlsTrustPolicy({ enabled: true, pems: [] })).toEqual(DEFAULT_TLS_TRUST_POLICY)

    const policy = buildTlsTrustPolicy({
      enabled: true,
      pems: [validCaPem, validCaPem], // duplicate PEM deduped
      bundleFilePath: '/tmp/custom-ca-bundle.pem'
    })
    expect(policy.mode).toBe('append-custom-ca')
    if (policy.mode === 'append-custom-ca') {
      expect(policy.fingerprints).toHaveLength(1)
      expect(policy.bundleFilePath).toBe('/tmp/custom-ca-bundle.pem')
      expect(policy.rootCAs.length).toBe(tls.rootCertificates.length + 1)
      expect(policy.rootCAs[policy.rootCAs.length - 1]).toBe(validCaPem.trim())
    }

    expect(getTlsTrustPolicyKey(DEFAULT_TLS_TRUST_POLICY)).toBe('default')
    expect(getTlsTrustPolicyKey(policy)).toContain('append-custom-ca:')
  })

  it('strictly validates balanced CERTIFICATE PEM blocks and exports MAX_CUSTOM_CA_FILES = 16', () => {
    expect(MAX_CUSTOM_CA_FILES).toBe(16)
    expect(() =>
      extractPemCertificates(`-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n${validCaPem}`)
    ).toThrow(PluginError)
    expect(() => extractPemCertificates(`-----BEGIN CERTIFICATE-----\n${validCaPem}`)).toThrow(PluginError)
    expect(() => extractPemCertificates(`-----END CERTIFICATE-----`)).toThrow(PluginError)
    expect(() => extractPemCertificates(`${validCaPem}\n-----BEGIN CERTIFICATE-----\ntruncated`)).toThrow(PluginError)
    expect(() => validateCustomCaPem(`${validCaPem}\n-----END CERTIFICATE-----`)).toThrow(PluginError)
    expect(extractPemCertificates(`comment line\n${validCaPem}\n${nonCaLeafPem}`)).toHaveLength(2)
  })
})
