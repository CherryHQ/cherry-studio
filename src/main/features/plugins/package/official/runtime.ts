import { createHash } from 'node:crypto'

import { app } from 'electron'

import { application } from '@application'
import { hostSdkVersion, officialPagePath } from '@cherrystudio/agent-plugin-format/extension'
import { workerProtocolV2, workerSlots } from '@cherrystudio/agent-plugin-format/workerSlots'
import * as server from '@cherrystudio/plugin-sdk/server'
import { instantiatePluginModule } from '@shared/utils/officialPluginModule'
import type { SurfaceWorkers } from '@shared/utils/pluginSurfaces'

import { officialAccess } from './access'
import { catalog } from './contracts'
import { linkOfficialServer, serverHostModules } from './link'
import { OfficialPluginClient, type OfficialHost, type VerifiedPackage } from './OfficialPluginClient'
import { pinnedCatalogKey } from './trust'

const modules = new Map(Object.entries(serverHostModules))

export function officialHost(): OfficialHost | undefined {
  const platform = catalog.shape.releases.element.shape.platform.safeParse(process.platform + '-' + process.arch)
  if (!platform.success || platform.data === 'universal') return
  return {
    platform: platform.data,
    channel: 'stable',
    // The Preview workflow appends the source commit to the desktop version that defines plugin compatibility.
    cherry: app.getVersion().replace(/^(\d+\.\d+\.\d+)-preview-[0-9a-f]{7}$/, '$1'),
    sdk: hostSdkVersion
  }
}

export function createOfficialClient() {
  const host = officialHost()
  return host && new OfficialPluginClient(pinnedCatalogKey(), host)
}

/** The signed approval applies only to the verified archive. */
export async function prepareOfficialServer(pkg: VerifiedPackage, signal: AbortSignal, generation: number) {
  signal.throwIfAborted()
  const { pluginId, version, extension } = pkg.archive.manifest
  if (createHash('sha512').update(pkg.bytes).digest('hex') !== pkg.archive.digest) throw new Error('Package changed')
  const files = pkg.archive.files
  const entry = linkOfficialServer(pkg.archive)
  const mod = instantiatePluginModule(entry, modules) as server.ServerPluginModule
  if (!server.isDefinedServerPlugin(mod) || mod.id !== pluginId || mod.version !== version)
    throw new Error('Unexpected server identity')
  const page = files[officialPagePath]
  const pageHtml = page && new TextDecoder('utf-8', { fatal: true }).decode(page)
  const access = { ...officialAccess(pluginId, extension.hostAccess), displayName: pkg.archive.manifest.displayName }
  let workers: SurfaceWorkers | undefined
  if (extension.workers) {
    if (extension.workers.protocol === workerProtocolV2) {
      const seen = new Set<string>()
      workers = {
        protocol: workerProtocolV2,
        digest: pkg.archive.digest,
        views: extension.workers.views.map((view) => {
          const folded = view.id.toLowerCase()
          if (seen.has(folded)) throw new Error('Duplicate Worker view: ' + view.id)
          seen.add(folded)
          const bytes = files[view.entry.slice(2)]
          if (!bytes) throw new Error('Missing Worker view: ' + view.id)
          return {
            id: view.id,
            source: new TextDecoder('utf-8', { fatal: true }).decode(bytes)
          }
        })
      }
    } else {
      workers = { protocol: extension.workers.protocol, digest: pkg.archive.digest }
      for (const slot of workerSlots) {
        const worker = extension.workers[slot]
        if (worker) {
          const bytes = files[worker.entry.slice(2)]
          if (!bytes) throw new Error('Missing Worker slot: ' + slot)
          workers[slot] = {
            id: worker.id,
            source: new TextDecoder('utf-8', { fatal: true }).decode(bytes)
          }
        }
      }
    }
  }
  return application.get('PluginRegistryService').preparePlugin(mod, generation, signal, pageHtml, workers, access)
}
