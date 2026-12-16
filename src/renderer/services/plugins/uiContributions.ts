import {
  assertValidPluginSettingKey,
  COMMAND_REPLACEMENT_SETTING,
  PluginError,
  PluginErrorCode
} from '@cherrystudio/plugin-sdk'
import {
  normalizePluginLocale,
  type ExtensionPoint,
  type PluginSettingsContribution,
  type PluginI18nBundle,
  type PluginI18nLoader,
  type UiPluginI18nConfig
} from '@cherrystudio/plugin-sdk/ui'
import { buildIndex, type CommandBatch } from '@renderer/services/command'

import type { UiModule, activateUiPlugin } from './pluginActivation'
import type { Extension } from './pluginManifest'

export interface UiRegistration {
  module: UiModule
  active?: ReturnType<typeof activateUiPlugin>
}
export interface RegisteredExtension<T> {
  readonly pluginId: string
  readonly contribution: T
}

export type PluginI18nChangeEvent =
  | {
      readonly type: 'sync'
      readonly pluginId: string
      readonly resources: Readonly<Record<string, PluginI18nBundle>>
      readonly loaders: Readonly<Record<string, PluginI18nLoader>>
    }
  | { readonly type: 'dispose'; readonly pluginId: string }

function localeEvent(pluginId: string, configs: UiPluginI18nConfig[]): PluginI18nChangeEvent {
  const resources: Record<string, PluginI18nBundle> = {}
  const loaders: Record<string, PluginI18nLoader> = {}
  for (const config of configs) {
    for (const [lng, bundle] of Object.entries(config.resources ?? {})) {
      const locale = normalizePluginLocale(lng)
      resources[locale] = { ...resources[locale], ...bundle }
    }
    for (const [lng, loader] of Object.entries(config.loaders ?? {})) loaders[normalizePluginLocale(lng)] = loader
  }
  return Object.keys(resources).length || Object.keys(loaders).length
    ? { type: 'sync', pluginId, resources, loaders }
    : { type: 'dispose', pluginId }
}

interface SlotEntry extends RegisteredExtension<unknown> {
  sequence: number
  order: number
  id?: string
}
interface Slot {
  point: ExtensionPoint<unknown>
  entries: SlotEntry[]
}
function append(
  slots: Map<string, Slot>,
  pluginId: string,
  { point, contribution, sequence }: Extension & { sequence: number }
) {
  const slot = slots.get(point.id) ?? { point, entries: [] as SlotEntry[] }
  if (slot.point !== point) throw new Error(`Conflicting extension point "${point.id}"`)
  const { entries } = slot
  const { cardinality, maxPerPlugin = 64 } = point.policy
  if (
    (cardinality === 'one' && entries.length) ||
    entries.filter((e) => e.pluginId === pluginId).length >= maxPerPlugin
  )
    throw new PluginError(PluginErrorCode.QUOTA_EXCEEDED, `Extension quota exceeded for "${point.id}"`)
  const info = contribution && typeof contribution === 'object' ? contribution : {}
  const id = 'id' in info && typeof info.id === 'string' ? info.id : undefined
  if (id && entries.some((entry) => entry.id === id))
    throw new Error(`Duplicate contribution "${id}" for "${point.id}"`)
  const order = 'order' in info && typeof info.order === 'number' ? info.order : 100
  entries.push({ pluginId, contribution, id, order, sequence })
  slots.set(point.id, slot)
}

/** Validate one candidate before publishing any of its projections. */
export function projectUi(modules: ReadonlyMap<string, UiRegistration>, version: number) {
  const slots = new Map<string, Slot>()
  const settings = new Map<string, RegisteredExtension<PluginSettingsContribution>>()
  const locales = new Map<string, PluginI18nChangeEvent>()
  const actions: CommandBatch[] = []
  const commandOwners = new Set<string>()
  const plugins: { id: string; enabled: boolean }[] = []
  for (const [pluginId, { module, active }] of modules) {
    plugins.push({ id: pluginId, enabled: !!active })
    let page = module.settings
    const configs = module.i18n ? [module.i18n] : []
    let replaces = false
    for (const entry of active?.entries ?? []) {
      if ('point' in entry) append(slots, pluginId, entry)
      else if ('actions' in entry) {
        commandOwners.add(pluginId)
        actions.push(entry.actions)
        replaces ||= !!entry.actions.replacements?.length
      } else if ('locale' in entry) configs.push(entry.locale)
      else {
        if (page) throw new Error(`Plugin "${pluginId}" already registered a settings page`)
        page = entry.settings
      }
    }
    if (page) {
      for (const field of page.schema ?? []) assertValidPluginSettingKey(field.key)
      settings.set(pluginId, { pluginId, contribution: page })
    }
    if (
      replaces &&
      !page?.schema?.some(
        (field) => field.key === COMMAND_REPLACEMENT_SETTING && field.type === 'boolean' && field.defaultValue === false
      )
    )
      throw new Error('Replacement requires an opt-in settings switch')
    const locale = localeEvent(pluginId, configs)
    if (locale.type === 'sync') locales.set(pluginId, locale)
  }
  for (const { entries } of slots.values()) entries.sort((a, b) => a.order - b.order || a.sequence - b.sequence)
  return { summary: { plugins, version }, slots, settings, locales, commandOwners, commands: buildIndex(actions) }
}
