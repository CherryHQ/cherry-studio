import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { SandboxManager } from '@cherrystudio/sandbox'
import type { HostRpcBinding, JsonValue, RpcPeer, SandboxSpec } from '@cherrystudio/sandbox/types'
import { BaseService, type ServiceConstructor } from '@main/core/lifecycle'
import { getDependencies } from '@main/core/lifecycle/decorators'
import { createScopedProxyDispatcher } from '@main/services/proxy/NodeProxyBackend'
import { ProxyService } from '@main/services/proxy/ProxyService'
import { SandboxService } from '@main/services/SandboxService'

import { PluginRegistryService } from '../../PluginRegistryService'
import { STDIO_RPC_METHODS } from '../../sandboxEntries/protocol'
import { PluginHostService } from '../PluginHostService'
import type { TlsTrustPolicy } from '../pure/certValidation'

const hostSupport = new SandboxManager().getHostSupport()
const bundleDir = path.resolve('out/sandbox-plugin')
const hasBuiltBundle = existsSync(path.join(bundleDir, 'extHostSupervisor.mjs'))

function createFakePeer() {
  const requestHandlers = new Map<string, (params: any, signal: AbortSignal) => Promise<any>>()
  const streamHandlers = new Map<string, (params: any, sink: any, signal: AbortSignal) => Promise<any>>()
  const listeners = new Map<string, Set<(params: any) => void>>()
  let resolveClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })

  const peer: RpcPeer & { closed: Promise<void>; close(): void; invokeLocalRequest: any } = {
    closed,
    close: () => resolveClosed(),
    handle(method, handler) {
      requestHandlers.set(method, handler)
      return { dispose: () => void requestHandlers.delete(method) }
    },
    handleStream(method, handler) {
      streamHandlers.set(method, handler)
      return { dispose: () => void streamHandlers.delete(method) }
    },
    on(method, listener) {
      const set = listeners.get(method) ?? new Set()
      set.add(listener)
      listeners.set(method, set)
      return { dispose: () => void set.delete(listener) }
    },
    request: vi.fn(async (method: string): Promise<JsonValue> => {
      if (method === STDIO_RPC_METHODS.PLUGIN_ACTIVATE) return { hookTokenIds: [] }
      if (method === STDIO_RPC_METHODS.PLUGIN_DEACTIVATE) return { ok: true }
      return null
    }),
    notify: vi.fn(async () => undefined),
    requestStream: vi.fn() as any,
    invokeLocalRequest: (method: string, params: any) => {
      const h = requestHandlers.get(method)
      if (!h) throw new Error(`No handler for ${method}`)
      return h(params, new AbortController().signal)
    }
  }
  return peer
}

