import { type ClientLink, type ClientOptions, createORPCClient } from '@orpc/client'
import type { AnyContractRouter, ContractRouterClient } from '@orpc/contract'
import {
  type ComponentType,
  createContext,
  createElement,
  type ReactNode,
  use,
  useEffect,
  useMemo,
  useSyncExternalStore
} from 'react'

import type {
  DiffAnnotationSide,
  DiffFileHunk,
  DiffLineAnnotation,
  DiffLineRange,
  DiffViewSource
} from '@cherrystudio/protocol/ui/diff'

import {
  assertValidPluginId,
  assertValidPluginSettingKey,
  type Disposable,
  DisposableStore,
  toDisposable
} from '../shared'

export type {
  AnyContractRouter,
  ContractRouterClient,
  DiffAnnotationSide,
  DiffFileHunk,
  DiffLineAnnotation,
  DiffLineRange,
  DiffViewSource
}

/**
 * Domain-owned typed Slot Token. Core `/ui` stays agnostic of concrete host
 * surfaces; each domain subpath (e.g. `@cherrystudio/plugin-sdk/ui/agent`)
 * declares and exports its own slot tokens via `defineSlot`.
 */
export interface SlotContributionBase {
  readonly id: string
  readonly order?: number
}

export interface SlotToken<TContribution extends SlotContributionBase = SlotContributionBase> {
  readonly id: string
  readonly __contribution?: TContribution
}

export function defineSlot<TContribution extends SlotContributionBase>(id: string): SlotToken<TContribution> {
  return { id }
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

export interface AppLaunchpadPageSlotContributionBase extends SlotContributionBase {
  readonly titleKey: string
  readonly component: ComponentType
}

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

export interface SettingsFieldSchema {
  readonly key: string
  readonly type: 'boolean' | 'string' | 'number' | 'select'
  readonly labelKey: string
  readonly descriptionKey?: string
  readonly placeholderKey?: string
  readonly defaultValue: unknown
  readonly options?: readonly { readonly value: string; readonly labelKey: string }[]
}

export interface PluginSettingsContribution {
  readonly titleKey: string
  readonly descriptionKey?: string
  readonly icon?: PluginIconComponent
  readonly svgIcon?: PluginSvgIcon
  readonly searchKeywords?: readonly string[]
  readonly schema?: readonly SettingsFieldSchema[]
  readonly component?: ComponentType<{ readonly pluginId: string }>
}

export interface UiPluginCommandDef {
  readonly id: string
  readonly titleKey: string
  readonly when?: string
  readonly run: () => void | Promise<void>
}

/** Flat key-to-string translation dictionary matching Cherry Studio's `keySeparator: false` convention. */
export type PluginI18nBundle = Readonly<Record<string, string>>

export type PluginI18nLoader = () => Promise<PluginI18nBundle | { readonly default: PluginI18nBundle }>

export type PluginI18nChangeEvent =
  | {
      readonly type: 'sync'
      readonly pluginId: string
      readonly resources: Readonly<Record<string, PluginI18nBundle>>
      readonly loaders: Readonly<Record<string, PluginI18nLoader>>
    }
  | { readonly type: 'dispose'; readonly pluginId: string }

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
  const mapped = BASE_LOCALE_DEFAULTS[normalized]
  if (mapped) return mapped
  const [lang, region, ...rest] = normalized.split('-')
  if (!region) return lang
  return [lang, region.toUpperCase(), ...rest].join('-')
}

export function getPluginI18nNamespace(pluginId: string): string {
  return `plugin:${pluginId}`
}

export function getPluginContextKey(pluginId: string, key: string): `plugin.${string}` {
  return `plugin.${pluginId}.${key}`
}

export interface UiPluginContext {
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
  readonly id: string
  readonly icon?: PluginIconComponent
  readonly svgIcon?: PluginSvgIcon
  readonly i18n?: UiPluginI18nConfig
  readonly settings?: PluginSettingsContribution
  setup(ctx: UiPluginContext): void
}

