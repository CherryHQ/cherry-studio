import type { VcsCommitReview } from '../domain/versionControl'

/** Stable inside one owner and slot. The host orders contributions before exposing them. */
export interface SlotContributionBase {
  readonly id: string
  readonly order?: number
}

export interface LabeledSlot extends SlotContributionBase {
  readonly labelKey?: string
  readonly defaultVisible?: boolean
}

export interface WorkspaceSourceSlot extends SlotContributionBase {
  readonly labelKey: string
  readonly descriptionKey?: string
}

export interface LaunchpadSlot extends SlotContributionBase {
  readonly titleKey: string
}

export interface PanelSlot extends SlotContributionBase {
  readonly titleKey?: string
  /** Overview placement is an independent opt-in. */
  readonly overview?: { readonly order?: number; readonly defaultVisible?: boolean }
}

export interface SettingsLabels {
  readonly titleKey: string
  readonly descriptionKey?: string
}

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

export interface SurfaceScope {
  readonly sessionId: string
  readonly workspaceId: string | null
  readonly environmentId: string | null
  /** Display metadata is available only to the plugin that provisioned the environment. */
  readonly environment?: { readonly provisionerId: string; readonly label: string }
  readonly workspacePath: string | null
  readonly locale: string
}

export interface SurfaceArtwork {
  /** A filename in the verified package's assets directory. Defaults to icon.svg. */
  readonly artwork?: string
  /** A semantic name or local icon hint. The host falls back to the plugin icon. */
  readonly icon?: string
}

export type SurfaceContribution = LabeledSlot & SurfaceArtwork & { readonly labelKey: string }

export type SurfacePlacement = 'agent.session.badge' | 'agent.overview' | 'agent.header' | 'settings.section'
export type SurfaceContributionKind = 'badge' | 'row' | 'section' | 'action' | 'canvas'

export interface SurfacePlacementContribution extends SurfaceContribution {
  readonly placement: SurfacePlacement
  readonly kind: SurfaceContributionKind
  /** Optional named Worker view ID declared in the verified package manifest. */
  readonly viewId?: string
  /** Optional fixed route (e.g. shortcut header button). Disallows Worker attachment. */
  readonly route?: string
  /** Optional host Overview section replaced by this contribution. */
  readonly replaces?: 'changes'
}

/** Native controls call the publishing server's VersionControlContract. A package opts into each placement separately. */
export interface SurfaceVersionControlSlots {
  readonly version: 1
  readonly changeEvent?: string
  readonly branch?: SlotContributionBase
  readonly clone?: WorkspaceSourceSlot & SurfaceArtwork & { readonly progressEvent?: string }
  readonly projectSettings?: SlotContributionBase
  readonly options?: SlotContributionBase & { readonly provisionerId: string }
  readonly diff?: SlotContributionBase & { readonly events?: readonly string[] }
  readonly statusTitleKey?: string
}

/** A single activation publishes the entire set together. Page code belongs to an isolated guest. */
export interface SurfaceDeclaration {
  readonly versionControl?: SurfaceVersionControlSlots
  readonly launchpad?: readonly (LaunchpadSlot & SurfaceArtwork & { readonly route: string })[]
  readonly panel?: PanelSlot & SurfaceArtwork & { readonly titleKey: string; readonly requiresWorkspace?: boolean }
  /** Labels are keys in these flat language bundles or literal text without a bundle. */
  readonly i18n?: Readonly<Record<string, Readonly<Record<string, string>>>>
  /** Account-level guidance shared by settings and workspace creation. */
  readonly setup?: { readonly titleKey: string; readonly recheckKey: string }
  readonly settings?: SettingsLabels & { readonly schema: readonly SettingsFieldSchema[] }
  readonly badge?: SurfaceContribution
  readonly summary?: SurfaceContribution & { readonly viewId?: string }
  readonly workspace?: WorkspaceSourceSlot &
    SurfaceArtwork & { readonly search: string; readonly empty: string; readonly more: string }
  /** A fixed route renders a shortcut. Omit it to publish a GenUI header with the reading. */
  readonly header?: SurfaceContribution & { readonly route?: string; readonly viewId?: string }
  /** Placement-keyed contributions allowing multiple independent blocks per placement and non-Overview placements. */
  readonly contributions?: readonly SurfacePlacementContribution[]
}

export interface SurfaceIcon {
  readonly symbol: string
  readonly tone: 'muted' | 'success' | 'warning' | 'error' | 'done'
}

export interface SurfacePageTab {
  readonly label: string
  readonly icon?: SurfaceIcon
}

export interface SurfaceAction {
  readonly ref: string
  readonly route: string
  readonly target: Readonly<Record<string, string | number>>
  /** Optional host tab presentation projected for this destination. */
  readonly tab?: SurfacePageTab
}

export type SurfaceHostActionRequest =
  | { type: 'openDiffReview'; sourceId: string; scopeId: string; filePath?: string }
  | ({ type: 'openCommitDialog'; sourceId: string } & VcsCommitReview)

