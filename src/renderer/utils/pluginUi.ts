import type { ComponentType, ReactNode } from 'react'

import type { Disposable, ExecutionProfile, SettingsFieldSchema, SettingsHostEntry } from '@cherrystudio/plugin-sdk'
import type { PluginApi } from '@cherrystudio/plugin-sdk/api'
import type { CommandTarget } from '@cherrystudio/protocol/domain/command-target'
import type { SlotContributionBase, LaunchpadSlot, SettingsLabels } from '@cherrystudio/protocol/plugin/surfaces'
import type { DeclarativeOptionsSchema, MenuContributionDescriptor, MenuId } from '@cherrystudio/protocol/ui/menu'
import type { ExtensionPoint, ExtensionPolicy } from '@renderer/types/plugin'

export function defineExtensionPoint<T>(id: string, policy: ExtensionPolicy = {}): ExtensionPoint<T> {
  if (
    !id ||
    (policy.maxPerPlugin !== undefined && (!Number.isSafeInteger(policy.maxPerPlugin) || policy.maxPerPlugin < 1))
  ) {
    throw new Error('Invalid extension point or quota')
  }
  return Object.freeze({ id, policy: Object.freeze({ ...policy }) })
}

export type SlotToken<T extends SlotContributionBase = SlotContributionBase> = ExtensionPoint<T>
export const defineSlot = defineExtensionPoint

export type ViewRenderer<TProps> =
  | { readonly mode: 'schema'; readonly schema: DeclarativeOptionsSchema }
  | { readonly mode: 'component'; readonly component: ComponentType<TProps> }
  | { readonly mode: 'declarative'; readonly entry: string }
  | { readonly mode: 'webview'; readonly entry: string; readonly whenHidden?: 'close' | 'keep' }

export interface UiPluginKeybinding {
  readonly command: string
  readonly key: string
  readonly when?: string
}

export interface UiCommandSet {
  readonly commands: readonly UiPluginCommandDef[]
  readonly menus?: readonly { location: MenuId; descriptor: MenuContributionDescriptor }[]
  readonly keybindings?: readonly UiPluginKeybinding[]
}

export interface PluginIconProps {
  readonly className?: string
  readonly size?: number
  readonly strokeWidth?: number
}

export type PluginIconComponent = ComponentType<PluginIconProps>
export type PluginSvgIcon = string

export interface PluginIconDescriptor {
  readonly icon?: PluginIconComponent
  readonly svgIcon?: PluginSvgIcon
}

/**
 * Resolves a plugin SVG icon value (inline `<svg>...</svg>` markup, SVG data URL,
 * relative bundle asset path, or local dev-server URL) into a safe image `src`,
 * rejecting empty strings and untrusted/executable schemes.
 */
