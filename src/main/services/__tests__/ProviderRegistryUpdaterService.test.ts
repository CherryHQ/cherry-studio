import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as Lifecycle from '@main/core/lifecycle'

const {
  netFetchMock,
  getCatalogVersionMock,
  getRegistryFallbacksMock,
  notifyDataChangeMock,
  probeOverrideSnapshotMock,
  readActiveManifestMock,
  writeSnapshotMock
} = vi.hoisted(() => ({
  netFetchMock: vi.fn(),
  getCatalogVersionMock: vi.fn(),
  getRegistryFallbacksMock: vi.fn(),
  notifyDataChangeMock: vi.fn(),
  probeOverrideSnapshotMock: vi.fn(),
  readActiveManifestMock: vi.fn(),
  writeSnapshotMock: vi.fn()
}))

vi.mock('@main/services/AppUpdaterService', () => ({ RELEASE_HISTORY_URL: 'https://updates.example' }))
vi.mock('@main/services/cherryCloud/CherryCloudService', () => ({
  resolveCherryCloudApiOrigin: () => 'https://cloud.example'
}))
vi.mock('@main/services/diagnostics', () => ({ DIAGNOSTIC_UPLOAD_URL: 'https://diagnostics.example' }))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
  }
}))

vi.mock('@main/core/lifecycle', async (importOriginal) => ({
  ...(await importOriginal<typeof Lifecycle>()),
  BaseService: class {},
  Injectable: () => (target: unknown) => target,
  ServicePhase: () => (target: unknown) => target,
  Phase: { WhenReady: 'whenReady' }
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) =>
    name === 'ProxyService' ? { appliedProxyKey: 'direct||' } : originalGet(name)
  )
  return result
})
vi.mock('@main/utils/systemInfo', () => ({ generateUserAgent: () => 'test-ua' }))
vi.mock('@main/data/services/ProviderRegistryService', () => ({
  providerRegistryService: {
    getCatalogVersion: getCatalogVersionMock,
    getRegistryFallbacks: getRegistryFallbacksMock
  }
}))
vi.mock('@main/data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataChangeMock }))
vi.mock('@main/data/services/utils/registryDataPaths', () => ({
  probeOverrideSnapshot: probeOverrideSnapshotMock,
  readActiveOverrideManifest: readActiveManifestMock
}))
vi.mock('@main/services/providerRegistrySnapshot', () => ({
  writeProviderRegistrySnapshot: writeSnapshotMock
}))
// Keep the real manifest contract / remote file list / schema version;
// stub only the heavy data-list schemas so catalog bodies validate trivially
// (`.version` read straight off the parsed object).
vi.mock('@cherrystudio/provider-registry/node', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@cherrystudio/provider-registry/node')
  const passthrough = { parse: (data: unknown) => data }
  return {
    ...actual,
    ModelListSchema: passthrough,
    ProviderListSchema: passthrough,
    ProviderModelListSchema: passthrough
  }
})
vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '1.0.0' },
  net: { fetch: netFetchMock }
}))

import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'

import { REGISTRY_SCHEMA_VERSION } from '@cherrystudio/provider-registry/node'
import type { providerRegistryService as RealProviderRegistryService } from '@main/data/services/ProviderRegistryService'

import { builtinEndpoints } from '../network/endpoints'
import {
  ProviderRegistryUpdaterService,
  REGISTRY_URL_GITCODE,
  REGISTRY_URL_GITHUB,
  resolveRegistryBaseUrl
} from '../ProviderRegistryUpdaterService'
import { regionService } from '../RegionService'

const response = (body: string, ok = true) => ({ ok, status: ok ? 200 : 404, text: async () => body })

