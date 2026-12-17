import { type ClientLink, type ClientOptions, createORPCClient } from '@orpc/client'
import type { AnyContractRouter, ContractRouterClient } from '@orpc/contract'
import { type ComponentType, createContext, createElement, type ReactNode, use, useEffect, useMemo } from 'react'

import type { CommandTarget } from '@cherrystudio/protocol/domain/command-target'
import type {
  DiffAnnotationSide,
  DiffFileHunk,
  DiffLineAnnotation,
  DiffLineRange,
  DiffViewSource
} from '@cherrystudio/protocol/ui/diff'
import type { DeclarativeOptionsSchema, MenuContributionDescriptor, MenuId } from '@cherrystudio/protocol/ui/menu'

import type { PluginApi } from '../api'
import type { Disposable, ExecutionProfile } from '../shared'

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

export interface AtomOptions<T> {
  readonly persist?: 'memory' | 'plugin' | 'workspace' | 'storage'
  readonly workspaceId?: string
  readonly version?: number
  readonly migrate?: (value: unknown, previousVersion: number) => T
}

export interface PluginAtom<T> {
  get(): Promise<T>
  set(value: T): Promise<void>
  subscribe(listener: () => void): () => void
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
  readonly api: PluginApi
  atom<T>(key: string, initial: T, options?: AtomOptions<T>): PluginAtom<T>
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
  getApi?(pluginId: string): PluginApi | undefined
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

/** A missing activation inside a plugin scope must never fall back to host authority. */
export function usePluginScopeId(): string | null {
  return use(PluginIdScopeContext)
}

export function useCurrentPluginId(explicitPluginId?: string): string {
  const scoped = usePluginScopeId()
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

export function usePluginApi(): PluginApi | null {
  const bridge = use(PluginUiHostContext)
  const id = usePluginScopeId()
  return id ? (bridge?.getApi?.(id) ?? null) : null
}

export function useAgent() {
  return usePluginApi()?.agent ?? null
}

export function useWorkspace() {
  return usePluginApi()?.workspace ?? null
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

export function PluginDiffView<TAnnotation = unknown>(props: PluginDiffViewProps<TAnnotation>): ReactNode {
  const bridge = useRequiredHostBridge()
  const DiffView = bridge.DiffViewComponent
  if (!DiffView) return null
  return createElement(DiffView, props as PluginDiffViewProps<unknown>)
}
