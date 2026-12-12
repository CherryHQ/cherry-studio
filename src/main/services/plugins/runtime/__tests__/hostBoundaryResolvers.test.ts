import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { CallBackServer } from '@main/ai/mcp/oauth/callback'
import { BaseService, Conditional, Injectable, Phase, ServiceContainer, ServicePhase, when } from '@main/core/lifecycle'
import { createScopedProxyDispatcher } from '@main/services/proxy/NodeProxyBackend'

import {
  collectHostInternalLoopbackPorts,
  inspectCustomCaFile,
  loadTlsTrustPolicyFromFiles,
  MAX_CUSTOM_CA_FILES
} from '../hostBoundaryResolvers'
import { PluginHostService } from '../PluginHostService'
import { DEFAULT_TLS_TRUST_POLICY, extractPemCertificates } from '../pure/certValidation'

function generateSelfSignedCert(
  dir: string,
  opts?: { readonly expired?: boolean; readonly prefix?: string }
): { readonly caPath: string; readonly caPem: string; readonly key: string; readonly cert: string } {
  const prefix = opts?.prefix ?? 'ca'
  const caKey = path.join(dir, `${prefix}.key`)
  const caCert = path.join(dir, `${prefix}.pem`)
  const srvKey = path.join(dir, `${prefix}-srv.key`)
  const srvCsr = path.join(dir, `${prefix}-srv.csr`)
  const srvCert = path.join(dir, `${prefix}-srv.crt`)
  const ext = path.join(dir, `${prefix}-ext.cnf`)

  execFileSync('openssl', ['genrsa', '-out', caKey, '2048'], { stdio: 'ignore' })
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-new',
      '-nodes',
      '-key',
      caKey,
      '-sha256',
      '-days',
      opts?.expired ? '1' : '30',
      '-out',
      caCert,
      '-subj',
      '/CN=HostBoundaryTestCA'
    ],
    { stdio: 'ignore' }
  )
  execFileSync('openssl', ['genrsa', '-out', srvKey, '2048'], { stdio: 'ignore' })
  execFileSync('openssl', ['req', '-new', '-key', srvKey, '-out', srvCsr, '-subj', '/CN=127.0.0.1'], {
    stdio: 'ignore'
  })
  writeFileSync(ext, 'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n', 'utf8')
  execFileSync(
    'openssl',
    [
      'x509',
      '-req',
      '-in',
      srvCsr,
      '-CA',
      caCert,
      '-CAkey',
      caKey,
      '-CAcreateserial',
      '-out',
      srvCert,
      '-days',
      '30',
      '-sha256',
      '-extfile',
      ext
    ],
    { stdio: 'ignore' }
  )

  return {
    caPath: caCert,
    caPem: readFileSync(caCert, 'utf8'),
    key: readFileSync(srvKey, 'utf8'),
    cert: readFileSync(srvCert, 'utf8')
  }
}

