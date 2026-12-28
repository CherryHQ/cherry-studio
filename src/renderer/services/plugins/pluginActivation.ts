import i18n from 'i18next'

import {
  DisposableStore,
  PluginError,
  PluginErrorCode,
  COMMAND_REPLACEMENT_SETTING,
  toDisposable
} from '@cherrystudio/plugin-sdk'
import {
  getPluginI18nNamespace,
  type UiCommandSet,
  type UiPluginModule,
  type UiPluginContext,
  type PluginSettingsContribution,
  type UiPluginI18nConfig,
  type CommandTarget
} from '@cherrystudio/plugin-sdk/ui'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { compileMenu, compileBinding, type CommandBatch } from '@renderer/services/command'
import type { SurfaceViews } from '@renderer/services/SurfaceViews'
import type { PluginExtension } from '@renderer/types/plugin'

import type { parseUiManifest } from './pluginManifest'
import { activatePluginApi, type RendererWindowCommandOverrides } from './rendererPluginApi'

export type Activate = (event: string) => Promise<{
  run(command: string, target: CommandTarget, args?: unknown, signal?: AbortSignal): Promise<void>
  dispose(): void
}>
type Manifest = ReturnType<typeof parseUiManifest>
export type UiModule = UiPluginModule | (Manifest & { activate?: Activate; views?: SurfaceViews })
export interface SlotEntry extends PluginExtension {
  readonly pluginId: string
  readonly sequence: number
  readonly order: number
  readonly id?: string
}
export type Contribution =
  | SlotEntry
  | { actions: CommandBatch }
  | { settings: PluginSettingsContribution }
  | { locale: UiPluginI18nConfig }

const logger = loggerService.withContext('PluginActivation')
const localId = /^[A-Za-z0-9_-]{1,128}$/
function commandId(pluginId: string, local: string) {
  if (!localId.test(local)) throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid local command')
  return `plugin.${pluginId}.${local}` as const
}
function translate(pluginId: string, key: string) {
  return String(i18n.t(key, { ns: getPluginI18nNamespace(pluginId), defaultValue: key }))
}

function watchReplacement(pluginId: string, store: DisposableStore) {
  let enabled = false
  let updated = false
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
      if (!updated) enabled = settings.values[COMMAND_REPLACEMENT_SETTING] === true
    })
    .catch(() => {})
  return () => enabled
}

function compileActions(pluginId: string, batch: UiCommandSet, enabled: () => boolean): CommandBatch {
  const prefix = `plugin.${pluginId}.`
  const owns = (id: string) => id.startsWith(prefix) && localId.test(id.slice(prefix.length))
  const menus = batch.menus?.map(({ location, descriptor }) => {
    if (
      (location.startsWith('plugin.') && !owns(location)) ||
      (descriptor.type === 'submenu' && !owns(descriptor.submenu))
    )
      throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Menu belongs to another plugin')
    const entry =
      descriptor.type === 'command' ? { ...descriptor, command: commandId(pluginId, descriptor.command) } : descriptor
    return [location, compileMenu(entry, (key) => translate(pluginId, key))] as const
  })
  const bindings = batch.keybindings?.map((rule) =>
    compileBinding({ ...rule, command: commandId(pluginId, rule.command) })
  )
  const commands = batch.commands.map(
    (def) => [commandId(pluginId, def.id), { run: def.run, activate: def.activate }] as const
  )

  const replacements = batch.commands.flatMap((def) =>
    def.replaces ? [{ builtin: def.replaces, command: commandId(pluginId, def.id), enabled }] : []
  )
  return { pluginId, commands, menus, bindings, replacements }
}

