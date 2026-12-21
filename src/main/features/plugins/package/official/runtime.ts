import * as child from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import { application } from '@application'
import * as sdk from '@cherrystudio/plugin-sdk'
import * as api from '@cherrystudio/plugin-sdk/api'
import type { HostModules } from '@cherrystudio/plugin-sdk/build'
import * as server from '@cherrystudio/plugin-sdk/server'
import * as agent from '@cherrystudio/plugin-sdk/server/agent'
import { getBuiltinServerPlugins, officialServerBinding } from '@main/services/plugins/registerBuiltinPlugins'
import { instantiatePluginModule } from '@shared/utils/officialPluginModule'

import { linkPluginEntry } from './link'
import type { PrepareOfficialPlugin } from './OfficialActivation'

const modules = new Map(
  Object.entries({
    '@cherrystudio/plugin-sdk': sdk,
    '@cherrystudio/plugin-sdk/api': api,
    '@cherrystudio/plugin-sdk/server': server,
    '@cherrystudio/plugin-sdk/server/agent': agent,
    'node:child_process': child,
    'node:crypto': { randomUUID },
    'node:fs': { existsSync },
    'node:fs/promises': fs,
    'node:string_decoder': { StringDecoder },
    'node:path': path
  } satisfies HostModules<'server'>)
)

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
  return application.get('PluginRegistryService').preparePlugin(bind(mod), generation, signal)
}
