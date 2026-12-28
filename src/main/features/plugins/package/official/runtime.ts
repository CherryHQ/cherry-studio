import { createHash } from 'node:crypto'

import { app } from 'electron'

import { application } from '@application'
import * as server from '@cherrystudio/plugin-sdk/server'
import { getBuiltinServerPlugins, officialServerBinding } from '@main/services/plugins/registerBuiltinPlugins'
import { instantiatePluginModule } from '@shared/utils/officialPluginModule'
import type { SurfaceWorkers } from '@shared/utils/pluginSurfaces'

import { catalog, namespace } from './contracts'
import { linkPluginEntry, serverHostModules } from './link'
import { OfficialPluginClient, type OfficialHost, type VerifiedPackage } from './OfficialPluginClient'
import { pinnedCatalogKey } from './trust'

const modules = new Map(Object.entries(serverHostModules))

export function officialHost(): OfficialHost | undefined {
  const platform = catalog.shape.releases.element.shape.platform.safeParse(process.platform + '-' + process.arch)
  if (!platform.success || platform.data === 'universal') return
  return {
    platform: platform.data,
    channel: 'stable',
    cherry: app.getVersion(),
    sdk: '1.2.0'
  }
}

export function createOfficialClient() {
  const host = officialHost()
  return host && new OfficialPluginClient(pinnedCatalogKey(), host)
}

/** Only trusted bootstrap can approve a reviewed archive for the renderer's Worker environment. */
export async function prepareOfficialServer(
  pkg: VerifiedPackage,
  signal: AbortSignal,
  generation: number,
  approval?: { pluginId: string; digest: string }
) {
  signal.throwIfAborted()
  const { pluginId, version, extension } = pkg.archive.manifest
  const bind = officialServerBinding(pluginId, getBuiltinServerPlugins())
  if (!extension.native.server || extension.native.ui) throw new Error('Expected server-only package')
  if (createHash('sha512').update(pkg.bytes).digest('hex') !== pkg.archive.digest) throw new Error('Package changed')
  const files = pkg.archive.files
  const source = new TextDecoder().decode(files[extension.native.server.slice(2)])
  const entry = linkPluginEntry(source, 'server')
  const mod = instantiatePluginModule(entry, modules) as server.ServerPluginModule
  if (!server.isDefinedServerPlugin(mod) || mod.id !== pluginId || mod.version !== version)
    throw new Error('Unexpected server identity')
  const pages = new Map<string, string>()
  const prefix = namespace + '/apps/'
  for (const [name, bytes] of Object.entries(files)) {
    if (name.startsWith(prefix) && name.endsWith('.html'))
      pages.set(name.slice(prefix.length, -5), new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  }
  let workers: SurfaceWorkers | undefined
  if (extension.workers && approval?.pluginId === pluginId && approval.digest === pkg.archive.digest) {
    workers = { protocol: extension.workers.protocol, digest: pkg.archive.digest }
    for (const slot of ['summary', 'header'] as const) {
      const worker = extension.workers[slot]
      if (worker)
        workers[slot] = {
          id: worker.id,
          source: new TextDecoder('utf-8', { fatal: true }).decode(files[worker.entry.slice(2)])
        }
    }
  }
  return application.get('PluginRegistryService').preparePlugin(bind(mod), generation, signal, pages, workers)
}
