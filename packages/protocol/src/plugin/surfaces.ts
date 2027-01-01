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
  /** The settings topic of an official plugin that shows this field. Omit it for the plugin's first page. */
  readonly topic?: string
  /** `tooltip` moves the description of an official plugin's field behind an info icon. */
  readonly descriptionStyle?: 'text' | 'tooltip'
  /** How the host draws a field of an official plugin. Omit it for the control that `type` implies. */
  readonly control?: SettingsFieldControl
}

/** A `slider` draws a number and a `segmented` control draws the options of a select. */
export type SettingsFieldControl =
  | { readonly kind: 'slider'; readonly min: number; readonly max: number; readonly step?: number }
  | { readonly kind: 'segmented' }

/** A row of an official plugin whose value Cherry holds. It has no key and never writes to the plugin's settings. */
export interface SettingsHostEntry extends Pick<
  SettingsFieldSchema,
  'labelKey' | 'descriptionKey' | 'sectionKey' | 'topic' | 'descriptionStyle'
> {
  /** `settings-link` opens a page of Cherry's settings. */
  readonly control: { readonly kind: 'settings-link'; readonly page: 'local-models' | 'providers' }
}

/** A settings page of an official plugin. The host reserves the ID `permissions`. */
export interface SettingsTopic {
  readonly id: string
  readonly titleKey: string
  /** A semantic icon name. The host draws a neutral icon for a name it does not know. */
  readonly icon: string
}

/** Localized text beside a topic's name. */
export interface SettingsTopicValue {
  /** What the topic is currently set to, on one line. */
  readonly label?: string
  /** Why the topic needs attention. The host shows a warning icon with this reason. */
  readonly attention?: string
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
  readonly settings?: SettingsLabels & {
    /** Each topic gets its own page. The plugin's page then lists them and moves permissions to a page of their own. */
    readonly topics?: readonly SettingsTopic[]
    readonly schema: readonly (SettingsFieldSchema | SettingsHostEntry)[]
  }
  readonly badge?: SurfaceContribution
  readonly summary?: SurfaceContribution
  readonly workspace?: WorkspaceSourceSlot &
    SurfaceArtwork & { readonly search: string; readonly empty: string; readonly more: string }
  /** A fixed route renders a shortcut. Omit it to publish a GenUI header with the reading. */
  readonly header?: SurfaceContribution & { readonly route?: string }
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
  /** Open the panel's summary view instead of a specific page action. Mutually exclusive with actionRef. */
  readonly opensSummary?: boolean
  readonly tone: SurfaceBadgeTone
}

export interface SurfaceSummaryInlineData<TContent = unknown> {
  readonly hint?: { readonly actionRef: string; readonly content: TContent }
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
}

export interface SurfaceStatusData<TContent = unknown> {
  readonly ready: boolean
  readonly label: string
  readonly content?: TContent
}

export type SurfaceSlot = 'badge' | 'summary' | 'header'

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
