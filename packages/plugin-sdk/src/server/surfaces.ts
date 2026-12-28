import type { GenUiIconName, GenUiInput } from '@cherrystudio/gen-ui-protocol'

import type { SettingsFieldSchema } from '../shared'

export interface SurfaceScope {
  readonly sessionId: string
  readonly workspaceId: string | null
  readonly environmentId: string | null
  readonly workspacePath: string | null
  readonly locale: string
}

interface Contribution {
  readonly id: string
  readonly label: string
  readonly icon?: GenUiIconName
}

/** A single activation publishes the entire set together. Page code belongs to an isolated guest. */
export interface SurfaceDeclaration {
  readonly routes: readonly (Contribution & { readonly launchpad?: boolean })[]
  /** Labels are keys in these flat language bundles or literal text without a bundle. */
  readonly i18n?: Readonly<Record<string, Readonly<Record<string, string>>>>
  readonly settings?: { readonly titleKey: string; readonly schema: readonly SettingsFieldSchema[] }
  readonly badge?: Contribution
  readonly summary?: Contribution
  readonly workspace?: Contribution & { readonly search: string; readonly empty: string; readonly more: string }
  /** A fixed route renders a shortcut. Omit it to publish a GenUI header with the reading. */
  readonly header?: Contribution & { readonly route?: string }
}

export interface SurfaceAction {
  readonly ref: string
  readonly route: string
  readonly target: Readonly<Record<string, string | number>>
}

type DisplayValue =
  | string
  | number
  | boolean
  | null
  | readonly DisplayValue[]
  | { readonly [key: string]: DisplayValue }

export interface SurfaceSnapshot {
  /** Optional JSON display data for the corresponding packaged view, alongside its required fallback. */
  readonly viewProps?: Partial<Record<'summary' | 'header', Readonly<Record<string, DisplayValue>>>>
  readonly badge?: { readonly label: string; readonly tone: 'success' | 'warning' | 'error' | 'neutral' }
  readonly header?: GenUiInput
  readonly summary?: GenUiInput
  readonly summaryCount?: number
  readonly actions: readonly SurfaceAction[]
}

export interface SurfacePageRequest {
  readonly route: string
  readonly target: SurfaceAction['target']
  readonly scope?: SurfaceScope
  readonly locale: string
  /** Optional guest search text for a launchpad model read, limited to 256 UTF-16 code units. */
  readonly query?: string
}

/** Only the trusted server can prepare an operation. Its callback never leaves main. */
export type SurfacePageAction =
  | { readonly kind: 'quote'; readonly preview: string }
  | { readonly kind: 'command'; readonly preview: string; run(signal: AbortSignal): Promise<void> }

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

export interface SurfaceProvider {
  readonly workspace?: SurfaceWorkspaceSource
  /** Only verified selections may update history. Persist a stable account key separately from the live identity. */
  rememberSelection?(sessionId: string, action: SurfaceAction, signal: AbortSignal): Promise<void>
  /** Validate untrusted intent against the issued model without performing the write. */
  preparePageAction?(
    request: SurfacePageRequest,
    model: unknown,
    intent: unknown,
    signal: AbortSignal
  ): Promise<SurfacePageAction>
  /** Read a page model without issuing a write. Reopening a page repeats this call. */
  readPage?(request: SurfacePageRequest, signal: AbortSignal): Promise<unknown>
  readonly declaration: SurfaceDeclaration
  /** Stable for one account lifetime, including a new login under the same name. */
  identity(signal: AbortSignal, refresh?: boolean): Promise<string>
  read(scope: SurfaceScope, signal: AbortSignal): Promise<SurfaceSnapshot>
}
