import * as child from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'

import { unzipSync } from 'fflate'

import { application } from '@application'
import * as sdk from '@cherrystudio/plugin-sdk'
import * as api from '@cherrystudio/plugin-sdk/api'
import * as server from '@cherrystudio/plugin-sdk/server'
import * as agent from '@cherrystudio/plugin-sdk/server/agent'
import {
  getBuiltinServerPlugins,
  officialContracts,
  officialServerBinding
} from '@main/services/plugins/registerBuiltinPlugins'
import { instantiatePluginModule } from '@shared/utils/officialPluginModule'

import { allowedImports, linkPluginEntry } from './link'
import type { PrepareOfficialPlugin } from './OfficialActivation'

const modules = new Map<string, object>([
  ...officialContracts,
  ['@cherrystudio/plugin-sdk', sdk],
  ['@cherrystudio/plugin-sdk/api', api],
  ['@cherrystudio/plugin-sdk/server', server],
  ['@cherrystudio/plugin-sdk/server/agent', agent],
  ['node:child_process', child],
  ['node:fs/promises', fs],
  ['node:path', path]
])

export const prepareOfficialServer: PrepareOfficialPlugin = async (pkg, signal, generation) => {
  signal.throwIfAborted()
  const { pluginId, version, extension } = pkg.archive.manifest
  const bind = officialServerBinding(pluginId, getBuiltinServerPlugins())
  if (!extension.native.server || extension.native.ui) throw new Error('Expected server-only package')
  if (createHash('sha256').update(pkg.bytes).digest('hex') !== pkg.release.sha256) throw new Error('Package changed')
  const files = unzipSync(pkg.bytes)
  const source = new TextDecoder().decode(files[extension.native.server.slice(2)])
  const entry = linkPluginEntry(source, allowedImports('server', Boolean(extension.contracts?.['vcs.git'])))
  const mod = instantiatePluginModule(entry, modules) as server.ServerPluginModule
  if (!server.isDefinedServerPlugin(mod) || mod.id !== pluginId || mod.version !== version)
    throw new Error('Unexpected server identity')
  return application.get('PluginRegistryService').preparePlugin(bind(mod), generation, signal)
}