export function defineUiPlugin(mod: UiPluginModule): UiPluginModule {
  return mod
}

export interface RegisteredSlotEntry<TContribution extends SlotContributionBase = SlotContributionBase> {
  readonly pluginId: string
  readonly contribution: TContribution
}

export interface RegisteredPluginSettingsEntry {
  readonly pluginId: string
  readonly contribution: PluginSettingsContribution
}

export interface RegisteredPluginCommandEntry {
  readonly pluginId: string
  readonly command: UiPluginCommandDef
}

export interface UiPluginRegistrySnapshot {
  readonly version: number
  readonly plugins: readonly { readonly id: string; readonly enabled: boolean }[]
}

interface PluginI18nBucket {
  readonly staticResources: Array<{ readonly data: Record<string, PluginI18nBundle> }>
  readonly staticLoaders: Array<{ readonly data: Record<string, PluginI18nLoader> }>
  readonly setupResources: Array<{ readonly data: Record<string, PluginI18nBundle> }>
  readonly setupLoaders: Array<{ readonly data: Record<string, PluginI18nLoader> }>
}

/**
 * Renderer-side registry owning UI plugin slots, settings pages, commands,
 * i18n registrations, and per-plugin `DisposableStore` lifetimes.
 */
export class UiPluginRegistry {
  private readonly modules = new Map<string, UiPluginModule>()
  private readonly registrationStores = new Map<string, DisposableStore>()
  private readonly stores = new Map<string, DisposableStore>()
  private readonly slots = new Map<string, RegisteredSlotEntry[]>()
  private readonly settingsPages = new Map<string, RegisteredPluginSettingsEntry>()
  private readonly commands = new Map<string, RegisteredPluginCommandEntry>()
  private readonly listeners = new Set<() => void>()
  private readonly i18nListeners = new Set<(event: PluginI18nChangeEvent) => void>()
  private readonly i18nBuckets = new Map<string, PluginI18nBucket>()
  private readonly cacheClearListeners = new Map<string, Set<(scope: 'cache' | 'data') => void>>()
  private version = 0
  private cachedSnapshot: UiPluginRegistrySnapshot = { version: 0, plugins: [] }

  private notify(): void {
    this.version += 1
    this.cachedSnapshot = {
      version: this.version,
      plugins: [...this.modules.keys()].map((id) => ({ id, enabled: this.stores.has(id) }))
    }
    for (const listener of this.listeners) listener()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): UiPluginRegistrySnapshot => {
    return this.cachedSnapshot
  }

  private getOrCreateI18nBucket(pluginId: string): PluginI18nBucket {
    let bucket = this.i18nBuckets.get(pluginId)
    if (!bucket) {
      bucket = {
        staticResources: [],
        staticLoaders: [],
        setupResources: [],
        setupLoaders: []
      }
      this.i18nBuckets.set(pluginId, bucket)
    }
    return bucket
  }

  private computeEffectiveI18n(bucket: PluginI18nBucket): {
    readonly resources: Readonly<Record<string, PluginI18nBundle>>
    readonly loaders: Readonly<Record<string, PluginI18nLoader>>
  } {
    const resources: Record<string, Record<string, string>> = {}
    for (const entry of [...bucket.staticResources, ...bucket.setupResources]) {
      for (const [locale, bundle] of Object.entries(entry.data)) {
        resources[locale] = { ...resources[locale], ...bundle }
      }
    }
    const loaders: Record<string, PluginI18nLoader> = {}
    for (const entry of [...bucket.staticLoaders, ...bucket.setupLoaders]) {
      Object.assign(loaders, entry.data)
    }
    return { resources, loaders }
  }