describe('PluginHostService', () => {
  setupTestDatabase()

  const tempDirs: string[] = []

  afterEach(() => {
    BaseService.resetInstances()
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  function makeTempDir(prefix: string): string {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))
    tempDirs.push(dir)
    return dir
  }

  it('maintains acyclic Layer 1A/1B dependencies with zero WindowManager coupling', () => {
    expect(getDependencies(PluginHostService as unknown as ServiceConstructor)).toEqual([
      'SandboxService',
      'ProxyService'
    ])
    expect(getDependencies(PluginRegistryService as unknown as ServiceConstructor)).toEqual(['PluginHostService'])
  })

  it('AC2: lazy-starts Bucket 1 without --max-old-space-size, validates HostRpcBinding callers, reclaims to 0 processes, and drains onStop()', async () => {
    const pluginsRoot = makeTempDir('cherry-host-plugins-')
    const storageDir = makeTempDir('cherry-host-storage-')

    const stopMock = vi.fn(async () => ({
      reason: 'stopped' as const,
      target: { status: 'exited' as const, exitCode: 0 },
      tree: 'gone' as const,
      cleanup: 'complete' as const,
      issues: []
    }))
    let capturedSpec: SandboxSpec | undefined
    let capturedBinding: HostRpcBinding | undefined
    const fakePeer = createFakePeer()

    const createNodeSpecMock = vi.fn(async (opts: any) => ({
      ownerId: opts.ownerId,
      environmentId: 'native',
      runtimeProfileId: 'mxc-command-v1',
      command: { executable: process.execPath, args: [...opts.args], cwd: opts.cwd, env: { ...opts.env } },
      filesystem: { read: [...(opts.read ?? [])], write: [...(opts.write ?? [])], denyRead: [], denyWrite: [] },
      network: opts.network ?? { mode: 'deny' },
      channel: opts.channel,
      limits: {
        startupTimeoutMs: 15000,
        stopGraceMs: 2000,
        stopTimeoutMs: 5000,
        cleanupTimeoutMs: 5000,
        ioDrainTimeoutMs: 1000,
        ioBufferBytes: 65536,
        ...opts.limits
      }
    }))

    const startMock = vi.fn((spec: SandboxSpec, options?: { rpc?: HostRpcBinding }) => {
      capturedSpec = spec
      capturedBinding = options?.rpc
      options?.rpc?.configure(fakePeer)
      return {
        id: 'sbx-bucket1',
        ownerId: spec.ownerId,
        channel: 'stdio' as const,
        rpc: fakePeer,
        stdin: null,
        stdout: null,
        ready: Promise.resolve({
          backendId: 'mxc',
          effectivePolicy: {
            runtimeProfile: { id: 'mxc-command-v1', version: '1' },
            filesystem: spec.filesystem,
            mounts: [],
            network: spec.network,
            runtimeAccess: [],
            limits: spec.limits,
            channel: 'stdio' as const
          }
        }),
        completion: new Promise(() => {}),
        stderr: (async function* () {})(),
        snapshot: () => ({ state: 'running' as const }),
        stop: stopMock
      }
    })

    const host = new PluginHostService({
      sandboxService: {
        getHostSupport: () => ({ supported: true, platform: process.platform, osRelease: '15.0', limitations: [] }),
        createNodeSpec: createNodeSpecMock as any,
        start: startMock as any
      },
      proxyService: {
        appliedProxyKey: 'direct||',
        createScopedDispatcher: vi.fn() as any,
        resolveActiveUpstreamProxyUrl: vi.fn(async () => undefined)
      },
      pluginsRoot,
      sandboxPluginDir: bundleDir,
      storageDir,
      idleTimeoutMs: 50
    })
    await host._doInit()

    // 0 sandbox processes before first activation
    expect(host.getSandboxStatus()).toEqual({
      bucket1Running: false,
      bucket1WorkerCount: 0,
      dedicatedCount: 0
    })
    expect(startMock).not.toHaveBeenCalled()

    await host.activatePlugin(
      {
        mode: 'sandbox-bucket-1',
        pluginId: 'plugin.demo',
        version: '1.0.0',
        entryPath: 'index.mjs',
        policy: { capabilityGrants: ['cap.storage.kv.set', 'cap.storage.kv.get'], networkGrants: [] }
      },
      1
    )

    expect(startMock).toHaveBeenCalledTimes(1)
    expect(capturedSpec?.ownerId).toBe('plugin-host:bucket-1')
    expect(capturedSpec?.filesystem.write).toEqual([])
    expect(capturedSpec?.network).toEqual({ mode: 'deny' })
    expect(capturedSpec?.command.args.join(' ')).not.toContain('--max-old-space-size')
    expect(host.getSandboxStatus()).toMatchObject({ bucket1Running: true, bucket1WorkerCount: 1 })

    // HostRpcBinding.authorize allowlist checks
    expect(
      await capturedBinding!.authorize({
        instanceId: 'sbx-bucket1',
        ownerId: 'plugin-host:bucket-1',
        kind: 'request',
        method: STDIO_RPC_METHODS.CAP_STORAGE_KV_SET,
        params: {}
      })
    ).toBe(true)
    expect(
      await capturedBinding!.authorize({
        instanceId: 'sbx-bucket1',
        ownerId: 'plugin-host:bucket-1',
        kind: 'notification',
        method: STDIO_RPC_METHODS.PLUGIN_CRASHED,
        params: {}
      })
    ).toBe(true)
    expect(
      await capturedBinding!.authorize({
        instanceId: 'sbx-bucket1',
        ownerId: 'plugin-host:bucket-1',
        kind: 'request',
        method: 'host.exec',
        params: {}
      })
    ).toBe(false)

    // Forged caller identity is rejected via CapabilityResponseEnvelope in HostRpcBinding
    await expect(
      fakePeer.invokeLocalRequest(STDIO_RPC_METHODS.CAP_STORAGE_KV_SET, {
        __caller: { pluginId: 'plugin.other', generation: 1 },
        key: 'k',
        value: 'v'
      })
    ).resolves.toMatchObject({
      __capEnvelope: true,
      ok: false,
      error: { code: PluginErrorCode.PERMISSION_DENIED }
    })

    // Verified caller succeeds with CapabilityResponseEnvelope
    await expect(
      fakePeer.invokeLocalRequest(STDIO_RPC_METHODS.CAP_STORAGE_KV_SET, {
        __caller: { pluginId: 'plugin.demo', generation: 1 },
        key: 'k',
        value: 'v'
      })
    ).resolves.toEqual({
      __capEnvelope: true,
      ok: true,
      data: { revision: 1 }
    })

    // Deactivate worker -> wait past idleTimeoutMs -> reclaimIdleWorkers stops Bucket 1 to 0 processes
    await host.deactivatePlugin('plugin.demo', 1, { reason: 'disable', graceMs: 100 })
    expect(host.getSandboxStatus()).toMatchObject({ bucket1Running: true, bucket1WorkerCount: 0 })

    await host.reclaimIdleWorkers(Date.now() + 1000)
    expect(stopMock).toHaveBeenCalledTimes(1)
    expect(host.getSandboxStatus()).toMatchObject({ bucket1Running: false, bucket1WorkerCount: 0 })

    // Re-launch and verify onStop() drains cleanly
    await host.activatePlugin(
      {
        mode: 'sandbox-bucket-1',
        pluginId: 'plugin.demo',
        version: '1.0.0',
        entryPath: 'index.mjs'
      },
      2
    )
    expect(host.getSandboxStatus().bucket1Running).toBe(true)
    await host._doStop()
    expect(stopMock).toHaveBeenCalledTimes(2)
    expect(host.getSandboxStatus().bucket1Running).toBe(false)
  })

  it('AC2: fails closed when host OS does not support @cherrystudio/sandbox', async () => {
    const host = new PluginHostService({
      sandboxService: {
        getHostSupport: () => ({
          supported: false,
          platform: 'linux',
          osRelease: '5.15',
          code: 'UNSUPPORTED_OS_VERSION',
          reason: 'No user namespaces'
        }),
        createNodeSpec: vi.fn() as any,
        start: vi.fn() as any
      },
      proxyService: {
        appliedProxyKey: 'direct||',
        createScopedDispatcher: vi.fn() as any,
        resolveActiveUpstreamProxyUrl: vi.fn(async () => undefined)
      }
    })
    await host._doInit()

    await expect(
      host.activatePlugin(
        {
          mode: 'sandbox-bucket-1',
          pluginId: 'plugin.demo',
          version: '1.0.0',
          entryPath: 'index.mjs'
        },
        1
      )
    ).rejects.toMatchObject({
      code: PluginErrorCode.UNAVAILABLE,
      outcome: 'not-dispatched'
    })
  })

  it('AC8: wires upstreamProxyUrl, conditional custom CA bundle mount/env, effectivePolicy redaction, and Win/Linux POLICY_UNSUPPORTED', async () => {
    const pluginRoot = makeTempDir('cherry-dedicated-plugin-')
    const storageDir = makeTempDir('cherry-dedicated-storage-')
    const bundleFile = path.join(makeTempDir('cherry-ca-'), 'custom-ca.pem')

    let tlsPolicy: TlsTrustPolicy = { mode: 'default' }
    const capturedSpecs: SandboxSpec[] = []
    let simulateUnsupportedProxyPlatform = false

    const startMock = vi.fn((spec: SandboxSpec) => {
      if (simulateUnsupportedProxyPlatform && spec.network.mode === 'proxy') {
        throw Object.assign(
          new Error('MXC demo supports native commands, deny networking (or macOS proxy networking)'),
          { code: 'POLICY_UNSUPPORTED' }
        )
      }
      capturedSpecs.push(spec)
      const redactedNetwork =
        spec.network.mode === 'proxy' && spec.network.upstreamProxyUrl
          ? { ...spec.network, upstreamProxyUrl: spec.network.upstreamProxyUrl.replace(/:[^:@]+@/, ':***@') }
          : spec.network
      return {
        id: `ded-${capturedSpecs.length}`,
        ownerId: spec.ownerId,
        channel: 'none' as const,
        rpc: null,
        stdin: { write: vi.fn(), end: vi.fn() },
        stdout: (async function* () {})(),
        ready: Promise.resolve({
          backendId: 'mxc',
          effectivePolicy: {
            runtimeProfile: { id: 'mxc-command-v1', version: '1' },
            filesystem: spec.filesystem,
            mounts: [],
            network: redactedNetwork,
            runtimeAccess: [],
            limits: spec.limits,
            channel: 'none' as const
          }
        }),
        completion: new Promise(() => {}),
        stderr: (async function* () {})(),
        snapshot: () => ({ state: 'running' as const }),
        stop: vi.fn(async () => ({
          reason: 'stopped' as const,
          target: { status: 'exited' as const, exitCode: 0 },
          tree: 'gone' as const,
          cleanup: 'complete' as const,
          issues: []
        }))
      }
    })

    const host = new PluginHostService({
      sandboxService: {
        getHostSupport: () => ({ supported: true, platform: process.platform, osRelease: '15.0', limitations: [] }),
        createNodeSpec: vi.fn(async (opts: any) => ({
          ownerId: opts.ownerId,
          environmentId: 'native',
          runtimeProfileId: 'mxc-command-v1',
          command: { executable: process.execPath, args: [...opts.args], cwd: opts.cwd, env: { ...opts.env } },
          filesystem: { read: [...(opts.read ?? [])], write: [...(opts.write ?? [])], denyRead: [], denyWrite: [] },
          network: opts.network,
          channel: opts.channel,
          limits: {
            startupTimeoutMs: 15000,
            stopGraceMs: 2000,
            stopTimeoutMs: 5000,
            cleanupTimeoutMs: 5000,
            ioDrainTimeoutMs: 1000,
            ioBufferBytes: 65536
          }
        })) as any,
        start: startMock as any
      },
      proxyService: {
        appliedProxyKey: 'fixed_servers|http://user:secretpass@127.0.0.1:8888|',
        createScopedDispatcher: vi.fn() as any,
        ensureNodeRoutingReady: vi.fn(async () => ({
          version: 1,
          key: 'fixed_servers|http://user:secretpass@127.0.0.1:8888|',
          endpoint: null,
          bypassRules: [],
          upstreamProxyUrl: 'http://user:secretpass@127.0.0.1:8888'
        })),
        resolveActiveUpstreamProxyUrl: ProxyService.prototype.resolveActiveUpstreamProxyUrl
      },
      storageDir,
      sandboxPluginDir: bundleDir,
      getTlsPolicy: () => tlsPolicy
    })
    await host._doInit()

    // 1. Default TLS policy: NO CA bundle mounted or CA env vars injected; upstreamProxyUrl wired and redacted
    const defaultLaunch = await host.launchDedicatedPlugin(
      {
        mode: 'sandbox-dedicated',
        pluginId: 'plugin.native',
        version: '1.0.0',
        pluginRoot,
        entryPath: 'index.mjs',
        channel: 'none',
        network: { mode: 'proxy', targets: [{ host: 'api.example.com', port: 443 }] }
      },
      1
    )
    expect(capturedSpecs[0].network).toEqual({
      mode: 'proxy',
      targets: [{ host: 'api.example.com', port: 443 }],
      upstreamProxyUrl: 'http://user:secretpass@127.0.0.1:8888'
    })
    expect(capturedSpecs[0].filesystem.read).not.toContain(bundleFile)
    expect(capturedSpecs[0].command.env.NODE_EXTRA_CA_CERTS).toBeUndefined()
    expect(capturedSpecs[0].command.env.SSL_CERT_FILE).toBeUndefined()
    expect(capturedSpecs[0].command.env.REQUESTS_CA_BUNDLE).toBeUndefined()
    expect(defaultLaunch.effectivePolicy.network).toEqual({
      mode: 'proxy',
      targets: [{ host: 'api.example.com', port: 443 }],
      upstreamProxyUrl: 'http://user:***@127.0.0.1:8888'
    })

    // 2. append-custom-ca with bundleFilePath: read-only mount + all 3 CA env vars
    tlsPolicy = {
      mode: 'append-custom-ca',
      rootCAs: ['---PEM---'],
      fingerprints: ['AA:BB'],
      bundleFilePath: bundleFile
    }
    await host.launchDedicatedPlugin(
      {
        mode: 'sandbox-dedicated',
        pluginId: 'plugin.native',
        version: '1.0.0',
        pluginRoot,
        entryPath: 'index.mjs',
        channel: 'none',
        network: { mode: 'proxy', targets: [{ host: 'api.example.com', port: 443 }] }
      },
      2
    )
    expect(capturedSpecs[1].filesystem.read).toContain(bundleFile)
    expect(capturedSpecs[1].filesystem.write).not.toContain(bundleFile)
    expect(capturedSpecs[1].command.env.NODE_EXTRA_CA_CERTS).toBe(bundleFile)
    expect(capturedSpecs[1].command.env.SSL_CERT_FILE).toBe(bundleFile)
    expect(capturedSpecs[1].command.env.REQUESTS_CA_BUNDLE).toBe(bundleFile)
    expect(capturedSpecs[1].network).toEqual({
      mode: 'proxy',
      targets: [{ host: 'api.example.com', port: 443 }],
      upstreamProxyUrl: 'http://user:secretpass@127.0.0.1:8888',
      upstreamProxyCa: ['---PEM---']
    })

    // 3. Windows / Linux POLICY_UNSUPPORTED fails closed cleanly
    simulateUnsupportedProxyPlatform = true
    await expect(
      host.launchDedicatedPlugin(
        {
          mode: 'sandbox-dedicated',
          pluginId: 'plugin.native',
          version: '1.0.0',
          pluginRoot,
          entryPath: 'index.mjs',
          channel: 'none',
          network: { mode: 'proxy', targets: [{ host: 'api.example.com', port: 443 }] }
        },
        3
      )
    ).rejects.toMatchObject({ code: 'POLICY_UNSUPPORTED' })

    await host._doStop()
  })

  it.skipIf(!hostSupport.supported || !hasBuiltBundle)(
    'AC8 integration: real SandboxManager rejects network:proxy with POLICY_UNSUPPORTED on Windows/Linux',
    async () => {
      if (process.platform === 'darwin') return
      const pluginsRoot = makeTempDir('cherry-real-pol-plugins-')
      const manager = new SandboxManager()
      const spec = {
        ownerId: 'test:ac8',
        environmentId: 'native',
        runtimeProfileId: 'mxc-command-v1',
        command: { executable: process.execPath, args: ['-e', 'process.exit(0)'], cwd: pluginsRoot, env: {} },
        filesystem: { read: [path.dirname(path.dirname(process.execPath))], write: [], denyRead: [], denyWrite: [] },
        network: { mode: 'proxy' as const, targets: [{ host: 'api.example.com', port: 443 }] },
        channel: 'none' as const,
        limits: {
          startupTimeoutMs: 5000,
          stopGraceMs: 1000,
          stopTimeoutMs: 2000,
          cleanupTimeoutMs: 2000,
          ioDrainTimeoutMs: 500,
          ioBufferBytes: 65536
        }
      }
      await expect(
        Promise.resolve()
          .then(() => manager.start(spec))
          .then((instance) => instance.ready)
      ).rejects.toMatchObject({ code: 'POLICY_UNSUPPORTED' })
      await manager.dispose()
    }
  )

  it.skipIf(!hostSupport.supported || !hasBuiltBundle)(
    'forwards activationAbortSignal through activatePlugin so disabling a stalling sandboxed plugin aborts setup and cleans up',
    async () => {
      const baseDir = makeTempDir('cherry-abort-setup-')
      const pluginsRoot = path.join(baseDir, 'plugins')
      const storageDir = path.join(baseDir, 'storage')
      const tempRoot = path.join(baseDir, 'temp')
      const pluginDir = path.join(pluginsRoot, 'plugin.stall')
      mkdirSync(pluginDir, { recursive: true })
      mkdirSync(storageDir, { recursive: true })
      mkdirSync(tempRoot, { recursive: true })

      writeFileSync(
        path.join(pluginDir, 'index.mjs'),
        `import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
export default defineServerPlugin({
  id: 'plugin.stall',
  version: '1.0.0',
  async setup() {
    await new Promise(() => {})
  }
})
`,
        'utf8'
      )

      vi.spyOn(application, 'getPath').mockImplementation((key: string) => {
        if (key === 'app.exe_file') return realpathSync(process.execPath)
        if (key === 'feature.sandbox.temp') return tempRoot
        if (key === 'feature.plugins.packages') return pluginsRoot
        if (key === 'feature.plugins.runtime') return storageDir
        if (key === 'app.sandbox_plugin.dir') return realpathSync(bundleDir)
        return path.join(baseDir, key)
      })

      let disabledIds: string[] = []
      const sandboxService = new SandboxService()
      const hostService = new PluginHostService({
        sandboxService,
        proxyService: {
          appliedProxyKey: 'direct||',
          createScopedDispatcher: (opts) =>
            createScopedProxyDispatcher({ endpoint: null, bypassRules: [], options: opts }),
          resolveActiveUpstreamProxyUrl: async () => undefined
        },
        pluginsRoot,
        sandboxPluginDir: realpathSync(bundleDir),
        storageDir
      })
      const registryService = new PluginRegistryService({ hostService })

      const container = application.getContainer()
      vi.spyOn(application, 'get').mockImplementation((name: string) => {
        if (name === 'DbService') return container.get('DbService')
        if (name === 'SandboxService') return sandboxService
        if (name === 'PluginHostService') return hostService
        if (name === 'PluginRegistryService') return registryService
        if (name === 'PreferenceService') {
          return {
            get: () => disabledIds,
            set: async (_k: string, v: string[]) => {
              disabledIds = [...v]
            }
          } as any
        }
        if (name === 'IpcApiService') return { broadcast: vi.fn() } as any
        throw new Error(`Unexpected service ${name}`)
      })

      await sandboxService._doInit()
      await hostService._doInit()
      await registryService._doInit()

      try {
        await registryService.registerSandboxedPlugin({
          id: 'plugin.stall',
          version: '1.0.0',
          lazy: true,
          entryPath: 'index.mjs'
        })

        const activationCall = registryService.invokeRpc({
          pluginId: 'plugin.stall',
          path: ['ping'],
          input: {}
        })
        await vi.waitFor(() => {
          expect(registryService.getPlugin('plugin.stall')?.runtimeState).toBe('activating')
          expect(hostService.getSandboxStatus().bucket1Running).toBe(true)
        })

        const disabledSummary = await registryService.disablePlugin('plugin.stall', { persistPreference: false })
        expect(disabledSummary.installState).toBe('installed-disabled')
        expect(disabledSummary.runtimeState).toBe('disposed')
        await expect(activationCall).resolves.toMatchObject({ ok: false })
        await vi.waitFor(() => {
          expect(hostService.getSandboxStatus().bucket1WorkerCount).toBe(0)
        })
      } finally {
        vi.restoreAllMocks()
        await registryService._doStop()
        await hostService._doStop()
        await sandboxService._doStop()
      }
    }
  )

  it.skipIf(!hostSupport.supported || !hasBuiltBundle)(
    'streams error-shaped data objects verbatim without misclassifying them as fatal supervisor error frames',
    async () => {
      const baseDir = makeTempDir('cherry-stream-frame-')
      const pluginsRoot = path.join(baseDir, 'plugins')
      const storageDir = path.join(baseDir, 'storage')
      const tempRoot = path.join(baseDir, 'temp')
      const pluginDir = path.join(pluginsRoot, 'plugin.streamframe')
      mkdirSync(pluginDir, { recursive: true })
      mkdirSync(storageDir, { recursive: true })
      mkdirSync(tempRoot, { recursive: true })

      writeFileSync(
        path.join(pluginDir, 'index.mjs'),
        `import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { defineServerPlugin, implement, oc } from '@cherrystudio/plugin-sdk/server'

const anySchema = {
  '~standard': { version: 1, vendor: 'test', validate: (v) => ({ value: v }) }
}
const contract = {
  emitErrorPayload: oc.input(anySchema),
  throwErrorAfterChunk: oc.input(anySchema)
}

export default defineServerPlugin({
  id: 'plugin.streamframe',
  version: '1.0.0',
  setup(ctx) {
    const os = implement(contract).$context()
    ctx.registerRpcRouter(
      os.router({
        emitErrorPayload: os.emitErrorPayload.handler(async function* () {
          yield { type: 'error', error: { message: 'payload-not-fatal' } }
          yield { ok: true, seq: 2 }
        }),
        throwErrorAfterChunk: os.throwErrorAfterChunk.handler(async function* () {
          yield { seq: 1 }
          throw new PluginError(PluginErrorCode.RATE_LIMITED, 'fatal stream error')
        })
      })
    )
  }
})
`,
        'utf8'
      )

      vi.spyOn(application, 'getPath').mockImplementation((key: string) => {
        if (key === 'app.exe_file') return realpathSync(process.execPath)
        if (key === 'feature.sandbox.temp') return tempRoot
        if (key === 'feature.plugins.packages') return pluginsRoot
        if (key === 'feature.plugins.runtime') return storageDir
        if (key === 'app.sandbox_plugin.dir') return realpathSync(bundleDir)
        return path.join(baseDir, key)
      })

      const sandboxService = new SandboxService()
      const hostService = new PluginHostService({
        sandboxService,
        proxyService: {
          appliedProxyKey: 'direct||',
          createScopedDispatcher: (opts) =>
            createScopedProxyDispatcher({ endpoint: null, bypassRules: [], options: opts }),
          resolveActiveUpstreamProxyUrl: async () => undefined
        },
        pluginsRoot,
        sandboxPluginDir: realpathSync(bundleDir),
        storageDir
      })

      await sandboxService._doInit()
      await hostService._doInit()

      try {
        await hostService.activatePlugin(
          {
            mode: 'sandbox-bucket-1',
            pluginId: 'plugin.streamframe',
            version: '1.0.0',
            pluginRoot: pluginDir,
            entryPath: 'index.mjs'
          },
          1
        )

        const chunks: unknown[] = []
        for await (const chunk of hostService.invokeRpcStream({
          pluginId: 'plugin.streamframe',
          generation: 1,
          path: ['emitErrorPayload'],
          input: {}
        })) {
          chunks.push(chunk)
        }
        expect(chunks).toEqual([
          { type: 'error', error: { message: 'payload-not-fatal' } },
          { ok: true, seq: 2 }
        ])

        const failedChunks: unknown[] = []
        await expect(
          (async () => {
            for await (const chunk of hostService.invokeRpcStream({
              pluginId: 'plugin.streamframe',
              generation: 1,
              path: ['throwErrorAfterChunk'],
              input: {}
            })) {
              failedChunks.push(chunk)
            }
          })()
        ).rejects.toMatchObject({ code: PluginErrorCode.RATE_LIMITED, message: 'fatal stream error' })
        expect(failedChunks).toEqual([{ seq: 1 }])
      } finally {
        vi.restoreAllMocks()
        await hostService._doStop()
        await sandboxService._doStop()
      }
    }
  )

  it('notifies lifecycleBridge.onPluginCrashed on unexpected transport stopped exit for Bucket 1 and dedicated workers, but not on host-initiated stop', async () => {
    const pluginsRoot = makeTempDir('cherry-unexpected-stop-plugins-')
    const storageDir = makeTempDir('cherry-unexpected-stop-storage-')

    type CompletionPayload = {
      reason: 'stopped' | 'failed'
      target: { status: 'exited'; exitCode: number }
      tree: 'gone'
      cleanup: 'complete'
      issues: []
    }
    const completionResolvers: Array<(payload: CompletionPayload) => void> = []
    let instanceSeq = 0

    const host = new PluginHostService({
      sandboxService: {
        getHostSupport: () => ({ supported: true, platform: process.platform, osRelease: '15.0', limitations: [] }),
        createNodeSpec: vi.fn(async (opts: any) => ({
          ownerId: opts.ownerId,
          environmentId: 'native',
          runtimeProfileId: 'mxc-command-v1',
          command: { executable: process.execPath, args: [...opts.args], cwd: opts.cwd, env: { ...opts.env } },
          filesystem: { read: [...(opts.read ?? [])], write: [...(opts.write ?? [])], denyRead: [], denyWrite: [] },
          network: opts.network ?? { mode: 'deny' },
          channel: opts.channel,
          limits: {
            startupTimeoutMs: 15000,
            stopGraceMs: 2000,
            stopTimeoutMs: 5000,
            cleanupTimeoutMs: 5000,
            ioDrainTimeoutMs: 1000,
            ioBufferBytes: 65536,
            ...opts.limits
          }
        })) as any,
        start: vi.fn((spec: SandboxSpec, options?: { rpc?: HostRpcBinding }) => {
          const fakePeer = createFakePeer()
          options?.rpc?.configure(fakePeer)
          const completion = new Promise<CompletionPayload>((resolve) => {
            completionResolvers.push(resolve)
          })
          return {
            id: `sbx-${++instanceSeq}`,
            ownerId: spec.ownerId,
            channel: 'stdio' as const,
            rpc: fakePeer,
            stdin: null,
            stdout: null,
            ready: Promise.resolve({
              backendId: 'mxc',
              effectivePolicy: {
                runtimeProfile: { id: 'mxc-command-v1', version: '1' },
                filesystem: spec.filesystem,
                mounts: [],
                network: spec.network,
                runtimeAccess: [],
                limits: spec.limits,
                channel: 'stdio' as const
              }
            }),
            completion,
            stderr: (async function* () {})(),
            snapshot: () => ({ state: 'running' as const }),
            stop: vi.fn(async () => ({
              reason: 'stopped' as const,
              target: { status: 'exited' as const, exitCode: 0 },
              tree: 'gone' as const,
              cleanup: 'complete' as const,
              issues: []
            }))
          }
        }) as any
      },
      proxyService: {
        appliedProxyKey: 'direct||',
        createScopedDispatcher: vi.fn() as any,
        resolveActiveUpstreamProxyUrl: vi.fn(async () => undefined)
      },
      pluginsRoot,
      sandboxPluginDir: bundleDir,
      storageDir
    })

    const onPluginCrashed = vi.fn()
    host.setLifecycleBridge({ onPluginCrashed, isGenerationActive: () => true })
    await host._doInit()

    try {
      await host.activatePlugin(
        { mode: 'sandbox-bucket-1', pluginId: 'plugin.b1', version: '1.0.0', entryPath: 'index.mjs' },
        1
      )
      await host.activatePlugin(
        {
          mode: 'sandbox-dedicated',
          pluginId: 'plugin.ded',
          version: '1.0.0',
          pluginRoot: path.join(pluginsRoot, 'plugin.ded'),
          entryPath: 'index.mjs'
        },
        2
      )

      // External SIGTERM/abort yields reason: 'stopped' on sandbox.completion while lease.intentionalStop is false.
      completionResolvers[0]({
        reason: 'stopped',
        target: { status: 'exited', exitCode: 0 },
        tree: 'gone',
        cleanup: 'complete',
        issues: []
      })
      completionResolvers[1]({
        reason: 'stopped',
        target: { status: 'exited', exitCode: 0 },
        tree: 'gone',
        cleanup: 'complete',
        issues: []
      })

      await vi.waitFor(() => {
        expect(onPluginCrashed).toHaveBeenCalledTimes(2)
      })
      expect(onPluginCrashed).toHaveBeenCalledWith('plugin.b1', 1, expect.stringContaining('stopped'), 0)
      expect(onPluginCrashed).toHaveBeenCalledWith('plugin.ded', 2, expect.stringContaining('stopped'), 0)

      // Host-initiated stop after restart must NOT fire onPluginCrashed.
      onPluginCrashed.mockClear()
      await host.activatePlugin(
        { mode: 'sandbox-bucket-1', pluginId: 'plugin.b1', version: '1.0.0', entryPath: 'index.mjs' },
        3
      )
      await host._doStop()
      completionResolvers[2]({
        reason: 'stopped',
        target: { status: 'exited', exitCode: 0 },
        tree: 'gone',
        cleanup: 'complete',
        issues: []
      })
      await Promise.resolve()
      expect(onPluginCrashed).not.toHaveBeenCalled()
    } finally {
      await host._doStop().catch(() => undefined)
    }
  })
})
