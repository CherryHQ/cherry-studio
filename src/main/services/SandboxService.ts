import { readdir } from 'node:fs/promises'
import path from 'node:path'

import { app } from 'electron'

import { application } from '@application'
import { SandboxManager } from '@cherrystudio/sandbox'
import type {
  HostRpcBinding,
  RawSandboxInstance,
  RpcSandboxInstance,
  SandboxHostSupport,
  SandboxInstance,
  SandboxLimits,
  SandboxProbe,
  SandboxSpec
} from '@cherrystudio/sandbox/types'
import { loggerService } from '@logger'
import { BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'

const logger = loggerService.withContext('SandboxService')

export interface CreateNodeSandboxSpecOptions<C extends 'none' | 'stdio' = 'none'> {
  ownerId: string
  cwd: string
  args: readonly string[]
  channel?: C
  env?: Readonly<Record<string, string>>
  read?: readonly string[]
  write?: readonly string[]
  denyRead?: readonly string[]
  denyWrite?: readonly string[]
  network?: SandboxSpec['network']
  limits?: Partial<SandboxLimits>
}

@Injectable('SandboxService')
@ServicePhase(Phase.WhenReady)
export class SandboxService extends BaseService {
  private manager = new SandboxManager()

  protected async onInit() {
    this.manager = new SandboxManager()
    const support = this.getHostSupport()
    // FFI loads need a real filesystem path, outside Electron's ASAR virtual filesystem.
    if (app.isPackaged && support.supported)
      process.env.MXC_FFI_DIR = application.getPath('feature.sandbox.native.builtin')
    if (!support.supported) {
      logger.info('Sandbox disabled on unsupported host environment', {
        code: support.code,
        platform: support.platform,
        osRelease: support.osRelease,
        reason: support.reason
      })
    }
  }

  protected async onStop() {
    const completions = await this.manager.dispose()
    for (const completion of completions) {
      if (completion.cleanup !== 'complete') logger.error('Sandbox cleanup incomplete', { completion })
    }
  }

  getHostSupport(): SandboxHostSupport {
    return this.manager.getHostSupport()
  }

  getTempRoot(): string {
    return application.getPath('feature.sandbox.temp')
  }

  async probe(spec?: SandboxSpec): Promise<SandboxProbe> {
    if (!spec) {
      const support = this.getHostSupport()
      if (!support.supported) {
        return {
          environment: {
            id: 'native',
            kind: 'native',
            os: support.platform === 'darwin' ? 'macos' : support.platform
          },
          backend: null,
          status: 'unavailable',
          checks: [{ feature: 'host-os', status: 'unsupported', reason: support.reason }],
          requirements: []
        }
      }
    }
    const targetSpec =
      spec ??
      (await this.createNodeSpec({
        ownerId: 'probe',
        cwd: this.getTempRoot(),
        args: ['-e', ''],
        limits: { lifetimeMs: 1000, outputBytes: 65536 }
      }))
    return this.manager.probe(targetSpec)
  }

  start(spec: SandboxSpec & { channel: 'none' }, options?: { signal?: AbortSignal; rpc?: never }): RawSandboxInstance
  start(
    spec: SandboxSpec & { channel: 'stdio' },
    options: { signal?: AbortSignal; rpc: HostRpcBinding }
  ): RpcSandboxInstance
  start(spec: SandboxSpec, options?: { signal?: AbortSignal; rpc?: HostRpcBinding }): SandboxInstance {
    if (!this.isReady) throw new Error('Sandbox service is not ready')
    if (spec.channel === 'stdio') {
      return this.manager.start(
        spec as SandboxSpec & { channel: 'stdio' },
        options as { signal?: AbortSignal; rpc: HostRpcBinding }
      )
    }
    return this.manager.start(
      spec as SandboxSpec & { channel: 'none' },
      options as { signal?: AbortSignal; rpc?: never }
    )
  }

  async createNodeSpec<C extends 'none' | 'stdio' = 'none'>(
    options: CreateNodeSandboxSpecOptions<C>
  ): Promise<SandboxSpec & { channel: C }> {
    const executable = application.getPath('app.exe_file')
    const runtimeDir = path.dirname(executable)
    const runtimeRead =
      process.platform === 'win32'
        ? (await readdir(runtimeDir, { withFileTypes: true }))
            .filter((entry) => entry.isFile() && /\.(dll|bin|dat)$/i.test(entry.name))
            .map((entry) => path.join(runtimeDir, entry.name))
        : [path.dirname(runtimeDir)]
    const channel = (options.channel ?? 'none') as C
    const defaultLimits: SandboxLimits = {
      startupTimeoutMs: 15000,
      stopGraceMs: channel === 'stdio' ? 2000 : 100,
      stopTimeoutMs: 5000,
      cleanupTimeoutMs: 5000,
      ioDrainTimeoutMs: 1000,
      ioBufferBytes: 65536,
      ...(channel === 'none' ? { outputBytes: 65536 } : {})
    }
    return {
      ownerId: options.ownerId,
      environmentId: 'native',
      runtimeProfileId: 'mxc-command-v1',
      command: {
        executable,
        args: [...options.args],
        cwd: options.cwd,
        env: {
          ...options.env,
          ELECTRON_RUN_AS_NODE: '1',
          TEMP: options.cwd,
          TMP: options.cwd
        }
      },
      filesystem: {
        read: [...runtimeRead, ...(options.read ?? [])],
        write: options.write ? [...options.write] : [options.cwd],
        denyRead: options.denyRead ? [...options.denyRead] : [],
        denyWrite: options.denyWrite ? [...options.denyWrite] : []
      },
      network: options.network ?? { mode: 'deny' },
      channel,
      limits: {
        ...defaultLimits,
        ...options.limits
      }
    }
  }
}
