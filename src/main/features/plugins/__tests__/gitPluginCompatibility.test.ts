import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, vi } from 'vitest'

import type { ServerPluginModule, ServerPluginContext } from '@cherrystudio/plugin-sdk/server'
import {
  agentRepositoryStorageProviderToken,
  agentWorkspaceProvisionerToken,
  agentWorkspaceStorageProviderToken,
  type AgentWorkspaceStorageProvider
} from '@cherrystudio/plugin-sdk/server/agent'
import { instantiatePluginModule } from '@shared/utils/officialPluginModule'

import { linkPluginEntry, serverHostModules } from '../package/official/link'
import { parseOfficialManifest } from '../package/official/manifest'

it('loads the shipped Git entry on SDK 1.0 hosts with and without storage providers', async () => {
  const output = mkdtempSync(join(tmpdir(), 'cherry-git-build-'))
  try {
    execFileSync(process.execPath, ['--run', 'build'], {
      cwd: 'plugins/vcs',
      env: { ...process.env, CHERRY_PLUGIN_OUT_DIR: output, NODE_ENV: 'production' }
    })
    const manifest = parseOfficialManifest(readFileSync(join(output, 'plugin.json'), 'utf8'), {
      sdk: '1.0.0',
      cherry: '2.2.12'
    })
    const entry = linkPluginEntry(readFileSync(join(output, manifest.extension.native.server), 'utf8'))
    const key = '@cherrystudio/plugin-sdk/server/agent'
    for (const legacy of [true, false]) {
      const modules = new Map<string, object>(Object.entries(serverHostModules))
      if (legacy) {
        const previous = { ...serverHostModules[key] }
        Reflect.deleteProperty(previous, 'agentWorkspaceStorageProviderToken')
        Reflect.deleteProperty(previous, 'agentRepositoryStorageProviderToken')
        modules.set(key, previous)
      }
      const plugin = instantiatePluginModule(entry, modules) as ServerPluginModule
      const providers = new Map<unknown, unknown>()
      const list = vi.fn().mockRejectedValue(new Error('settings offline'))
      await plugin.setup?.({
        paths: { data: output, repositories: output, userAssets: output },
        storage: { kv: { list } },
        memoryCache: new Map(),
        system: {},
        hooks: { tap: vi.fn() },
        logger: {},
        onDispose: vi.fn(),
        registerProvider: (token: unknown, provider: unknown) => providers.set(token, provider),
        registerRpcRouter: vi.fn(),
        registerSurfaces: vi.fn()
      } as unknown as ServerPluginContext)
      expect(providers.get(agentWorkspaceProvisionerToken)).toMatchObject({ provision: expect.any(Function) })
      expect(providers.has(undefined)).toBe(false)
      expect(providers.has(agentWorkspaceStorageProviderToken)).toBe(!legacy)
      expect(providers.has(agentRepositoryStorageProviderToken)).toBe(!legacy)
      if (!legacy) {
        const storage = providers.get(agentWorkspaceStorageProviderToken) as AgentWorkspaceStorageProvider
        await expect(
          storage.getRoots({ pluginId: plugin.id, generation: 1, signal: new AbortController().signal })
        ).rejects.toThrow('settings offline')
      }
    }
  } finally {
    rmSync(output, { recursive: true, force: true })
  }
}, 60000)