export function resolvePluginSvgIconSrc(svgIcon: string): string | null {
  const trimmed = svgIcon.trim()
  if (!trimmed) return null
  if (/^(?:<\?xml[\s\S]*?\?>\s*)?<svg\b[\s\S]*<\/svg>$/i.test(trimmed)) {
    const markup = trimmed.replace(/^<\?xml[\s\S]*?\?>\s*/i, '')
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`
  }
  if (/^data:image\/svg\+xml(?:;|,)/i.test(trimmed)) return trimmed
  if (/^(?:\.\.?\/|\/(?!\/))/.test(trimmed)) return trimmed
  if (/^(?:blob:|http:\/\/localhost:|http:\/\/127\.0\.0\.1:)/i.test(trimmed)) return trimmed
  return null
}

/** Most entries open a page. A plugin that ships with Cherry may act on the click instead. */
export type AppLaunchpadPageSlotContributionBase = LaunchpadSlot &
  (
    | { readonly component: ComponentType; readonly run?: undefined; readonly useRunning?: undefined }
    | {
        readonly component?: undefined
        readonly run: () => void
        /** A hook. While it returns true, the icon carries the light of an open mini app. */
        readonly useRunning?: () => boolean
      }
  )

export type AppLaunchpadPageSlotContribution =
  | (AppLaunchpadPageSlotContributionBase & {
      readonly icon: PluginIconComponent
      readonly svgIcon?: PluginSvgIcon
    })
  | (AppLaunchpadPageSlotContributionBase & {
      readonly icon?: PluginIconComponent
      readonly svgIcon: PluginSvgIcon
    })

/**
 * Host-owned slot allowing UI plugins to expose top-level application pages
 * in Launchpad (and user-pinnable sidebar shortcuts) without coupling core
 * navigation or routes to plugins.
 */
export const appLaunchpadPageSlot = defineSlot<AppLaunchpadPageSlotContribution>('app.launchpad.page')

export interface PluginSettingsComponentProps {
  readonly pluginId: string
  readonly enabled?: boolean
  readonly settingsRevision?: number
}

export interface PluginSettingsTopic {
  readonly id: string
  readonly titleKey: string
  readonly icon: PluginIconComponent
  /** Fills the topic's page above its schema entries. Only code that ships with Cherry Studio can set it. */
  readonly component?: ComponentType<PluginSettingsComponentProps>
}

/** What a topic is currently set to, and why it needs attention. */
export interface PluginTopicValue {
  readonly label?: string
  readonly attention?: string
}

export type PluginTopicValues = Readonly<Record<string, PluginTopicValue>>

export interface PluginTopicValuesProps {
  readonly children: (values: PluginTopicValues) => ReactNode
}

export interface PluginSettingsContribution extends SettingsLabels {
  readonly icon?: PluginIconComponent
  readonly svgIcon?: PluginSvgIcon
  readonly searchKeywords?: readonly string[]
  readonly schema?: readonly (SettingsFieldSchema | SettingsHostEntry)[]
  /** Only an official package can declare topics. Each one is a page of its own. */
  readonly topics?: readonly PluginSettingsTopic[]
  /** Computes the values of the topics in the renderer. Without it they are read from the package. */
  readonly topicValues?: ComponentType<PluginTopicValuesProps>
  /** `false` leaves out the Permissions page of a plugin that has nothing to show on it. */
  readonly permissionsPage?: boolean
  readonly component?: ComponentType<PluginSettingsComponentProps>
  readonly componentPlacement?: 'top' | 'bottom'
  /** Section title the host renders above `component`, so it aligns with schema section titles. */
  readonly componentTitleKey?: string
}

export interface UiPluginCommandDef {
  readonly id: string
  readonly titleKey: string
  readonly when?: string
  readonly replaces?: string
  readonly activate?: (event: string) => Promise<void>
  readonly run: (target: CommandTarget, args?: unknown, signal?: AbortSignal) => void | Promise<void>
}

/** Flat key-to-string translation dictionary matching Cherry Studio's `keySeparator: false` convention. */
export type PluginI18nBundle = Readonly<Record<string, string>>

export type PluginI18nLoader = () => Promise<PluginI18nBundle | { readonly default: PluginI18nBundle }>

const BASE_LOCALE_DEFAULTS: Readonly<Record<string, string>> = {
  en: 'en-US',
  zh: 'zh-CN',
  'zh-hans': 'zh-CN',
  'zh-hant': 'zh-TW',
  cs: 'cs-CZ',
  de: 'de-DE',
  el: 'el-GR',
  es: 'es-ES',
  fr: 'fr-FR',
  it: 'it-IT',
  ja: 'ja-JP',
  ko: 'ko-KR',
  pl: 'pl-PL',
  pt: 'pt-PT',
  ro: 'ro-RO',
  ru: 'ru-RU',
  th: 'th-TH',
  tr: 'tr-TR',
  vi: 'vi-VN'
}

/**
 * Normalize locale keys (`zh-cn`, `zh_CN`, `zh`, `en-us`) to canonical BCP 47
 * casing (`zh-CN`, `en-US`) used by Cherry Studio under `load: 'currentOnly'`.
 */
export function normalizePluginLocale(locale: string): string {
  const normalized = locale.trim().replace(/_/g, '-').toLowerCase()
  const mapped = Object.hasOwn(BASE_LOCALE_DEFAULTS, normalized) ? BASE_LOCALE_DEFAULTS[normalized] : undefined
  if (mapped) return mapped
  const [lang, region, ...rest] = normalized.split('-')
  if (!region) return lang
  return [lang, region.toUpperCase(), ...rest].join('-')
}

export function getPluginI18nNamespace(pluginId: string): string {
  return `plugin:${pluginId}`
}

export interface UiPluginContext {
  readonly api: PluginApi
  contribute<T>(point: ExtensionPoint<T>, contribution: T): Disposable
  readonly pluginId: string
  readonly slots: {
    register<TContribution extends SlotContributionBase>(
      token: SlotToken<TContribution>,
      contribution: TContribution
    ): Disposable
  }
  readonly settings: {
    register(contribution: PluginSettingsContribution): Disposable
  }
  readonly commands: {
    register(def: UiPluginCommandDef): Disposable
    registerAll(batch: UiCommandSet): Disposable
  }
  readonly i18n: {
    registerResources(resources: Readonly<Record<string, PluginI18nBundle>>): Disposable
    registerLoaders(loaders: Readonly<Record<string, PluginI18nLoader>>): Disposable
  }
  onCacheCleared(listener: (scope: 'cache' | 'data') => void): Disposable
  onDispose(cleanup: () => void): Disposable
}

export interface UiPluginI18nConfig {
  readonly resources?: Readonly<Record<string, PluginI18nBundle>>
  readonly loaders?: Readonly<Record<string, PluginI18nLoader>>
}

export interface UiPluginModule {
  readonly execution: ExecutionProfile
  readonly id: string
  readonly icon?: PluginIconComponent
  readonly svgIcon?: PluginSvgIcon
  readonly i18n?: UiPluginI18nConfig
  readonly settings?: PluginSettingsContribution
  setup(ctx: UiPluginContext): void
}

const builtinModules = new WeakSet<UiPluginModule>()

/** Code-defined modules are restricted to the built-in bootstrap. Packages enter via the manifest loader. */
export function defineUiPlugin(
  mod: Omit<UiPluginModule, 'execution'> & { execution?: ExecutionProfile }
): UiPluginModule {
  if (mod.execution !== undefined && mod.execution !== 'trusted-worker')
    throw new Error('Only built-in code may define UI setup')
  const builtin = Object.freeze({ ...mod, execution: 'trusted-worker' as const })
  builtinModules.add(builtin)
  return builtin
}

export function isDefinedUiPlugin(mod: UiPluginModule): boolean {
  return builtinModules.has(mod)
}
