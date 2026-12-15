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

import type { CommandTarget } from '@cherrystudio/protocol/domain/command-target'
import type { MenuId, MenuContributionDescriptor, DeclarativeOptionsSchema } from '@cherrystudio/protocol/ui/menu'

import {
  COMMAND_REPLACEMENT_SETTING,
  assertValidPluginId,
  assertValidPluginSettingKey,
  type Disposable,
  type ExecutionProfile,
  DisposableStore,
  toDisposable
} from '../shared'
import { createAtomFactory, type AtomStorage } from './atom'
import {
  defineExtensionPoint,
  type ExtensionPoint,
  ExtensionRegistry,
  type RegisteredExtension
} from './extensionRegistry'

export type { AnyContractRouter, ContractRouterClient }

/**
 * Domain-owned typed Slot Token. Core `/ui` stays agnostic of concrete host
 * surfaces; each domain subpath (e.g. `@cherrystudio/plugin-sdk/ui/agent`)
 * declares and exports its own slot tokens via `defineSlot`.
 */
export interface SlotContributionBase {
  readonly id: string
  readonly order?: number
}

export { defineExtensionPoint, ExtensionRegistry }
export type { AtomOptions, PluginAtom } from './atom'
export type {
  ExtensionPoint,
  RegisteredExtension,
  CommandTarget,
  MenuId,
  MenuContributionDescriptor,
  DeclarativeOptionsSchema
}

export type SlotToken<T extends SlotContributionBase = SlotContributionBase> = ExtensionPoint<T>
export const defineSlot = defineExtensionPoint

export type ViewRenderer<TProps> =
  | { readonly mode: 'schema'; readonly schema: DeclarativeOptionsSchema }
  | { readonly mode: 'component'; readonly component: ComponentType<TProps> }
  | { readonly mode: 'declarative'; readonly entry: string }
  | { readonly mode: 'webview'; readonly entry: string; readonly whenHidden?: 'close' | 'keep' }

export function defineMenu<T extends MenuId>(id: T): T {
  return id
}

export interface UiPluginKeybinding {
  readonly command: string
  readonly key: string
  readonly when?: string
}

export interface PluginContributionBridge {
  isValidatedManifest?(module: UiPluginModule): boolean
  readonly atoms?: AtomStorage
  command(pluginId: string, command: UiPluginCommandDef): Disposable
  menu(pluginId: string, location: MenuId, descriptor: MenuContributionDescriptor): Disposable
  keybinding(pluginId: string, rule: UiPluginKeybinding): Disposable
}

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
  readonly icon?: ComponentType<{ readonly className?: string }>
  readonly searchKeywords?: readonly string[]
  readonly schema?: readonly SettingsFieldSchema[]
  readonly component?: ComponentType<{ readonly pluginId: string }>
}

export interface UiPluginCommandDef {
  readonly id: string
  readonly titleKey: string
  readonly when?: string
  readonly replaces?: string
  readonly activate?: (event: string) => Promise<void>
  readonly run: (target: CommandTarget, args?: unknown) => void | Promise<void>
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
  readonly atom: ReturnType<typeof createAtomFactory>
  contribute<T>(point: ExtensionPoint<T>, contribution: T): Disposable
  readonly menus: { register(location: MenuId, descriptor: MenuContributionDescriptor): Disposable }
  readonly keybindings: { register(rule: UiPluginKeybinding): Disposable }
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
  onDispose(cleanup: () => void): Disposable
}

export interface UiPluginI18nConfig {
  readonly resources?: Readonly<Record<string, PluginI18nBundle>>
  readonly loaders?: Readonly<Record<string, PluginI18nLoader>>
}

