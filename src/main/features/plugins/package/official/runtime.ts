import { createHash } from 'node:crypto'

import { application } from '@application'
import * as server from '@cherrystudio/plugin-sdk/server'
import { getBuiltinServerPlugins, officialServerBinding } from '@main/services/plugins/registerBuiltinPlugins'
import { instantiatePluginModule } from '@shared/utils/officialPluginModule'

import { namespace } from './contracts'
import { linkPluginEntry, serverHostModules } from './link'
import type { PrepareOfficialPlugin } from './OfficialActivation'

const modules = new Map(Object.entries(serverHostModules))

export const prepareOfficialServer: PrepareOfficialPlugin = async (pkg, signal, generation) => {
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
  return application.get('PluginRegistryService').preparePlugin(bind(mod), generation, signal, pages)
}
