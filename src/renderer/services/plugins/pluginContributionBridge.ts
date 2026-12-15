import i18n from 'i18next'

import {
  DisposableStore,
  PluginError,
  PluginErrorCode,
  toDisposable,
  COMMAND_REPLACEMENT_SETTING
} from '@cherrystudio/plugin-sdk'
import { getPluginI18nNamespace, type PluginContributionBridge } from '@cherrystudio/plugin-sdk/ui'
import { cacheService } from '@data/CacheService'
import { ipcApi } from '@renderer/ipc'
import { commandService, keybindingService, menuRegistryService } from '@renderer/services/command'

import { isValidatedManifest } from './pluginManifest'

const localId = /^[A-Za-z0-9_-]{1,128}$/
function commandId(pluginId: string, local: string) {
  if (!localId.test(local)) throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid local command')
  return `plugin.${pluginId}.${local}` as const
}
function translate(pluginId: string, key: string) {
  return String(i18n.t(key, { ns: getPluginI18nNamespace(pluginId), defaultValue: key }))
}

function watchReplacement(pluginId: string, builtin: string, command: string, store: DisposableStore) {
  let enabled = false
  let updated = false
  store.addCleanup(commandService.replace(builtin, command, () => enabled))
  store.addCleanup(
    ipcApi.on('plugin.replacement_changed', (event) => {
      if (event.pluginId !== pluginId) return
      updated = true
      enabled = event.enabled
    })
  )
  store.addCleanup(
    ipcApi.on('plugin.storage_cleared', (event) => {
      if (event.pluginId !== pluginId || event.scope !== 'data') return
      updated = true
      enabled = false
    })
  )
  void ipcApi
    .request('plugin.settings.get', { pluginId })
    .then((settings) => {
      if (!updated) enabled = settings[COMMAND_REPLACEMENT_SETTING] === true
    })
    .catch(() => {})
}

export const pluginContributionBridge: PluginContributionBridge = {
  isValidatedManifest,
  atoms: {
    async read(pluginId, key, durable) {
      if (durable) return ipcApi.request('plugin.atom.read', { pluginId, key })
      return cacheService.getPersist('plugin.ui_persist_cache')[pluginId]?.[key]
    },
    async write(pluginId, key, durable, value) {
      if (durable) return ipcApi.request('plugin.atom.write', { pluginId, key, value })
      cacheService.setPersist('plugin.ui_persist_cache', (prev) => ({
        ...prev,
        [pluginId]: { ...prev[pluginId], [key]: value }
      }))
    }
  },
  command(pluginId, def) {
    const store = new DisposableStore()
    const id = commandId(pluginId, def.id)
    try {
      if (def.activate) {
        store.addCleanup(
          commandService.declare(id, translate(pluginId, def.titleKey), async (event) => {
            await def.activate?.(event)
            if (!store.isDisposed) store.addCleanup(commandService.register(id, def.run))
          })
        )
      } else {
        store.addCleanup(commandService.register(id, def.run))
      }
      if (def.replaces) watchReplacement(pluginId, def.replaces, id, store)
      return store
    } catch (error) {
      store.dispose()
      throw error
    }
  },
  menu(pluginId, location, descriptor) {
    const prefix = `plugin.${pluginId}.`
    const owns = (id: string) => id.startsWith(prefix) && localId.test(id.slice(prefix.length))
    if (
      (location.startsWith('plugin.') && !owns(location)) ||
      (descriptor.type === 'submenu' && !owns(descriptor.submenu))
    )
      throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Menu belongs to another plugin')
    const entry =
      descriptor.type === 'command' ? { ...descriptor, command: commandId(pluginId, descriptor.command) } : descriptor
    return toDisposable(menuRegistryService.register(location, entry, (key) => translate(pluginId, key)))
  },
  keybinding(pluginId, rule) {
    return toDisposable(keybindingService.register({ ...rule, command: commandId(pluginId, rule.command) }))
  }
}