  private syncPluginI18n(pluginId: string): void {
    const bucket = this.i18nBuckets.get(pluginId)
    if (!bucket) {
      this.emitI18nEvent({ type: 'dispose', pluginId })
      return
    }
    const { resources, loaders } = this.computeEffectiveI18n(bucket)
    if (Object.keys(resources).length === 0 && Object.keys(loaders).length === 0) {
      if (
        bucket.staticResources.length === 0 &&
        bucket.staticLoaders.length === 0 &&
        bucket.setupResources.length === 0 &&
        bucket.setupLoaders.length === 0
      ) {
        this.i18nBuckets.delete(pluginId)
      }
      this.emitI18nEvent({ type: 'dispose', pluginId })
      return
    }
    this.emitI18nEvent({ type: 'sync', pluginId, resources, loaders })
  }

  onI18nChange(listener: (event: PluginI18nChangeEvent) => void): Disposable {
    this.i18nListeners.add(listener)
    for (const [pluginId, bucket] of this.i18nBuckets.entries()) {
      const { resources, loaders } = this.computeEffectiveI18n(bucket)
      if (Object.keys(resources).length > 0 || Object.keys(loaders).length > 0) {
        listener({ type: 'sync', pluginId, resources, loaders })
      }
    }
    return toDisposable(() => {
      this.i18nListeners.delete(listener)
    })
  }

  private emitI18nEvent(event: PluginI18nChangeEvent): void {
    for (const listener of this.i18nListeners) listener(event)
  }

  private registerSettingsEntry(
    pluginId: string,
    contribution: PluginSettingsContribution,
    store: DisposableStore
  ): Disposable {
    if (this.settingsPages.has(pluginId)) {
      throw new Error(`Plugin "${pluginId}" already registered a settings page`)
    }
    for (const field of contribution.schema ?? []) {
      assertValidPluginSettingKey(field.key)
    }
    const entry: RegisteredPluginSettingsEntry = { pluginId, contribution }
    this.settingsPages.set(pluginId, entry)
    this.notify()
    return store.addCleanup(() => {
      if (this.settingsPages.get(pluginId) === entry) {
        this.settingsPages.delete(pluginId)
        this.notify()
      }
    })
  }

  private registerI18nResources(
    pluginId: string,
    resources: Readonly<Record<string, PluginI18nBundle>>,
    store: DisposableStore,
    tier: 'static' | 'setup'
  ): Disposable {
    const normalized: Record<string, PluginI18nBundle> = {}
    for (const [lng, bundle] of Object.entries(resources)) {
      normalized[normalizePluginLocale(lng)] = bundle
    }
    const bucket = this.getOrCreateI18nBucket(pluginId)
    const targetList = tier === 'static' ? bucket.staticResources : bucket.setupResources
    const entry = { data: normalized }
    targetList.push(entry)
    this.syncPluginI18n(pluginId)
    return store.addCleanup(() => {
      const index = targetList.indexOf(entry)
      if (index < 0) return
      targetList.splice(index, 1)
      this.syncPluginI18n(pluginId)
    })
  }

  private registerI18nLoaders(
    pluginId: string,
    loaders: Readonly<Record<string, PluginI18nLoader>>,
    store: DisposableStore,
    tier: 'static' | 'setup'
  ): Disposable {
    const normalized: Record<string, PluginI18nLoader> = {}
    for (const [lng, loader] of Object.entries(loaders)) {
      normalized[normalizePluginLocale(lng)] = loader
    }
    const bucket = this.getOrCreateI18nBucket(pluginId)
    const targetList = tier === 'static' ? bucket.staticLoaders : bucket.setupLoaders
    const entry = { data: normalized }
    targetList.push(entry)
    this.syncPluginI18n(pluginId)
    return store.addCleanup(() => {
      const index = targetList.indexOf(entry)
      if (index < 0) return
      targetList.splice(index, 1)
      this.syncPluginI18n(pluginId)
    })
  }

