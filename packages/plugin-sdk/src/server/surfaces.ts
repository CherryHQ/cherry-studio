import type { GenUiInput } from '@cherrystudio/gen-ui-protocol'
import type {
  LabeledSlot,
  LaunchpadSlot,
  PanelSlot,
  SettingsLabels,
  SlotContributionBase,
  WorkspaceSourceSlot
} from '@cherrystudio/protocol/domain/plugin-slots'

import type { PluginEventToken, SettingsFieldSchema, VcsCommitReview } from '../shared'

export interface SurfaceScope {
  readonly sessionId: string
  readonly workspaceId: string | null
  readonly environmentId: string | null
  /** Display metadata is available only to the plugin that provisioned the environment. */
  readonly environment?: { readonly provisionerId: string; readonly label: string }
  readonly workspacePath: string | null
  readonly locale: string
}

interface Artwork {
  /** A filename in the verified package's assets directory. Defaults to icon.svg. */
  readonly artwork?: string
  /** A semantic name or local icon hint. The host falls back to the plugin icon. */
  readonly icon?: string
}

type Contribution = LabeledSlot & Artwork & { readonly labelKey: string }

/** Native controls call the publishing server's VersionControlContract. A package opts into each placement separately. */
interface VersionControlSlots {
  readonly version: 1
  readonly changeEvent?: string
  readonly branch?: SlotContributionBase
  readonly clone?: WorkspaceSourceSlot & Artwork & { readonly progressEvent?: string }
  readonly projectSettings?: SlotContributionBase
  readonly options?: SlotContributionBase & { readonly provisionerId: string }
  readonly diff?: SlotContributionBase & { readonly events?: readonly string[] }
  readonly statusTitleKey?: string
}

/** A single activation publishes the entire set together. Page code belongs to an isolated guest. */
export interface SurfaceDeclaration {
  readonly versionControl?: VersionControlSlots
  readonly launchpad?: readonly (LaunchpadSlot & Artwork & { readonly route: string })[]
  readonly panel?: PanelSlot & Artwork & { readonly titleKey: string; readonly requiresWorkspace?: boolean }
  /** Labels are keys in these flat language bundles or literal text without a bundle. */
  readonly i18n?: Readonly<Record<string, Readonly<Record<string, string>>>>
  /** Account-level guidance shared by settings and workspace creation. */
  readonly setup?: { readonly titleKey: string; readonly recheckKey: string }
  readonly settings?: SettingsLabels & { readonly schema: readonly SettingsFieldSchema[] }
  readonly badge?: Contribution
  readonly summary?: Contribution
  readonly workspace?: WorkspaceSourceSlot &
    Artwork & { readonly search: string; readonly empty: string; readonly more: string }
  /** A fixed route renders a shortcut. Omit it to publish a GenUI header with the reading. */
  readonly header?: Contribution & { readonly route?: string }
}

export interface SurfaceAction {
  readonly ref: string
  readonly route: string
  readonly target: Readonly<Record<string, string | number>>
}

export interface SurfaceHostAction {
  readonly kind: 'host'
  readonly ref: string
  readonly request:
    | { type: 'openDiffReview'; sourceId: string; scopeId: string; filePath?: string }
    | ({ type: 'openCommitDialog'; sourceId: string } & VcsCommitReview)
}

export type SurfaceValues = Readonly<Record<string, string | string[]>>

export type SurfaceCommandResult =
  | { status: 'success' | 'failure' | 'unknown'; message: string }
  | { status: 'partial'; revision: string; message: string }

/** Both phases stay inside the Server. Preparation may read the live target, but must never write. */
export interface SurfaceCommand {
  readonly kind: 'command'
  readonly ref: string
  /** Stable opaque identity of the business target, independent of the reading revision. */
  readonly form: string
  readonly fields: readonly string[]
  readonly disabled?: boolean
  readonly permission?: string
  prepare(values: SurfaceValues, signal: AbortSignal): Promise<(signal: AbortSignal) => Promise<SurfaceCommandResult>>
}

export type SurfaceBinding = SurfaceAction | SurfaceHostAction | SurfaceCommand

type DisplayValue =
  | string
  | number
  | boolean
  | null
  | readonly DisplayValue[]
  | { readonly [key: string]: DisplayValue }

export interface SurfaceIcon {
  readonly symbol: string
  readonly tone: 'muted' | 'success' | 'warning' | 'error' | 'done'
}

export interface SurfacePageTab {
  readonly label: string
  readonly icon?: SurfaceIcon
}

export interface SurfaceSnapshot<Action extends SurfaceBinding = SurfaceBinding> {
  /** Optional JSON display data for the corresponding packaged view, alongside its required fallback. */
  readonly viewProps?: Partial<Record<'summary' | 'header', Readonly<Record<string, DisplayValue>>>>
  readonly badge?: {
    readonly label: string
    /** Optional leading status icon on hosts with interactive badges. */
    readonly icon?: SurfaceIcon
    readonly content?: GenUiInput
    /** A unique page action for the whole badge. Its content remains read-only. */
    readonly actionRef?: string
    readonly tone: 'success' | 'warning' | 'error' | 'neutral'
  }
  readonly header?: GenUiInput
  readonly summary?: GenUiInput
  readonly summaryCount?: number
  /** A self-contained row instead of a collapsible section. Its preview is read-only. */
  readonly summaryInline?: { readonly hint?: { readonly actionRef: string; readonly content: GenUiInput } }
  readonly actions: readonly Action[]
}