describe('hostBoundaryResolvers & PluginHostService wiring', () => {
  const tempDirs: string[] = []
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
    BaseService.resetInstances()
  })

  function makeTempDir(prefix = 'cherry-host-boundary-'): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  it('extracts PEM blocks, validates files, writes atomic bundles, and fails closed on invalid CA files', () => {
    const dir = makeTempDir()
    const ca1 = generateSelfSignedCert(dir, { prefix: 'ca1' })
    const ca2 = generateSelfSignedCert(dir, { prefix: 'ca2' })
    const combinedPath = path.join(dir, 'bundle.pem')
    writeFileSync(combinedPath, `# header comment\n${ca1.caPem}\n${ca2.caPem}\n`, 'utf8')

    const extracted = extractPemCertificates(readFileSync(combinedPath, 'utf8'))
    expect(extracted).toHaveLength(2)

    const inspected = inspectCustomCaFile(combinedPath)
    expect(inspected.filePath).toBe(combinedPath)
    expect(inspected.certificates).toHaveLength(2)
    expect(inspected.certificates[0]?.subject).toContain('HostBoundaryTestCA')

    const disabledLoad = loadTlsTrustPolicyFromFiles({ enabled: false, certPaths: [combinedPath] })
    expect(disabledLoad.policy).toEqual(DEFAULT_TLS_TRUST_POLICY)

    const bundleOutputPath = path.join(dir, 'out', 'custom-ca-bundle.pem')
    const enabledLoad = loadTlsTrustPolicyFromFiles({
      enabled: true,
      certPaths: [combinedPath],
      bundleOutputPath
    })
    expect(enabledLoad.errors).toEqual([])
    expect(enabledLoad.policy.mode).toBe('append-custom-ca')
    if (enabledLoad.policy.mode === 'append-custom-ca') {
      expect(enabledLoad.policy.bundleFilePath).toBe(bundleOutputPath)
      expect(existsSync(bundleOutputPath)).toBe(true)
    }

    // Fail closed if any configured file is invalid or expired.
    const invalidFile = path.join(dir, 'invalid.pem')
    writeFileSync(invalidFile, 'not a certificate', 'utf8')
    const failedLoad = loadTlsTrustPolicyFromFiles({
      enabled: true,
      certPaths: [combinedPath, invalidFile]
    })
    expect(failedLoad.policy).toEqual(DEFAULT_TLS_TRUST_POLICY)
    expect(failedLoad.errors.length).toBeGreaterThan(0)

    expect(() => inspectCustomCaFile('relative/path.pem')).toThrow(PluginError)
    expect(() => inspectCustomCaFile(path.join(dir, 'missing.pem'))).toThrow(PluginError)
    mkdirSync(path.join(dir, 'subdir'))
    expect(() => inspectCustomCaFile(path.join(dir, 'subdir'))).toThrow(PluginError)

    // Pinned fingerprints must match all loaded certificates; empty or mismatched pins fail closed.
    const unpinnedLoad = loadTlsTrustPolicyFromFiles({
      enabled: true,
      certPaths: [combinedPath],
      pinnedFingerprints: []
    })
    expect(unpinnedLoad.policy).toEqual(DEFAULT_TLS_TRUST_POLICY)
    expect(unpinnedLoad.errors[0]).toMatch(/confirmation/i)

    const partialPinLoad = loadTlsTrustPolicyFromFiles({
      enabled: true,
      certPaths: [combinedPath],
      pinnedFingerprints: [inspected.certificates[0].fingerprint256]
    })
    expect(partialPinLoad.policy).toEqual(DEFAULT_TLS_TRUST_POLICY)
    expect(partialPinLoad.errors[0]).toMatch(/unconfirmed/i)

    const fullPinLoad = loadTlsTrustPolicyFromFiles({
      enabled: true,
      certPaths: [combinedPath],
      pinnedFingerprints: inspected.certificates.map((c) => c.fingerprint256)
    })
    expect(fullPinLoad.policy.mode).toBe('append-custom-ca')

    // Exceeding MAX_CUSTOM_CA_FILES (16) fails closed rather than silently truncating.
    const tooManyPaths: string[] = []
    for (let i = 0; i <= MAX_CUSTOM_CA_FILES; i++) {
      const p = path.join(dir, `extra-${i}.pem`)
      writeFileSync(p, ca1.caPem, 'utf8')
      tooManyPaths.push(p)
    }
    const overLimitLoad = loadTlsTrustPolicyFromFiles({
      enabled: true,
      certPaths: tooManyPaths
    })
    expect(overLimitLoad.policy).toEqual(DEFAULT_TLS_TRUST_POLICY)
    expect(overLimitLoad.errors[0]).toMatch(/too many/i)
  })

  it('hot-reloads TLS trust policy in PluginHostService from PreferenceService changes without restart', async () => {
    const dir = makeTempDir()
    const storageDir = path.join(dir, 'storage')
    const creds = generateSelfSignedCert(dir, { prefix: 'live' })
    const inspected = inspectCustomCaFile(creds.caPath)
    const caFingerprint = inspected.certificates[0].fingerprint256

    const server = https.createServer({ key: creds.key, cert: creds.cert }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('tls-hot-reload-ok')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    cleanups.push(async () => {
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
    })
    const port = (server.address() as AddressInfo).port
    const origin = `https://127.0.0.1:${port}`

    let caEnabled = false
    let caPaths: string[] = []
    let pinnedFingerprints: string[] = []
    const subscribers = new Set<() => void>()

    const container = application.getContainer()
    vi.spyOn(application, 'get').mockImplementation((name: string) => {
      if (name === 'PreferenceService') {
        return {
          get: (key: string) => {
            if (key === 'feature.plugins.custom_ca.enabled') return caEnabled
            if (key === 'feature.plugins.custom_ca.cert_paths') return caPaths
            if (key === 'feature.plugins.custom_ca.pinned_fingerprints') return pinnedFingerprints
            return undefined
          },
          subscribeMultipleChanges: (_keys: readonly string[], listener: () => void) => {
            subscribers.add(listener)
            return () => subscribers.delete(listener)
          }
        } as any
      }
      return container.get(name)
    })

    const host = new PluginHostService({
      storageDir,
      proxyService: {
        appliedProxyKey: 'direct||',
        createScopedDispatcher: (opts) =>
          createScopedProxyDispatcher({ endpoint: null, bypassRules: [], options: opts }),
        resolveActiveUpstreamProxyUrl: async () => undefined
      }
    })
    await (host as unknown as { onInit(): Promise<void> }).onInit()
    cleanups.push(() => (host as unknown as { onStop(): Promise<void> }).onStop())

    host.setPluginPolicy('plugin.ca', {
      capabilityGrants: ['cap.network.fetch'],
      networkGrants: [{ kind: 'connection-origin', origin }]
    })

    // Initially default disabled -> rejects custom CA cert.
    await expect(host.networkBroker.fetch({ pluginId: 'plugin.ca', url: `${origin}/ok` })).rejects.toThrow()

    // Enabled without matching pinned fingerprint -> stays fail-closed.
    caEnabled = true
    caPaths = [creds.caPath]
    for (const notify of subscribers) notify()
    await expect(host.networkBroker.fetch({ pluginId: 'plugin.ca', url: `${origin}/ok` })).rejects.toThrow()

    // Pin the inspected fingerprint and notify -> hot-reloads without restarting service.
    pinnedFingerprints = [caFingerprint]
    for (const notify of subscribers) notify()

    const res = await host.networkBroker.fetch({ pluginId: 'plugin.ca', url: `${origin}/ok` })
    expect(res.status).toBe(200)
    expect(Buffer.from(res.body).toString('utf8')).toBe('tls-hot-reload-ok')

    // Disable custom CA -> reverts cleanly back to DEFAULT_TLS_TRUST_POLICY.
    caEnabled = false
    for (const notify of subscribers) notify()
    await expect(host.networkBroker.fetch({ pluginId: 'plugin.ca', url: `${origin}/ok` })).rejects.toThrow()
  })

  it('collects live ApiGateway, conditional MainNetworkDevtools, TraceBridge, OAuth callback, and IoC loopback ports', async () => {
    const dir = makeTempDir()
    const { EventEmitter } = await import('node:events')
    const oauthServer = new CallBackServer({ port: 0, path: '/oauth/callback', events: new EventEmitter() })
    const rawOAuthServer = await oauthServer.getServer
    const oauthPort = (rawOAuthServer.address() as AddressInfo).port
    cleanups.push(() => oauthServer.close())

    const container = application.getContainer()
    vi.spyOn(application, 'getOptional').mockImplementation((name: string) => {
      if (name === 'MainNetworkDevtoolsService') {
        return { getListeningPort: () => 38997 } as any
      }
      return undefined
    })
    vi.spyOn(application, 'get').mockImplementation((name: string) => {
      if (name === 'ApiGatewayService') {
        return { getListeningPorts: () => [23333, 48888] } as any
      }
      if (name === 'ClaudeCodeTraceBridgeService') {
        return { getListeningPort: () => 43188 } as any
      }
      if (name === 'PreferenceService') {
        return {
          get: () => undefined,
          subscribeMultipleChanges: () => () => undefined
        } as any
      }
      return container.get(name)
    })

    const collected = collectHostInternalLoopbackPorts([() => [51234]])
    expect(collected.has(23333)).toBe(true)
    expect(collected.has(48888)).toBe(true)
    expect(collected.has(38997)).toBe(true)
    expect(collected.has(43188)).toBe(true)
    expect(collected.has(oauthPort)).toBe(true)
    expect(collected.has(51234)).toBe(true)

    // When conditional MainNetworkDevtoolsService is absent (production build), getOptional returns undefined safely.
    vi.mocked(application.getOptional).mockReturnValueOnce(undefined)
    const collectedWithoutDevtools = collectHostInternalLoopbackPorts()
    expect(collectedWithoutDevtools.has(23333)).toBe(true)
    expect(collectedWithoutDevtools.has(38997)).toBe(false)

    // Verify with a REAL ServiceContainer holding a @Conditional MainNetworkDevtoolsService:
    // container.get() rejects conditional services even when active, while getOptional() succeeds.
    vi.restoreAllMocks()
    ServiceContainer.reset()
    try {
      @Injectable('MainNetworkDevtoolsService')
      @ServicePhase(Phase.Background)
      @Conditional(when(() => true, 'active devtools test condition'))
      class FakeConditionalDevtoolsService extends BaseService {
        getListeningPort(): number | null {
          return 41997
        }
      }

      const realContainer = ServiceContainer.getInstance()
      realContainer.register(FakeConditionalDevtoolsService)
      vi.spyOn(application, 'getOptional').mockImplementation((name: string) => realContainer.getOptional(name))
      expect(() => realContainer.get('MainNetworkDevtoolsService')).toThrow(/is conditional/i)
      expect(realContainer.getOptional('MainNetworkDevtoolsService')).toBeInstanceOf(FakeConditionalDevtoolsService)
      expect(collectHostInternalLoopbackPorts().has(41997)).toBe(true)
    } finally {
      ServiceContainer.reset()
    }

    const host = new PluginHostService({
      storageDir: path.join(dir, 'storage'),
      proxyService: {
        appliedProxyKey: 'direct||',
        createScopedDispatcher: (opts) =>
          createScopedProxyDispatcher({ endpoint: null, bypassRules: [], options: opts }),
        resolveActiveUpstreamProxyUrl: async () => undefined
      }
    })
    await (host as unknown as { onInit(): Promise<void> }).onInit()
    cleanups.push(() => (host as unknown as { onStop(): Promise<void> }).onStop())

    const disposeExtraPort = host.registerInternalLoopbackPortsProvider(() => [49999])
    host.setPluginPolicy('plugin.ssrf', {
      capabilityGrants: ['cap.network.fetch'],
      networkGrants: [
        { kind: 'connection-origin', origin: 'http://127.0.0.1:48888' },
        { kind: 'connection-origin', origin: 'http://127.0.0.1:49999' }
      ]
    })

    await expect(
      host.networkBroker.fetch({ pluginId: 'plugin.ssrf', url: 'http://127.0.0.1:48888/internal' })
    ).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED })

    await expect(
      host.networkBroker.fetch({ pluginId: 'plugin.ssrf', url: 'http://127.0.0.1:49999/internal' })
    ).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED })

    disposeExtraPort.dispose()
  })

  describe('PluginHostService connection resolver & secretHeaders backed by pluginStorageService', () => {
    setupTestDatabase()

    it('injects secrets from pluginStorageService at dispatch time and fails closed when secret is absent', async () => {
      const dir = makeTempDir()
      let observedAuth: string | undefined
      const http = await import('node:http')
      const srv = http.createServer((req, res) => {
        observedAuth = req.headers.authorization
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('conn-ok')
      })
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
      cleanups.push(async () => {
        srv.closeAllConnections()
        await new Promise<void>((r) => srv.close(() => r()))
      })
      const port = (srv.address() as AddressInfo).port
      const origin = `http://127.0.0.1:${port}`

      const host = new PluginHostService({
        storageDir: path.join(dir, 'storage'),
        proxyService: {
          appliedProxyKey: 'direct||',
          createScopedDispatcher: (opts) =>
            createScopedProxyDispatcher({ endpoint: null, bypassRules: [], options: opts }),
          resolveActiveUpstreamProxyUrl: async () => undefined
        },
        getInternalLoopbackPorts: () => new Set()
      })
      await (host as unknown as { onInit(): Promise<void> }).onInit()
      cleanups.push(() => (host as unknown as { onStop(): Promise<void> }).onStop())

      host.setPluginPolicy('plugin.conn', {
        capabilityGrants: ['cap.network.fetch'],
        networkGrants: [{ kind: 'connection-origin', origin, connectionId: 'api-conn' }]
      })

      const disposeConn = host.registerPluginConnection('plugin.conn', 'api-conn', {
        baseUrl: origin,
        secretHeaders: { Authorization: { secretKey: 'api_token', prefix: 'Bearer ' } }
      })

      // Missing secret -> fails closed rather than sending an empty Authorization header.
      await expect(
        host.networkBroker.fetch({ pluginId: 'plugin.conn', url: `${origin}/v1`, connectionId: 'api-conn' })
      ).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED })
      expect(observedAuth).toBeUndefined()

      pluginStorageService.setSecret('plugin.conn', 'api_token', 'sk-host-only-secret')
      const res = await host.networkBroker.fetch({
        pluginId: 'plugin.conn',
        url: `${origin}/v1`,
        connectionId: 'api-conn'
      })
      expect(res.status).toBe(200)
      expect(observedAuth).toBe('Bearer sk-host-only-secret')

      disposeConn.dispose()
      await expect(
        host.networkBroker.fetch({ pluginId: 'plugin.conn', url: `${origin}/v1`, connectionId: 'api-conn' })
      ).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED })
    })
  })
})