/** A single worker belongs to this activation, including when it resolves after unload. */
function workerActions(
  actions: NonNullable<Manifest['actions']>,
  activate: Activate,
  store: DisposableStore
): UiCommandSet {
  let activation: ReturnType<Activate> | undefined
  store.addCleanup(() => {
    void activation
      ?.then(
        (worker) => worker.dispose(),
        () => {}
      )
      .catch((error) => logger.warn('Worker disposal failed', error))
  })
  return {
    ...actions,
    commands: actions.commands.map((command) => ({
      ...command,
      async activate(event) {
        if (store.isDisposed) throw new PluginError(PluginErrorCode.UNAVAILABLE)
        activation ??= activate(event).catch((error) => {
          activation = undefined
          throw error
        })
        await activation
      },
      async run(target, args, signal) {
        const worker = await activation
        if (!worker || store.isDisposed) throw new PluginError(PluginErrorCode.UNAVAILABLE)
        signal?.throwIfAborted()
        if (signal) await worker.run(command.id, target, args, signal)
        else await worker.run(command.id, target, args)
      }
    }))
  }
}

export function activateUiPlugin(
  mod: UiModule,
  nextSequence: () => number,
  changed: () => void,
  generation: number,
  windowOverrides?: RendererWindowCommandOverrides
) {
  const pluginId = mod.id
  const store = new DisposableStore()
  const entries = new Set<Contribution>()
  const cacheClearListeners = new Set<(scope: 'cache' | 'data') => void>()
  let published = false
  const add = (entry: Contribution) => {
    if (store.isDisposed) throw new Error('Plugin has been disabled')
    entries.add(entry)
    if (published) {
      try {
        changed()
      } catch (error) {
        entries.delete(entry)
        throw error
      }
    }
    return toDisposable(() => {
      if (!entries.delete(entry) || store.isDisposed) return
      if ('settings' in entry) {
        // Revoking the opt-in switch must also revoke existing overrides.
        for (const item of entries) {
          if ('actions' in item && item.actions.replacements?.length)
            item.actions = { ...item.actions, replacements: [] }
        }
      }
      if (published) changed()
    })
  }
  let consent: (() => boolean) | undefined
  const registerAll = (batch: UiCommandSet) => {
    if (batch.commands.some((command) => command.replaces)) consent ??= watchReplacement(pluginId, store)
    return add({ actions: compileActions(pluginId, batch, consent ?? (() => false)) })
  }
  const contribute: UiPluginContext['contribute'] = (point, contribution) => {
    const info = contribution && typeof contribution === 'object' ? contribution : {}
    const id = 'id' in info && typeof info.id === 'string' ? info.id : undefined
    const order = 'order' in info && typeof info.order === 'number' ? info.order : 100
    return add({ point, contribution, pluginId, id, order, sequence: nextSequence() })
  }
  try {
    let api: UiPluginContext['api'] | undefined
    if ('setup' in mod) {
      api = activatePluginApi(pluginId, generation, store, windowOverrides)
      mod.setup({
        api,
        pluginId,
        contribute,
        slots: { register: contribute },
        settings: { register: (settings) => add({ settings }) },
        commands: { register: (command) => registerAll({ commands: [command] }), registerAll },
        i18n: {
          registerResources: (resources) => add({ locale: { resources } }),
          registerLoaders: (loaders) => add({ locale: { loaders } })
        },
        onCacheCleared: (listener) => {
          if (store.isDisposed) throw new Error('Plugin has been disabled')
          cacheClearListeners.add(listener)
          return store.addCleanup(() => {
            cacheClearListeners.delete(listener)
          })
        },
        onDispose: (cleanup) => store.addCleanup(cleanup)
      })
    } else {
      if (mod.views) {
        // Only host-created surfaces carry views. Their native controls use the owner's revocable window API.
        api = activatePluginApi(pluginId, generation, store, windowOverrides)
        const { views } = mod
        store.addCleanup(() => views.dispose())
        cacheClearListeners.add(() => views.reset())
      }
      for (const { point, contribution } of mod.extensions) contribute(point, contribution)
      if (mod.actions && mod.activate) registerAll(workerActions(mod.actions, mod.activate, store))
    }
    published = true
    return { entries, store, cacheClearListeners, api, generation }
  } catch (error) {
    store.dispose()
    throw error
  }
}
