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

import { type Disposable, DisposableStore, toDisposable } from '../shared'

export type { AnyContractRouter, ContractRouterClient }

export interface SessionScope {
  readonly sessionId: string
  readonly workspaceId: string | null
  readonly workspacePath: string | null
  readonly isStreaming: boolean
}

export interface RightPanelSlotResolvedInstance {
  readonly instanceKey: string
  readonly title: ReactNode
  readonly readiness: 'ready' | 'pending' | 'unavailable'
  readonly headerMode?: 'shell' | 'content'
  readonly canMaximize?: boolean
}

export interface RightPanelSlotContribution {
  readonly id: string
  readonly order?: number
  readonly widthPreset?: 'inspector' | 'wide' | 'editor'
  readonly resolve: (scope: SessionScope) => RightPanelSlotResolvedInstance | null
  readonly component: ComponentType<{
    readonly active: boolean
    readonly panelId: string
    readonly scope: SessionScope
  }>
}

export interface ListSlotContribution {
  readonly id: string
  readonly order?: number
  readonly when?: string
  readonly component: ComponentType<{ readonly scope: SessionScope }>
}

export interface SessionCreateOptionContribution<TOption = Record<string, unknown>> {
  readonly id: string
  readonly order?: number
  readonly isApplicable: (workspacePath: string) => boolean
  readonly component: ComponentType<{
    readonly workspacePath: string
    readonly value: TOption | undefined
    readonly onChange: (next: TOption | undefined) => void
  }>
}

export interface SettingsFieldSchema {
  readonly key: string
  readonly type: 'boolean' | 'string' | 'number' | 'select'
  readonly labelKey: string
  readonly descriptionKey?: string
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

export interface UiSlotMap {
  'agent.rightPanel': RightPanelSlotContribution
  'agent.session.header': ListSlotContribution
  'agent.session.sidebarBadge': ListSlotContribution
  'agent.session.createOptions': SessionCreateOptionContribution
}

export type UiSlotId = keyof UiSlotMap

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
      readonly type: 'resources'
      readonly pluginId: string
      readonly resources: Readonly<Record<string, PluginI18nBundle>>
    }
  | {
      readonly type: 'loaders'
      readonly pluginId: string
      readonly loaders: Readonly<Record<string, PluginI18nLoader>>
    }
  | { readonly type: 'dispose'; readonly pluginId: string }

const CANONICAL_LOCALE_BY_KEY: Readonly<Record<string, string>> = {
  en: 'en-US',
  'en-us': 'en-US',
  zh: 'zh-CN',
  'zh-cn': 'zh-CN',
  'zh-hans': 'zh-CN',
  'zh-tw': 'zh-TW',
  'zh-hant': 'zh-TW',
  cs: 'cs-CZ',
  'cs-cz': 'cs-CZ',
  de: 'de-DE',
  'de-de': 'de-DE',
  el: 'el-GR',
  'el-gr': 'el-GR',
  es: 'es-ES',
  'es-es': 'es-ES',
  fr: 'fr-FR',
  'fr-fr': 'fr-FR',
  it: 'it-IT',
  'it-it': 'it-IT',
  ja: 'ja-JP',
  'ja-jp': 'ja-JP',
  ko: 'ko-KR',
  'ko-kr': 'ko-KR',
  pl: 'pl-PL',
  'pl-pl': 'pl-PL',
  pt: 'pt-PT',
  'pt-pt': 'pt-PT',
  ro: 'ro-RO',
  'ro-ro': 'ro-RO',
  ru: 'ru-RU',
  'ru-ru': 'ru-RU',
  th: 'th-TH',
  'th-th': 'th-TH',
  tr: 'tr-TR',
  'tr-tr': 'tr-TR',
  vi: 'vi-VN',
  'vi-vn': 'vi-VN'
}

/**
 * Normalize locale keys (`zh-cn`, `zh_CN`, `zh`, `en-us`) to Cherry Studio's
 * canonical BCP 47 casing (`zh-CN`, `en-US`) used under `load: 'currentOnly'`.
 */
