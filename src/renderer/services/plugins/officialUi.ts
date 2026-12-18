import * as react from 'react'
import * as dom from 'react-dom'
import * as jsx from 'react/jsx-runtime'

import * as sdk from '@cherrystudio/plugin-sdk'
import * as api from '@cherrystudio/plugin-sdk/api'
import * as ui from '@cherrystudio/plugin-sdk/ui'
import * as agent from '@cherrystudio/plugin-sdk/ui/agent'
import * as components from '@cherrystudio/ui'
import type { OfficialUiRef } from '@shared/ipc/schemas/plugin'
import { instantiatePluginModule, type LinkedPluginModule } from '@shared/utils/officialPluginModule'

import { officialUiContracts } from './registerBuiltinUiPlugins'

const modules = new Map<string, object>([
  ...officialUiContracts,
  ['@cherrystudio/plugin-sdk', sdk],
  ['@cherrystudio/plugin-sdk/api', api],
  ['@cherrystudio/plugin-sdk/ui', ui],
  ['@cherrystudio/plugin-sdk/ui/agent', agent],
  ['@cherrystudio/ui', components],
  ['react', react],
  ['react-dom', dom],
  ['react/jsx-runtime', jsx]
])

export function loadOfficialUi(ref: OfficialUiRef, entry: LinkedPluginModule) {
  const mod = instantiatePluginModule(entry, modules) as ui.UiPluginModule & { version?: string }
  if (!ui.isDefinedUiPlugin(mod) || mod.id !== ref.pluginId || mod.version !== ref.version)
    throw new Error('Unexpected UI identity')
  return mod
}