/** Route manifest.json vs data files. `manifest: null` → 404; `dataOk: false` → data 404s. */
function mockRemote(
  opts: {
    minAppVersion?: string
    sourceAppVersion?: string
    revision?: number
    manifest?: string | null
    dataVersion?: string
    runtimes?: unknown
    local?: unknown
    dataOk?: boolean
    country?: string | null
  } = {}
) {
  const {
    minAppVersion = '1.0.0',
    sourceAppVersion = '2.0.0',
    revision = 2,
    manifest,
    dataVersion = 'v2',
    dataOk = true,
    country = 'US'
  } = opts
  const files = {
    ...(opts.runtimes !== undefined && { 'local-runtimes.json': 'rt1' }),
    ...(opts.local !== undefined && { 'local-models.json': 'local-v1' }),
    'models.json': dataVersion,
    'providers.json': dataVersion,
    'provider-models.json': dataVersion
  }
  const manifestBody =
    manifest === undefined
      ? JSON.stringify({ minAppVersion, sourceAppVersion, revision, schemaVersion: REGISTRY_SCHEMA_VERSION, files })
      : manifest
  const fetchRemote = async (url: string) => {
    if (url.startsWith('https://api.ipinfo.io/')) {
      if (country === null) throw new Error('Region lookup unavailable')
      return { ok: true, json: async () => ({ country_code: country }) }
    }
    if (url.endsWith('/local-runtimes.json')) return response(JSON.stringify(opts.runtimes))
    if (url.endsWith('/local-models.json')) return response(JSON.stringify(opts.local))
    if (url.endsWith('/manifest.json')) {
      return manifestBody === null ? response('', false) : response(manifestBody)
    }
    return response(JSON.stringify({ version: dataVersion }), dataOk)
  }
  netFetchMock.mockImplementation(fetchRemote)
  return fetchRemote
}