export interface UiPluginModule {
  readonly execution: ExecutionProfile
  readonly id: string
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
  private readonly extensions = new ExtensionRegistry(() => this.notify())
  constructor(private readonly bridge?: PluginContributionBridge) {}
  private readonly settingsPages = new Map<string, RegisteredPluginSettingsEntry>()
  private readonly commands = new Map<string, RegisteredPluginCommandEntry>()
  private readonly listeners = new Set<() => void>()
  private readonly i18nListeners = new Set<(event: PluginI18nChangeEvent) => void>()
  private readonly i18nBuckets = new Map<string, PluginI18nBucket>()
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
    if (!builtinModules.has(mod) && !this.bridge?.isValidatedManifest?.(mod)) throw new Error('Unvalidated UI module')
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
      if (options?.enabled !== false) this.enablePlugin(mod.id)
      else this.notify()
    } catch (err) {
      this.registrationStores.delete(mod.id)
      this.modules.delete(mod.id)
      regStore.dispose()
      this.notify()
      throw err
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

    const contribute = <T>(point: ExtensionPoint<T>, contribution: T) => {
      if (store.isDisposed) throw new Error('Plugin has been disabled')
      return store.add(this.extensions.register(pluginId, point, contribution))
    }
    const quotas = new Map<string, number>()
    const reserve = (kind: string, limit: number, register: () => Disposable) => {
      if (store.isDisposed) throw new Error('Plugin has been disabled')
      if ((quotas.get(kind) ?? 0) >= limit) throw new Error(`Exceeded ${kind} quota`)
      const entry = register()
      quotas.set(kind, (quotas.get(kind) ?? 0) + 1)
      return store.addCleanup(() => {
        quotas.set(kind, (quotas.get(kind) ?? 1) - 1)
        entry.dispose()
      })
    }
    const ctx: UiPluginContext = {
      atom: createAtomFactory(pluginId, () => store.isDisposed, this.bridge?.atoms),
      pluginId,
      contribute,
      slots: { register: contribute },
      menus: {
        register: (location, descriptor) => {
          const bridge = this.bridge
          if (!bridge) throw new Error('Menu bridge unavailable')
          return reserve('menu', 160, () => bridge.menu(pluginId, location, descriptor))
        }
      },
      keybindings: {
        register: (rule) => {
          const bridge = this.bridge
          if (!bridge) throw new Error('Keybinding bridge unavailable')
          return reserve('keybinding', 64, () => bridge.keybinding(pluginId, rule))
        }
      },
      settings: {
        register: (contribution) => this.registerSettingsEntry(pluginId, contribution, store)
      },
      commands: {
        register: (command) =>
          reserve('command', 64, () => {
            if (
              command.replaces &&
              !this.getSettingsPage(pluginId)?.contribution.schema?.some(
                (field) =>
                  field.key === COMMAND_REPLACEMENT_SETTING && field.type === 'boolean' && field.defaultValue === false
              )
            )
              throw new Error('Replacement requires an opt-in settings switch')
            if (store.isDisposed) throw new Error('Plugin has been disabled')
            const key = JSON.stringify([pluginId, command.id])
            if (this.commands.has(key)) {
              throw new Error(`Duplicate UI plugin command "${command.id}"`)
            }
            const registration = this.bridge?.command(pluginId, command)
            this.commands.set(key, { pluginId, command })
            this.notify()
            return toDisposable(() => {
              this.commands.delete(key)
              registration?.dispose()
              this.notify()
            })
          })
      },
      i18n: {
        registerResources: (resources) => this.registerI18nResources(pluginId, resources, store, 'setup'),
        registerLoaders: (loaders) => this.registerI18nLoaders(pluginId, loaders, store, 'setup')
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

  isRegistered(pluginId: string): boolean {
    return this.modules.has(pluginId)
  }

  isEnabled(pluginId: string): boolean {
    return this.stores.has(pluginId)
  }

  getSlotEntries<TContribution extends SlotContributionBase>(
    token: SlotToken<TContribution>
  ): readonly RegisteredSlotEntry<TContribution>[] {
    return this.extensions.get(token)
  }

  getExtensions<T>(point: ExtensionPoint<T>): readonly RegisteredExtension<T>[] {
    return this.extensions.get(point)
  }

  getSettingsPages(): readonly RegisteredPluginSettingsEntry[] {
    return [...this.settingsPages.values()]
  }

  getSettingsPage(pluginId: string): RegisteredPluginSettingsEntry | undefined {
    return this.settingsPages.get(pluginId)
  }

  getCommands(): readonly RegisteredPluginCommandEntry[] {
    return [...this.commands.values()]
  }
}

export function useUiPluginRegistrySnapshot(registry: UiPluginRegistry): UiPluginRegistrySnapshot {
  return useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot)
}

export interface PluginHostActions {
  readonly apiVersion: number
  has(action: 'notify' | 'openExternalUrl' | 'saveFile' | 'sendMessage' | 'updateResource'): boolean
  sendMessage(input: { readonly sessionId: string; readonly text: string }): Promise<void>
  updateResource(input: { readonly resourceId: string; readonly value: { readonly name: string } }): Promise<void>
  saveFile(input: { readonly name: string; readonly content: string }): Promise<void>
  notify(input: {
    readonly level: 'info' | 'success' | 'warn' | 'error'
    readonly title: string
    readonly description?: string
  }): void
  openExternalUrl(url: string): Promise<void>
}

export interface PluginUiHostBridge {
  useHostActions(pluginId: string | null): PluginHostActions
  invokeRpc(pluginId: string, path: readonly string[], input: unknown, signal?: AbortSignal): Promise<unknown>
  subscribeEvent<TPayload>(
    pluginId: string,
    event: string,
    listener: (payload: TPayload, scope?: Readonly<Record<string, string>>) => void
  ): () => void
  usePersistCache<T>(pluginId: string, key: string, initialValue: T): readonly [T, (next: T | ((prev: T) => T)) => void]
  useContextKey(key: `plugin.${string}`, value: boolean | number | string | undefined): void
  useTranslation(pluginId: string): { readonly t: (key: string, vars?: Record<string, unknown>) => string }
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

export function useCurrentPluginId(explicitPluginId?: string): string {
  const scoped = use(PluginIdScopeContext)
  if (scoped && explicitPluginId && scoped !== explicitPluginId) throw new Error('Plugin ID does not match scope')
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
  return useRequiredHostBridge().useHostActions(use(PluginIdScopeContext))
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