export interface SurfacePageRequest {
  /** Plugin-defined destination in the packaged apps/index.html document. */
  readonly route: string
  readonly target: SurfaceAction['target']
  readonly scope?: SurfaceScope
  readonly locale: string
  /** Optional guest search text for a launchpad model read, limited to 256 UTF-16 code units. */
  readonly query?: string
}

export type PageWindowAction =
  | { kind: 'link'; url: string }
  | { kind: 'workspace' }
  | { kind: 'open-session' | 'delete-session'; sessionId: string }
  | { kind: 'conversation'; sessionId: string; title: string; context: { id: string; content: string } }

/** Only the trusted server can prepare an operation. Its callback never leaves main. */
export type SurfacePageAction =
  | { readonly kind: 'quote'; readonly preview: string }
  | {
      readonly kind: 'command'
      readonly preview: string
      run(signal: AbortSignal): Promise<void | { data: unknown; window?: PageWindowAction }>
    }

export interface WorkspaceProgress {
  readonly statusLine?: string
  readonly logLines?: readonly string[]
  readonly percent?: number
}

export interface SurfaceWorkspaceChoice {
  readonly label: string
  readonly name: string
  readonly path: string
  readonly description?: string
  readonly avatarUrl?: string
  readonly suggestAvatarAsIcon?: boolean
  readonly badgeKey?: string
  preflight(signal: AbortSignal): Promise<{ status: 'ready'; path: string } | { status: 'background' }>
  prepare(operation: {
    operationId: string
    signal: AbortSignal
    reportProgress: (update: WorkspaceProgress) => void
  }): Promise<string>
}

export interface SurfaceWorkspaceSource {
  list(
    cursor: string | undefined,
    signal: AbortSignal
  ): Promise<{ items: readonly SurfaceWorkspaceChoice[]; next?: string }>
}

export type SurfaceEventTarget =
  | SurfacePageRequest
  | { readonly scope: SurfaceScope; readonly actions?: readonly SurfaceAction[] }

/** A mounted view's lifetime is independent of any one read. Only a revision crosses to the view. */
export interface SurfaceReader {
  readonly signal: AbortSignal
  changed(): void
}

export type SurfaceSlot = 'badge' | 'summary' | 'header'

export interface SurfaceSlotReader extends SurfaceReader {
  readonly demand: readonly SurfaceSlot[]
  /** Older hosts reject unknown badge fields. Only supply an action when supported. */
  readonly supportsBadgeAction?: boolean
}

export interface SurfaceProvider<PageModel = unknown, Action extends SurfaceBinding = SurfaceBinding> {
  readonly workspace?: SurfaceWorkspaceSource
  /** Match changes in the Server. An in-flight slot read has no settled actions yet. */
  shouldRefresh?(
    view: SurfaceEventTarget,
    matches: <T>(token: PluginEventToken<T>, match?: (payload: T) => boolean) => boolean
  ): boolean
  /** Read-only status. The host owns rechecking and never dispatches actions from content. */
  readStatus?(locale: string, signal: AbortSignal): Promise<{ ready: boolean; label: string; content?: GenUiInput }>
  /** Only verified selections may update history. Persist a stable account key separately from the live identity. */
  rememberSelection?(sessionId: string, action: SurfaceAction, signal: AbortSignal): Promise<void>
  /** Validate untrusted intent against the issued model without performing the write. */
  preparePageAction?(
    request: SurfacePageRequest,
    model: PageModel,
    intent: unknown,
    signal: AbortSignal
  ): Promise<SurfacePageAction>
  /** Independent reads within the current model. A read cannot replace a pending decision. */
  queryPage?(
    request: SurfacePageRequest,
    model: PageModel,
    input: unknown,
    signal: AbortSignal,
    reader?: SurfaceReader
  ): Promise<unknown>
  /** Resolve the guest's focus against issued items. A host retry after a closed guest has no current model. */
  refreshPage?(request: SurfacePageRequest, model?: PageModel, focus?: string): void | Promise<void>
  /** Read a page model without issuing a write. Reopening a page repeats this call. */
  readPage?(request: SurfacePageRequest, signal: AbortSignal, reader?: SurfaceReader): Promise<PageModel>
  /** Present the current panel model in its tab. Omit to keep the declared panel title. */
  pageTab?(model: PageModel): SurfacePageTab | undefined
  readonly declaration: SurfaceDeclaration
  /** Stable for one account lifetime, including a new login under the same name. */
  identity(signal: AbortSignal, refresh?: boolean): Promise<string>
  read(scope: SurfaceScope, signal: AbortSignal, reader?: SurfaceSlotReader): Promise<SurfaceSnapshot<Action>>
}