  registerPlugin(mod: UiPluginModule, options?: { enabled?: boolean }): Disposable {
    assertValidPluginId(mod.id)
    if (this.modules.has(mod.id)) {
      throw new Error(`UI plugin "${mod.id}" is already registered`)
    }
    const regStore = new DisposableStore()
    this.modules.set(mod.id, mod)
    this.registrationStores.set(mod.id, regStore)
    try {
      if (mod.i18n?.resources) this.registerI18nResources(mod.id, mod.i18n.resources, regStore, 'static')
      if (mod.i18n?.loaders) this.registerI18nLoaders(mod.id, mod.i18n.loaders, regStore, 'static')
      if (mod.settings) this.registerSettingsEntry(mod.id, mod.settings, regStore)
    } catch (err) {
      this.registrationStores.delete(mod.id)
      this.modules.delete(mod.id)
      regStore.dispose()
      this.notify()
      throw err
    }
    if (options?.enabled !== false) {
      this.enablePlugin(mod.id)
    } else {
      this.notify()
    }
    return toDisposable(() => {
      this.disablePlugin(mod.id)
      this.registrationStores.delete(mod.id)
      regStore.dispose()
      this.modules.delete(mod.id)
      this.notify()
    })
  }

  enablePlugin(pluginId: string): void {
    const mod = this.modules.get(pluginId)
    if (!mod || this.stores.has(pluginId)) return
    const store = new DisposableStore()
    this.stores.set(pluginId, store)

    const ctx: UiPluginContext = {
      pluginId,
      slots: {
        register: <TContribution extends SlotContributionBase>(
          token: SlotToken<TContribution>,
          contribution: TContribution
        ) => {
          const list = this.slots.get(token.id) ?? []
          if (list.some((item) => item.contribution.id === contribution.id)) {
            throw new Error(`Duplicate slot contribution "${contribution.id}" for slot "${token.id}"`)
          }
          const entry: RegisteredSlotEntry<TContribution> = { pluginId, contribution }
          list.push(entry)
          list.sort((a, b) => (a.contribution.order ?? 100) - (b.contribution.order ?? 100))
          this.slots.set(token.id, list)
          this.notify()
          return store.addCleanup(() => {
            const current = this.slots.get(token.id)
            if (!current) return
            this.slots.set(
              token.id,
              current.filter((item) => item !== entry)
            )
            this.notify()
          })
        }
      },
      settings: {
        register: (contribution) => this.registerSettingsEntry(pluginId, contribution, store)
      },
      commands: {
        register: (command) => {
          if (this.commands.has(command.id)) {
            throw new Error(`Duplicate UI plugin command "${command.id}"`)
          }
          this.commands.set(command.id, { pluginId, command })
          this.notify()
          return store.addCleanup(() => {
            this.commands.delete(command.id)
            this.notify()
          })
        }
      },
      i18n: {
        registerResources: (resources) => this.registerI18nResources(pluginId, resources, store, 'setup'),
        registerLoaders: (loaders) => this.registerI18nLoaders(pluginId, loaders, store, 'setup')
      },
      onCacheCleared: (listener) => {
        let listenersForPlugin = this.cacheClearListeners.get(pluginId)
        if (!listenersForPlugin) {
          listenersForPlugin = new Set()
          this.cacheClearListeners.set(pluginId, listenersForPlugin)
        }
        listenersForPlugin.add(listener)
        return store.addCleanup(() => {
          listenersForPlugin.delete(listener)
          if (listenersForPlugin.size === 0 && this.cacheClearListeners.get(pluginId) === listenersForPlugin) {
            this.cacheClearListeners.delete(pluginId)
          }
        })
      },
      onDispose: (cleanup) => store.addCleanup(cleanup)
    }

    try {
      mod.setup(ctx)
      this.notify()
    } catch (err) {
      this.stores.delete(pluginId)
      store.dispose()
      this.notify()
      throw err
    }
  }

  disablePlugin(pluginId: string): void {
    const store = this.stores.get(pluginId)
    if (!store) return
    this.stores.delete(pluginId)
    store.dispose()
    this.notify()
  }

  isEnabled(pluginId: string): boolean {
    return this.stores.has(pluginId)
  }