describe('ProviderRegistryUpdaterService.check', () => {
  let service: ProviderRegistryUpdaterService

  beforeEach(() => {
    netFetchMock.mockReset()
    getCatalogVersionMock.mockReset()
    getRegistryFallbacksMock.mockReset().mockReturnValue([])
    MockMainCacheServiceUtils.resetMocks()
    notifyDataChangeMock.mockReset()
    probeOverrideSnapshotMock.mockReset().mockReturnValue(null)
    readActiveManifestMock.mockReset()
    writeSnapshotMock.mockReset()
    getCatalogVersionMock.mockReturnValue('v1') // current on-disk catalog is at v1
    readActiveManifestMock.mockReturnValue(null)
    service = new ProviderRegistryUpdaterService()
  })

  it('activates releases only with the matching validated registry snapshot', async () => {
    const local = { version: 'local-v1', models: [], officialProfiles: [] }
    mockRemote({ local: { ...local, models: [{ id: 'invalid' }] } })
    await service.check()
    mockRemote({ local: { ...local, version: 'local-v2' } })
    await service.check()
    expect(writeSnapshotMock).not.toHaveBeenCalled()
    mockRemote({ local, runtimes: { version: 'wrong' } })
    await service.check()
    expect(writeSnapshotMock).not.toHaveBeenCalled()
    const runtimes = { version: 'rt1', engineRuntimes: [] }
    mockRemote({ local, runtimes })
    await service.check()
    expect(writeSnapshotMock.mock.calls[0][0]['local-runtimes.json']).toBe(JSON.stringify(runtimes))
    expect(writeSnapshotMock.mock.calls[0][0]['local-models.json']).toBe(JSON.stringify(local))
  })
  it('applies only remote-safe model metadata and notifies mounted DataApi projections', async () => {
    mockRemote({ dataVersion: 'v2' })

    await service.check()

    expect(writeSnapshotMock).toHaveBeenCalledTimes(1)
    const [appliedFiles, manifestBody] = writeSnapshotMock.mock.calls[0]
    expect(Object.keys(appliedFiles).sort()).toEqual(['models.json', 'provider-models.json'])
    const manifest = JSON.parse(manifestBody)
    expect(manifest.minAppVersion).toBe('1.0.0')
    expect(manifest.sourceAppVersion).toBe('2.0.0')
    expect(manifest.revision).toBe(2)
    expect(manifest.files['models.json']).toBe('v2')
    expect(netFetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/providers.json'), expect.anything())
    expect(notifyDataChangeMock).toHaveBeenCalledWith(
      expect.arrayContaining([
        { endpoint: '/models', kind: 'projection' },
        { endpoint: '/models/:uniqueModelId*' },
        { endpoint: '/providers/:providerId/models:resolve', kind: 'membership' },
        { endpoint: '/providers/:providerId/models/:modelId*/image-generation-support' }
      ])
    )
  })

  it('is a no-op when the remote version matches the current one', async () => {
    mockRemote({ dataVersion: 'v1' })

    await service.check()

    expect(writeSnapshotMock).not.toHaveBeenCalled()
  })

  it('commits a newer manifest revision even when model content is unchanged', async () => {
    getCatalogVersionMock.mockReturnValue('v2')
    readActiveManifestMock.mockReturnValue({ revision: 1 })
    mockRemote({ revision: 2, dataVersion: 'v2' })

    await service.check()

    expect(writeSnapshotMock).toHaveBeenCalledOnce()
  })

  it.each(['manifest.json', 'provider-models.json'])(
    'restarts the complete catalog at the origin if the mirror cannot serve %s',
    async (file) => {
      const local = { version: 'local-v1', models: [], officialProfiles: [] }
      const runtimes = { version: 'rt1', engineRuntimes: [] }
      const origin = mockRemote({ revision: 3, dataVersion: 'v3', local, runtimes })
      const mirror = mockRemote({ country: 'CN' })
      netFetchMock.mockImplementation(async (url: string) => {
        if (url.startsWith(REGISTRY_URL_GITHUB)) return origin(url)
        if (url === REGISTRY_URL_GITCODE + '/' + file) return { ok: false, status: 403 }
        return mirror(url)
      })

      await service.check()

      expect(writeSnapshotMock).toHaveBeenCalledTimes(1)
      const [applied, manifest] = writeSnapshotMock.mock.calls[0]
      expect(JSON.parse(manifest).revision).toBe(3)
      expect(applied).toEqual({
        'models.json': '{"version":"v3"}',
        'provider-models.json': '{"version":"v3"}',
        'local-models.json': JSON.stringify(local),
        'local-runtimes.json': JSON.stringify(runtimes)
      })
      expect(notifyDataChangeMock).toHaveBeenCalledTimes(1)
    }
  )

  it('keeps the active catalog if both downloads fail or the mirror returns invalid data', async () => {
    mockRemote({ country: 'CN', dataOk: false })
    await service.check()
    expect(netFetchMock).toHaveBeenCalledWith(REGISTRY_URL_GITHUB + '/manifest.json', expect.anything())
    netFetchMock.mockClear()
    mockRemote({ country: 'CN', manifest: 'invalid' })
    await service.check()
    expect(netFetchMock).not.toHaveBeenCalledWith(expect.stringContaining(REGISTRY_URL_GITHUB), expect.anything())
    expect(writeSnapshotMock).not.toHaveBeenCalled()
    expect(notifyDataChangeMock).not.toHaveBeenCalled()
  })

  it('does not apply when a download fails (non-ok data response)', async () => {
    mockRemote({ dataOk: false })

    await service.check()

    expect(writeSnapshotMock).not.toHaveBeenCalled()
  })

  it('does not apply when a payload is invalid (keeps current data)', async () => {
    const files = { 'models.json': 'v2', 'providers.json': 'v2', 'provider-models.json': 'v2' }
    netFetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/manifest.json')
        ? response(
            JSON.stringify({
              minAppVersion: '1.0.0',
              sourceAppVersion: '2.0.0',
              revision: 2,
              schemaVersion: REGISTRY_SCHEMA_VERSION,
              files
            })
          )
        : response('<<not json>>')
    )

    await service.check()

    expect(writeSnapshotMock).not.toHaveBeenCalled()
  })

  it('rejects a cross-commit mixture (a file version does not match the manifest digest)', async () => {
    const files = { 'models.json': 'v2', 'providers.json': 'v2', 'provider-models.json': 'v2' }
    netFetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/manifest.json'))
        return response(
          JSON.stringify({
            minAppVersion: '1.0.0',
            sourceAppVersion: '2.0.0',
            revision: 2,
            schemaVersion: REGISTRY_SCHEMA_VERSION,
            files
          })
        )
      // Branch advanced mid-fetch: models.json now belongs to a newer commit.
      if (url.endsWith('/models.json')) return response(JSON.stringify({ version: 'v3' }))
      return response(JSON.stringify({ version: 'v2' }))
    })

    await service.check()

    expect(writeSnapshotMock).not.toHaveBeenCalled()
  })

  it('rejects a snapshot older than the application bundle', async () => {
    mockRemote({ sourceAppVersion: '0.9.0', dataVersion: 'v2' })

    await service.check()

    expect(writeSnapshotMock).not.toHaveBeenCalled()
    expect(netFetchMock).toHaveBeenCalledWith(expect.stringContaining('/manifest.json'), expect.anything())
    expect(netFetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/models.json'), expect.anything())
  })

  it('rejects data that requires a newer application', async () => {
    mockRemote({ minAppVersion: '1.1.0', dataVersion: 'v2' })

    await service.check()

    expect(writeSnapshotMock).not.toHaveBeenCalled()
    expect(netFetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/models.json'), expect.anything())
  })

  it('rejects a manifest with no valid compatibility range', async () => {
    const files = { 'models.json': 'v2', 'providers.json': 'v2', 'provider-models.json': 'v2' }
    mockRemote({
      manifest: JSON.stringify({
        minAppVersion: 'not-a-version',
        sourceAppVersion: '2.0.0',
        revision: 2,
        schemaVersion: REGISTRY_SCHEMA_VERSION,
        files
      }),
      dataVersion: 'v2'
    })

    await service.check()

    expect(writeSnapshotMock).not.toHaveBeenCalled()
  })

  it('rejects a manifest for a different registry schema version', async () => {
    const files = { 'models.json': 'v2', 'providers.json': 'v2', 'provider-models.json': 'v2' }
    mockRemote({
      manifest: JSON.stringify({
        minAppVersion: '1.0.0',
        sourceAppVersion: '2.0.0',
        revision: 2,
        schemaVersion: REGISTRY_SCHEMA_VERSION + 1,
        files
      }),
      dataVersion: 'v2'
    })

    await service.check()

    expect(writeSnapshotMock).not.toHaveBeenCalled()
    expect(netFetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/models.json'), expect.anything())
  })

  it.each([3, 4])('rejects revision 3 when the healthy override is at revision %i', async (revision) => {
    readActiveManifestMock.mockReturnValue({ revision })
    mockRemote({ revision: 3, dataVersion: 'v2' })

    await service.check()

    expect(writeSnapshotMock).not.toHaveBeenCalled()
    expect(netFetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/models.json'), expect.anything())
  })

  it('re-downloads the current revision when the service has fallen back from an unreadable override', async () => {
    readActiveManifestMock.mockReturnValue({ revision: 3 })
    getCatalogVersionMock.mockReturnValue('v2')
    getRegistryFallbacksMock.mockReturnValue([{ namespace: 'override' }])
    mockRemote({ revision: 3, dataVersion: 'v2' })

    await service.check()

    expect(writeSnapshotMock).toHaveBeenCalledWith(
      { 'models.json': '{"version":"v2"}', 'provider-models.json': '{"version":"v2"}' },
      expect.any(String)
    )
  })

  it.each(['US', 'CN', null])('diagnoses the updater mirror with a cold country cache (%s)', async (country) => {
    mockRemote({ country })
    const endpoints = await builtinEndpoints()
    const url = endpoints.find((endpoint) => endpoint.id === 'registry')!.url
    await service.check()
    expect(netFetchMock).toHaveBeenCalledWith(url, expect.anything())
    expect(url).toContain(country === 'US' ? 'raw.githubusercontent.com' : 'raw.gitcode.com')
  })

  it('uses the GitCode fallback when country detection fails without caching a guessed country', async () => {
    mockRemote({ country: null })

    await service.check()

    expect(netFetchMock).toHaveBeenCalledWith(expect.stringContaining('raw.gitcode.com'), expect.anything())
    expect(regionService.getCachedCountry()).toBeNull()
    await expect(resolveRegistryBaseUrl()).resolves.toBe(REGISTRY_URL_GITCODE)
    expect(writeSnapshotMock).toHaveBeenCalledTimes(1)
  })

  it('fetches from the schema-version dir so old apps only receive compatible data', async () => {
    mockRemote({ dataVersion: 'v2' })

    await service.check()

    expect(netFetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`/v${REGISTRY_SCHEMA_VERSION}/models.json`),
      expect.anything()
    )
  })
})

describe('ProviderRegistryUpdaterService.check (real filesystem)', () => {
  let fixtureRoot: string
  let bundledRoot: string
  let overrideRoot: string
  let realRegistryService: typeof RealProviderRegistryService

  afterEach(async () => {
    realRegistryService?.clearCache()
    vi.restoreAllMocks()
    if (fixtureRoot) {
      const { rmSync } = await import('node:fs')
      rmSync(fixtureRoot, { recursive: true, force: true })
    }
  })

  it.each(['missing', 'corrupt'] as const)(
    'repairs a rejected override snapshot (%s) even with bundled fallbacks and matching catalog versions, then becomes a no-op',
    async (mode) => {
      const { mkdirSync, mkdtempSync, statSync, utimesSync, writeFileSync } = await import('node:fs')
      const os = await import('node:os')
      const path = await import('node:path')

      vi.resetModules()
      vi.doUnmock('@main/data/services/ProviderRegistryService')
      vi.doUnmock('@main/data/services/utils/registryDataPaths')
      vi.doUnmock('@main/services/providerRegistrySnapshot')
      vi.doUnmock('@cherrystudio/provider-registry/node')

      const { application: realApp } = await import('@application')
      const { bundledCatalog } = await import('@cherrystudio/provider-registry/data')
      const {
        readModelRegistry,
        readProviderModelRegistry,
        REGISTRY_SCHEMA_VERSION: schemaVersion
      } = await import('@cherrystudio/provider-registry/node')
      const { providerRegistryService } = await import('@main/data/services/ProviderRegistryService')
      const { probeOverrideSnapshot, readActiveOverrideManifest } =
        await import('@main/data/services/utils/registryDataPaths')
      const { ProviderRegistryUpdaterService: RealUpdaterService } = await import('../ProviderRegistryUpdaterService')
      realRegistryService = providerRegistryService

      fixtureRoot = mkdtempSync(path.join(os.tmpdir(), 'updater-real-fs-'))
      bundledRoot = path.join(fixtureRoot, 'bundled')
      overrideRoot = path.join(fixtureRoot, 'override')
      mkdirSync(bundledRoot, { recursive: true })
      mkdirSync(overrideRoot, { recursive: true })

      vi.spyOn(realApp, 'getPath').mockImplementation((key: string, filename = '') =>
        path.join(key === 'feature.provider_registry.override' ? overrideRoot : bundledRoot, filename)
      )

      const versions = {
        'models.json': bundledCatalog.models.version,
        'provider-models.json': bundledCatalog.providerModels.version
      }
      const manifestPayload = {
        minAppVersion: '1.0.0',
        sourceAppVersion: '2.0.0',
        revision: 2,
        schemaVersion,
        files: versions
      }

      // Seed an on-disk override that has a complete manifest + models.json but
      // missing or corrupt provider-models.json while bundled files are unreadable.
      writeFileSync(path.join(overrideRoot, 'manifest.json'), JSON.stringify(manifestPayload))
      writeFileSync(
        path.join(overrideRoot, 'models.json'),
        JSON.stringify({ version: versions['models.json'], models: [] })
      )
      if (mode === 'corrupt') {
        writeFileSync(path.join(overrideRoot, 'provider-models.json'), '{')
      }

      expect(realRegistryService.getCatalogVersion('models.json')).toBe(versions['models.json'])
      expect(realRegistryService.getCatalogVersion('provider-models.json')).toBe(versions['provider-models.json'])
      const initialFallbacks = realRegistryService.getRegistryFallbacks()
      expect(initialFallbacks.length).toBeGreaterThan(0)
      expect(initialFallbacks.every(({ namespace }) => namespace === 'bundled')).toBe(true)
      expect(readActiveOverrideManifest()).toBeNull()

      netFetchMock.mockImplementation(async (url: string) => {
        if (url.startsWith('https://api.ipinfo.io/')) {
          return { ok: true, json: async () => ({ country_code: 'US' }) }
        }
        if (url.endsWith('/manifest.json')) {
          return response(
            JSON.stringify({
              ...manifestPayload,
              files: { ...versions, 'providers.json': bundledCatalog.providers.version }
            })
          )
        }
        if (url.endsWith('/models.json')) {
          return response(JSON.stringify({ version: versions['models.json'], models: [] }))
        }
        if (url.endsWith('/provider-models.json')) {
          return response(JSON.stringify({ version: versions['provider-models.json'], overrides: [] }))
        }
        return response('', false)
      })

      const updater = new RealUpdaterService()
      await updater.check()

      expect(probeOverrideSnapshot()).toBeNull()
      expect(readActiveOverrideManifest()?.revision).toBe(2)
      expect(readModelRegistry(path.join(overrideRoot, 'models.json')).version).toBe(versions['models.json'])
      expect(readProviderModelRegistry(path.join(overrideRoot, 'provider-models.json')).version).toBe(
        versions['provider-models.json']
      )
      expect(realRegistryService.getCatalogVersion('models.json')).toBe(versions['models.json'])
      expect(realRegistryService.getCatalogVersion('provider-models.json')).toBe(versions['provider-models.json'])
      expect(realRegistryService.getRegistryFallbacks()).toEqual([])

      // Pin mtimes in the past and record inodes so a second check proves no disk rewrite happens.
      const sentinelTime = new Date(1_700_000_000_000)
      const snapshotFiles = ['manifest.json', 'models.json', 'provider-models.json'].map((name) =>
        path.join(overrideRoot, name)
      )
      const initialInodes = snapshotFiles.map((filePath) => {
        utimesSync(filePath, sentinelTime, sentinelTime)
        return statSync(filePath).ino
      })

      await updater.check()

      snapshotFiles.forEach((filePath, index) => {
        const stats = statSync(filePath)
        expect(stats.mtimeMs).toBe(sentinelTime.getTime())
        expect(stats.ino).toBe(initialInodes[index])
      })
    }
  )
})