export interface SurfaceHostAction {
  readonly kind: 'host'
  readonly ref: string
  readonly request: SurfaceHostActionRequest
}

export type SurfaceValues = Readonly<Record<string, string | string[]>>

export type SurfaceCommandResult =
  | { status: 'success' | 'failure' | 'unknown'; message: string }
  | { status: 'partial'; revision: string; message: string }

/** Serializable command metadata validated at the host boundary; execution stays in the plugin Server. */
export interface SurfaceCommandMetadata {
  readonly kind: 'command'
  readonly ref: string
  /** Stable opaque identity of the business target, independent of the reading revision. */
  readonly form: string
  readonly fields: readonly string[]
  readonly disabled?: boolean
  readonly permission?: string
}

export type SurfaceDisplayValue =
  | string
  | number
  | boolean
  | null
  | readonly SurfaceDisplayValue[]
  | { readonly [key: string]: SurfaceDisplayValue }

export type SurfaceBadgeTone = 'success' | 'warning' | 'error' | 'neutral'

export interface SurfaceBadgeData<TContent = unknown> {
  readonly label: string
  /** Optional leading status icon on hosts with interactive badges. */
  readonly icon?: SurfaceIcon
  readonly content?: TContent
  /** A page action for the whole badge; may share a page actionRef with another slot. */
  readonly actionRef?: string
  readonly tone: SurfaceBadgeTone
}

export interface SurfaceSummaryInlineData<TContent = unknown> {
  readonly hint?: { readonly actionRef: string; readonly content: TContent }
}

export type SurfaceRowTrailingTone = 'default' | 'muted' | 'success' | 'warning' | 'error'

export interface SurfaceRowTrailingItem {
  readonly text: string
  readonly tone?: SurfaceRowTrailingTone
}

export interface SurfaceRowMenuItem {
  readonly id: string
  readonly label: string
  readonly actionRef: string
  readonly disabled?: boolean
}

export interface SurfaceRowMenu {
  readonly label: string
  readonly items: readonly SurfaceRowMenuItem[]
}

export interface SurfaceRowData<TContent = unknown> {
  readonly icon?: SurfaceIcon
  readonly title: string
  readonly subtitle?: string
  /** Accessible label for the primary row button. Defaults to title + subtitle. */
  readonly label?: string
  readonly trailing?: readonly SurfaceRowTrailingItem[]
  readonly actionRef?: string
  /** Read-only GenUI preview shown in the primary row's hover/focus tooltip. */
  readonly hint?: TContent
  /** Optional overflow menu rendered by the host beside the primary row button. */
  readonly menu?: SurfaceRowMenu
}

export interface SurfaceContributionSnapshotData<TContent = unknown> {
  readonly content?: TContent
  readonly count?: number
  readonly row?: SurfaceRowData<TContent>
  readonly badge?: SurfaceBadgeData<TContent>
  readonly viewProps?: Readonly<Record<string, SurfaceDisplayValue>>
}

export interface SurfaceSnapshotData<TContent = unknown> {
  /** Optional JSON display data for the corresponding packaged view, alongside its required fallback. */
  readonly viewProps?: Partial<Record<'summary' | 'header', Readonly<Record<string, SurfaceDisplayValue>>>>
  readonly badge?: SurfaceBadgeData<TContent>
  readonly header?: TContent
  readonly summary?: TContent
  readonly summaryCount?: number
  /** A self-contained row instead of a collapsible section. Its preview is read-only. */
  readonly summaryInline?: SurfaceSummaryInlineData<TContent>
  /** A host-rendered single-line Overview row with semantic fields, optional GenUI hint, and optional menu. */
  readonly summaryRow?: SurfaceRowData<TContent>
  /** Contribution-keyed snapshots for multi-contribution and cross-placement surface registrations. */
  readonly contributions?: Readonly<Record<string, SurfaceContributionSnapshotData<TContent>>>
}

export interface SurfaceStatusData<TContent = unknown> {
  readonly ready: boolean
  readonly label: string
  readonly content?: TContent
}

export type SurfaceSlot = 'badge' | 'summary' | 'header'
export type SurfaceChannel = string

export type PageWindowAction =
  | { kind: 'link'; url: string }
  | { kind: 'workspace' }
  | { kind: 'open-session' | 'delete-session'; sessionId: string }
  | { kind: 'conversation'; sessionId: string; title: string; context: { id: string; content: string } }

export interface WorkspaceProgress {
  readonly statusLine?: string
  readonly logLines?: readonly string[]
  readonly percent?: number
}

export interface SurfaceWorkspaceChoiceData {
  readonly label: string
  readonly name: string
  readonly path: string
  readonly description?: string
  readonly avatarUrl?: string
  readonly suggestAvatarAsIcon?: boolean
  readonly badgeKey?: string
}