  notifyStorageCleared(pluginId: string, scope: 'cache' | 'data' = 'cache'): void {
    const listenersForPlugin = this.cacheClearListeners.get(pluginId)
    if (!listenersForPlugin) return
    for (const listener of [...listenersForPlugin]) {
      try {
        listener(scope)
      } catch {
        // Isolate listener failures so one subscriber cannot block other cleanup handlers.
      }
    }
  }

  getSlotEntries<TContribution extends SlotContributionBase>(
    token: SlotToken<TContribution>
  ): readonly RegisteredSlotEntry<TContribution>[] {
    return (this.slots.get(token.id) ?? []) as unknown as readonly RegisteredSlotEntry<TContribution>[]
  }

  getSettingsPages(): readonly RegisteredPluginSettingsEntry[] {
    return [...this.settingsPages.values()]
  }

  getSettingsPage(pluginId: string): RegisteredPluginSettingsEntry | undefined {
    return this.settingsPages.get(pluginId)
  }

  getPluginIcon(pluginId: string): PluginIconDescriptor | undefined {
    const mod = this.modules.get(pluginId)
    const settings = this.settingsPages.get(pluginId)?.contribution
    const icon = mod?.icon ?? settings?.icon
    const svgIcon = mod?.svgIcon ?? settings?.svgIcon
    if (!icon && !svgIcon) return undefined
    return {
      ...(icon ? { icon } : {}),
      ...(svgIcon ? { svgIcon } : {})
    }
  }

  getCommands(): readonly RegisteredPluginCommandEntry[] {
    return [...this.commands.values()]
  }
}

export function useUiPluginRegistrySnapshot(registry: UiPluginRegistry): UiPluginRegistrySnapshot {
  return useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot)
}

export interface PluginHostActions {
  notify(input: {
    readonly level: 'info' | 'success' | 'warn' | 'error'
    readonly title: string
    readonly description?: string
  }): void
  openExternalUrl(url: string): Promise<void>
}

export interface PluginDiffViewProps<TAnnotation = unknown> {
  readonly source: DiffViewSource
  readonly diffStyle?: 'unified' | 'split'
  readonly overflow?: 'scroll' | 'wrap'
  readonly diffIndicators?: 'classic' | 'bars' | 'none'
  readonly lineDiffType?: 'word-alt' | 'word' | 'char' | 'none'
  readonly disableFileHeader?: boolean
  readonly disableLineNumbers?: boolean
  readonly hunkSeparators?: 'simple' | 'metadata' | 'line-info' | 'line-info-basic'
  readonly enableLineSelection?: boolean
  readonly lineAnnotations?: readonly DiffLineAnnotation<TAnnotation>[]
  readonly renderAnnotation?: (annotation: DiffLineAnnotation<TAnnotation>) => ReactNode
  readonly onGutterAction?: (range: DiffLineRange) => void
  readonly emptyMessage?: string
  readonly className?: string
  readonly fontSize?: number
  readonly lineHeight?: number
}

export interface PluginUiHostBridge {
  useHostActions(): PluginHostActions
  invokeRpc(pluginId: string, path: readonly string[], input: unknown, signal?: AbortSignal): Promise<unknown>
  subscribeEvent<TPayload>(
    pluginId: string,
    event: string,
    listener: (payload: TPayload, scope?: Readonly<Record<string, string>>) => void
  ): () => void
  usePersistCache<T>(pluginId: string, key: string, initialValue: T): readonly [T, (next: T | ((prev: T) => T)) => void]
  useContextKey(key: `plugin.${string}`, value: boolean | number | string | undefined): void
  useTranslation(pluginId: string): { readonly t: (key: string, vars?: Record<string, unknown>) => string }
  readonly DiffViewComponent?: ComponentType<PluginDiffViewProps<unknown>>
}

const PluginUiHostContext = createContext<PluginUiHostBridge | null>(null)
const PluginIdScopeContext = createContext<string | null>(null)

