import type { AnyContractRouter, ContractRouterClient } from '@orpc/contract'
import {
  type ComponentType,
  createElement,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useSyncExternalStore
} from 'react'

import type { CommandTarget } from '@cherrystudio/protocol/domain/command-target'
import type {
  DiffAnnotationSide,
  DiffFileHunk,
  DiffLineAnnotation,
  DiffLineRange,
  DiffViewSource
} from '@cherrystudio/protocol/ui/diff'
import type { DeclarativeOptionsSchema, MenuContributionDescriptor, MenuId } from '@cherrystudio/protocol/ui/menu'

import type { PluginApi, PluginNotificationInput, WindowApi } from '../api'
import type { Disposable, ExecutionProfile, PluginEventMeta, PluginEventToken } from '../shared'
import {
  type PluginQueryEventRule,
  type PluginQueryEventSubscription,
  type PluginQueryFetcherContext,
  type PluginQueryOptions,
  type PluginQueryPollContext,
  type PluginQueryPollInterval,
  type PluginQueryRefreshTrigger,
  type PluginQueryResult,
  type PluginQuerySnapshot,
  usePluginQuery
} from './query'
import {
  createPluginRpcClient,
  getPluginContextKey,
  type PluginDiffViewProps,
  useOptionalBoundPluginScope,
  useRequiredDiffViewComponent,
  useRequiredPluginScope
} from './scope'

export { getPluginContextKey, usePluginQuery }
export type {
  PluginQueryEventRule,
  PluginQueryEventSubscription,
  PluginQueryFetcherContext,
  PluginQueryOptions,
  PluginQueryPollContext,
  PluginQueryPollInterval,
  PluginQueryRefreshTrigger,
  PluginQueryResult,
  PluginQuerySnapshot
}
export type {
  AnyContractRouter,
  ContractRouterClient,
  DiffAnnotationSide,
  DiffFileHunk,
  DiffLineAnnotation,
  DiffLineRange,
  DiffViewSource,
  PluginDiffViewProps,
  PluginEventToken,
  PluginNotificationInput,
  WindowApi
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

export interface ExtensionPolicy {
  readonly cardinality?: 'one' | 'many'
  readonly maxPerPlugin?: number
}

export interface ExtensionPoint<T> {
  readonly id: string
  readonly policy: ExtensionPolicy
  readonly __contribution?: T
}

export function defineExtensionPoint<T>(id: string, policy: ExtensionPolicy = {}): ExtensionPoint<T> {
  if (
    !id ||
    (policy.maxPerPlugin !== undefined && (!Number.isSafeInteger(policy.maxPerPlugin) || policy.maxPerPlugin < 1))
  ) {
    throw new Error('Invalid extension point or quota')
  }
  return Object.freeze({ id, policy: Object.freeze({ ...policy }) })
}

export type { CommandTarget, MenuId, MenuContributionDescriptor, DeclarativeOptionsSchema }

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
  readonly sectionKey?: string
  readonly inputKind?: 'text' | 'code' | 'path' | 'directory'
  readonly defaultValue: unknown
  readonly options?: readonly { readonly value: string; readonly labelKey: string }[]
}

export interface PluginSettingsComponentProps {
  readonly pluginId: string
  readonly enabled?: boolean
  readonly settingsRevision?: number
}

export interface PluginSettingsContribution {
  readonly titleKey: string
  readonly descriptionKey?: string
  readonly icon?: PluginIconComponent
  readonly svgIcon?: PluginSvgIcon
  readonly searchKeywords?: readonly string[]
  readonly schema?: readonly SettingsFieldSchema[]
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

const noopSubscribe = () => () => {}

export function usePluginApi(): PluginApi | null {
  const scope = useOptionalBoundPluginScope()
  const subscribe = useCallback(
    (listener: () => void) => (scope ? scope.subscribeApi(listener) : noopSubscribe()),
    [scope]
  )
  const getSnapshot = useCallback(() => scope?.getApi() ?? null, [scope])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useAgent() {
  return usePluginApi()?.agent ?? null
}

export function useWorkspace() {
  return usePluginApi()?.workspace ?? null
}

export function useWindow(): WindowApi | null {
  return usePluginApi()?.window ?? null
}

export function usePluginRpcClient<TContract extends AnyContractRouter>(): ContractRouterClient<TContract> {
  const scope = useRequiredPluginScope()
  return useMemo(
    () =>
      createPluginRpcClient<TContract>(scope.pluginId, (_id, path, input, signal) =>
        scope.invokeRpc(path, input, signal)
      ),
    [scope]
  )
}

export interface PluginEventSubscriber {
  <TPayload>(
    event: PluginEventToken<TPayload>,
    handler: (payload: NoInfer<TPayload>, scope?: Readonly<Record<string, string>>, meta?: PluginEventMeta) => void
  ): () => void
  <TPayload = unknown>(
    event: string,
    handler: (payload: TPayload, scope?: Readonly<Record<string, string>>, meta?: PluginEventMeta) => void
  ): () => void
}

export function usePluginEventSubscriber(): PluginEventSubscriber {
  return useRequiredPluginScope().subscribeEvent
}

export function usePluginEvent<TPayload>(
  event: PluginEventToken<TPayload>,
  handler: (payload: NoInfer<TPayload>, scope?: Readonly<Record<string, string>>, meta?: PluginEventMeta) => void
): void
export function usePluginEvent<TPayload = unknown>(
  event: string,
  handler: (payload: TPayload, scope?: Readonly<Record<string, string>>, meta?: PluginEventMeta) => void
): void
export function usePluginEvent<TPayload = unknown>(
  event: string | PluginEventToken<TPayload>,
  handler: (payload: TPayload, scope?: Readonly<Record<string, string>>, meta?: PluginEventMeta) => void
): void {
  const scope = useRequiredPluginScope()
  useEffect(() => {
    if (typeof event === 'string') return scope.subscribeEvent<TPayload>(event, handler)
    return scope.subscribeEvent<TPayload>(event, handler)
  }, [scope, event, handler])
}

export function usePersistCache<T>(key: string, initialValue: T): readonly [T, (next: T | ((prev: T) => T)) => void] {
  return useRequiredPluginScope().usePersistCache(key, initialValue)
}

/** Cross-window, plugin-scoped in-memory cache with per-key sync and read-only default mounts. */
export function useSharedCache<T>(key: string, initialValue: T): readonly [T, (next: T | ((prev: T) => T)) => void] {
  return useRequiredPluginScope().useSharedCache(key, initialValue)
}

export function usePluginContextKey(key: string, value: boolean | number | string | undefined): void {
  useRequiredPluginScope().useContextKey(key, value)
}

export function usePluginTranslation(): {
  readonly t: (key: string, vars?: Record<string, unknown>) => string
} {
  return useRequiredPluginScope().useTranslation()
}

export function PluginDiffView<TAnnotation = unknown>(props: PluginDiffViewProps<TAnnotation>): ReactNode {
  const DiffView = useRequiredDiffViewComponent()
  if (!DiffView) return null
  return createElement(DiffView, props as PluginDiffViewProps<unknown>)
}
