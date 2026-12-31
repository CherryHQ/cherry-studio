import type { GenUiInput } from '@cherrystudio/gen-ui-protocol'
import type {
  PageWindowAction,
  SurfaceAction,
  SurfaceChannel,
  SurfaceCommandMetadata,
  SurfaceCommandResult,
  SurfaceContributionKind,
  SurfaceContributionSnapshotData,
  SurfaceDeclaration,
  SurfaceHostAction,
  SurfaceIcon,
  SurfacePageTab,
  SurfacePlacement,
  SurfacePlacementContribution,
  SurfaceRowData,
  SurfaceRowMenu,
  SurfaceRowMenuItem,
  SurfaceRowTrailingItem,
  SurfaceRowTrailingTone,
  SurfaceScope,
  SurfaceSlot,
  SurfaceSnapshotData,
  SurfaceStatusData,
  SurfaceValues,
  SurfaceWorkspaceChoiceData,
  WorkspaceProgress
} from '@cherrystudio/protocol/plugin/surfaces'

import type { PluginEventToken } from '../shared'

export type {
  PageWindowAction,
  SurfaceAction,
  SurfaceChannel,
  SurfaceCommandResult,
  SurfaceContributionKind,
  SurfaceContributionSnapshotData,
  SurfaceDeclaration,
  SurfaceHostAction,
  SurfaceIcon,
  SurfacePageTab,
  SurfacePlacement,
  SurfacePlacementContribution,
  SurfaceRowData,
  SurfaceRowMenu,
  SurfaceRowMenuItem,
  SurfaceRowTrailingItem,
  SurfaceRowTrailingTone,
  SurfaceScope,
  SurfaceSlot,
  SurfaceValues,
  WorkspaceProgress
}

/** Both phases stay inside the Server. Preparation may read the live target, but must never write. */
export interface SurfaceCommand extends SurfaceCommandMetadata {
  prepare(values: SurfaceValues, signal: AbortSignal): Promise<(signal: AbortSignal) => Promise<SurfaceCommandResult>>
}

export type SurfaceBinding = SurfaceAction | SurfaceHostAction | SurfaceCommand

export interface SurfaceSnapshot<
  Action extends SurfaceBinding = SurfaceBinding
> extends SurfaceSnapshotData<GenUiInput> {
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

/** Only the trusted server can prepare an operation. Its callback never leaves main. */
export type SurfacePageAction =
  | { readonly kind: 'quote'; readonly preview: string }
  | {
      readonly kind: 'command'
      readonly preview: string
      run(signal: AbortSignal): Promise<void | { data: unknown; window?: PageWindowAction }>
    }

export interface SurfaceWorkspaceChoice extends SurfaceWorkspaceChoiceData {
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

export interface SurfaceSlotReader extends SurfaceReader {
  readonly demand: readonly SurfaceChannel[]
  /** Older hosts reject unknown badge fields. Only supply an action when supported. */
  readonly supportsBadgeAction?: boolean
  /** Older hosts reject unknown summaryRow fields. Only supply summaryRow when supported. */
  readonly supportsSummaryRow?: boolean
}

export interface SurfaceProvider<PageModel = unknown, Action extends SurfaceBinding = SurfaceBinding> {
  readonly workspace?: SurfaceWorkspaceSource
  /** Match changes in the Server. An in-flight slot read has no settled actions yet. */
  shouldRefresh?(
    view: SurfaceEventTarget,
    matches: <T>(token: PluginEventToken<T>, match?: (payload: T) => boolean) => boolean
  ): boolean
  /** Read-only status. The host owns rechecking and never dispatches actions from content. */
  readStatus?(locale: string, signal: AbortSignal): Promise<SurfaceStatusData<GenUiInput>>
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
  readonly declaration: SurfaceDeclaration
  /** Stable for one account lifetime, including a new login under the same name. */
  identity(signal: AbortSignal, refresh?: boolean): Promise<string>
  read(scope: SurfaceScope, signal: AbortSignal, reader?: SurfaceSlotReader): Promise<SurfaceSnapshot<Action>>
}