export function PluginUiHostProvider({
  bridge,
  children
}: {
  readonly bridge: PluginUiHostBridge
  readonly children: ReactNode
}): ReactNode {
  return createElement(PluginUiHostContext, { value: bridge }, children)
}

export function PluginScopeProvider({
  pluginId,
  children
}: {
  readonly pluginId: string
  readonly children: ReactNode
}): ReactNode {
  return createElement(PluginIdScopeContext, { value: pluginId }, children)
}

function useRequiredHostBridge(): PluginUiHostBridge {
  const bridge = use(PluginUiHostContext)
  if (!bridge) {
    throw new Error('Plugin UI hooks must run inside <PluginUiHostProvider>')
  }
  return bridge
}

export function useOptionalPluginUiHostBridge(): PluginUiHostBridge | null {
  return use(PluginUiHostContext)
}

export function useCurrentPluginId(explicitPluginId?: string): string {
  const scoped = use(PluginIdScopeContext)
  const resolved = explicitPluginId ?? scoped
  if (!resolved) {
    throw new Error('Plugin ID could not be resolved; wrap plugin UI in <PluginScopeProvider> or pass pluginId')
  }
  return resolved
}

export function createPluginRpcClient<TContract extends AnyContractRouter>(
  pluginId: string,
  invokeRpc: PluginUiHostBridge['invokeRpc']
): ContractRouterClient<TContract> {
  const link: ClientLink<Record<string, never>> = {
    call: (path: readonly string[], input: unknown, options: ClientOptions<Record<string, never>>) =>
      invokeRpc(pluginId, path, input, options.signal)
  }
  return createORPCClient<ContractRouterClient<TContract>>(link)
}

export function useHostActions(): PluginHostActions {
  return useRequiredHostBridge().useHostActions()
}

export function usePluginRpcClient<TContract extends AnyContractRouter>(
  explicitPluginId?: string
): ContractRouterClient<TContract> {
  const bridge = useRequiredHostBridge()
  const pluginId = useCurrentPluginId(explicitPluginId)
  return useMemo(() => createPluginRpcClient<TContract>(pluginId, bridge.invokeRpc), [bridge.invokeRpc, pluginId])
}

export function usePluginEvent<TPayload = unknown>(
  event: string,
  handler: (payload: TPayload, scope?: Readonly<Record<string, string>>) => void,
  explicitPluginId?: string
): void {
  const bridge = useRequiredHostBridge()
  const pluginId = useCurrentPluginId(explicitPluginId)
  useEffect(() => bridge.subscribeEvent<TPayload>(pluginId, event, handler), [bridge, event, handler, pluginId])
}

export function usePersistCache<T>(
  key: string,
  initialValue: T,
  explicitPluginId?: string
): readonly [T, (next: T | ((prev: T) => T)) => void] {
  const bridge = useRequiredHostBridge()
  const pluginId = useCurrentPluginId(explicitPluginId)
  return bridge.usePersistCache(pluginId, key, initialValue)
}

export function usePluginContextKey(
  key: string,
  value: boolean | number | string | undefined,
  explicitPluginId?: string
): void {
  const bridge = useRequiredHostBridge()
  const pluginId = useCurrentPluginId(explicitPluginId)
  bridge.useContextKey(getPluginContextKey(pluginId, key), value)
}

export function usePluginTranslation(explicitPluginId?: string): {
  readonly t: (key: string, vars?: Record<string, unknown>) => string
} {
  const bridge = useRequiredHostBridge()
  const pluginId = useCurrentPluginId(explicitPluginId)
  return bridge.useTranslation(pluginId)
}

export function PluginDiffView<TAnnotation = unknown>(props: PluginDiffViewProps<TAnnotation>): ReactNode {
  const bridge = useRequiredHostBridge()
  const DiffView = bridge.DiffViewComponent
  if (!DiffView) return null
  return createElement(DiffView, props as PluginDiffViewProps<unknown>)
}