export function normalizePluginLocale(locale: string): string {
  const normalized = locale.trim().replace(/_/g, '-').toLowerCase()
  const exact = CANONICAL_LOCALE_BY_KEY[normalized]
  if (exact) return exact
  const base = normalized.split('-')[0]
  if (base && CANONICAL_LOCALE_BY_KEY[base]) return CANONICAL_LOCALE_BY_KEY[base]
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
    register<K extends UiSlotId>(slotId: K, contribution: UiSlotMap[K]): Disposable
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

export interface UiPluginModule {
  readonly id: string
  setup(ctx: UiPluginContext): void
}

export function defineUiPlugin(mod: UiPluginModule): UiPluginModule {
  return mod
}

export interface RegisteredSlotEntry<K extends UiSlotId = UiSlotId> {
  readonly pluginId: string
  readonly contribution: UiSlotMap[K]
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

/**
 * Renderer-side registry owning UI plugin slots, settings pages, commands, and
 * per-plugin `DisposableStore` lifetimes.
 */
export class UiPluginRegistry {
  private readonly modules = new Map<string, UiPluginModule>()
  private readonly stores = new Map<string, DisposableStore>()
  private readonly slots = new Map<UiSlotId, RegisteredSlotEntry[]>()
  private readonly settingsPages = new Map<string, RegisteredPluginSettingsEntry>()
  private readonly commands = new Map<string, RegisteredPluginCommandEntry>()
  private readonly listeners = new Set<() => void>()
  private readonly i18nListeners = new Set<(event: PluginI18nChangeEvent) => void>()
  private readonly i18nResources = new Map<string, Record<string, PluginI18nBundle>>()
  private readonly i18nLoaders = new Map<string, Record<string, PluginI18nLoader>>()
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

  onI18nChange(listener: (event: PluginI18nChangeEvent) => void): Disposable {
    this.i18nListeners.add(listener)
    for (const [pluginId, resources] of this.i18nResources.entries()) {
      listener({ type: 'resources', pluginId, resources })
    }
    for (const [pluginId, loaders] of this.i18nLoaders.entries()) {
      listener({ type: 'loaders', pluginId, loaders })
    }
    return toDisposable(() => {
      this.i18nListeners.delete(listener)
    })
  }

  private emitI18nEvent(event: PluginI18nChangeEvent): void {
    for (const listener of this.i18nListeners) listener(event)
  }

  registerPlugin(mod: UiPluginModule, options?: { enabled?: boolean }): Disposable {
    if (this.modules.has(mod.id)) {
      throw new Error(`UI plugin "${mod.id}" is already registered`)
    }
    this.modules.set(mod.id, mod)
    if (options?.enabled !== false) {
      this.enablePlugin(mod.id)
    } else {
      this.notify()
    }
    return toDisposable(() => {
      this.disablePlugin(mod.id)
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
        register: <K extends UiSlotId>(slotId: K, contribution: UiSlotMap[K]) => {
          const list = this.slots.get(slotId) ?? []
          if (list.some((item) => item.contribution.id === contribution.id)) {
            throw new Error(`Duplicate slot contribution "${contribution.id}" for slot "${slotId}"`)
          }
          const entry: RegisteredSlotEntry<K> = { pluginId, contribution }
          list.push(entry)
          list.sort((a, b) => (a.contribution.order ?? 100) - (b.contribution.order ?? 100))
          this.slots.set(slotId, list)
          this.notify()
          return store.addCleanup(() => {
            const current = this.slots.get(slotId)
            if (!current) return
            this.slots.set(
              slotId,
              current.filter((item) => item !== entry)
            )
            this.notify()
          })
        }
      },
      settings: {
        register: (contribution) => {
          if (this.settingsPages.has(pluginId)) {
            throw new Error(`Plugin "${pluginId}" already registered a settings page`)
          }
          this.settingsPages.set(pluginId, { pluginId, contribution })
          this.notify()
          return store.addCleanup(() => {
            this.settingsPages.delete(pluginId)
            this.notify()
          })
        }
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
        registerResources: (resources) => {
          const normalized: Record<string, PluginI18nBundle> = {}
          for (const [lng, bundle] of Object.entries(resources)) {
            normalized[normalizePluginLocale(lng)] = bundle
          }
          const existing = this.i18nResources.get(pluginId) ?? {}
          this.i18nResources.set(pluginId, { ...existing, ...normalized })
          this.emitI18nEvent({ type: 'resources', pluginId, resources: normalized })
          return store.addCleanup(() => {
            this.i18nResources.delete(pluginId)
            this.i18nLoaders.delete(pluginId)
            this.emitI18nEvent({ type: 'dispose', pluginId })
          })
        },
        registerLoaders: (loaders) => {
          const normalized: Record<string, PluginI18nLoader> = {}
          for (const [lng, loader] of Object.entries(loaders)) {
            normalized[normalizePluginLocale(lng)] = loader
          }
          const existing = this.i18nLoaders.get(pluginId) ?? {}
          this.i18nLoaders.set(pluginId, { ...existing, ...normalized })
          this.emitI18nEvent({ type: 'loaders', pluginId, loaders: normalized })
          return store.addCleanup(() => {
            this.i18nResources.delete(pluginId)
            this.i18nLoaders.delete(pluginId)
            this.emitI18nEvent({ type: 'dispose', pluginId })
          })
        }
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

  getSlotEntries<K extends UiSlotId>(slotId: K): readonly RegisteredSlotEntry<K>[] {
    return (this.slots.get(slotId) ?? []) as unknown as readonly RegisteredSlotEntry<K>[]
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
  openRightPanel(panelId: string): void
  openFileInEditor(filePath: string, line?: number): void
  sendAgentPrompt(prompt: string, opts?: { readonly sessionId?: string }): Promise<void>
  notify(input: {
    readonly level: 'info' | 'success' | 'warn' | 'error'
    readonly title: string
    readonly description?: string
  }): void
  openExternalUrl(url: string): Promise<void>
}

export interface PluginUiHostBridge {
  useSessionScope(): SessionScope | null
  useHostActions(): PluginHostActions
  invokeRpc(pluginId: string, path: readonly string[], input: unknown, signal?: AbortSignal): Promise<unknown>
  subscribeEvent<TPayload>(
    pluginId: string,
    event: string,
    listener: (payload: TPayload, meta: { readonly sessionId?: string }) => void
  ): () => void
  usePersistCache<T>(namespaceKey: string, initialValue: T): readonly [T, (next: T | ((prev: T) => T)) => void]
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

export function useSessionContext(): SessionScope | null {
  return useRequiredHostBridge().useSessionScope()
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
  handler: (payload: TPayload, meta: { readonly sessionId?: string }) => void,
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
  return bridge.usePersistCache(`plugin:${pluginId}:${key}`, initialValue)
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
