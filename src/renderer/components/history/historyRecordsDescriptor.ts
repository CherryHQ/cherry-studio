import type { ReactElement, ReactNode } from 'react'

import type { ResolvedAction } from '@renderer/components/chat/actions/menuPresentation'

import type {
  HistoryBulkMoveTarget,
  HistoryRecordsMode,
  HistorySourceOption,
  HistorySourceStatus,
  HistoryStatusOption
} from './historyRecordsTypes'

/** Callback the row passes to the menu preset so a menu item can open the rename dialog. */
export type HistoryOpenRename = (id: string, name: string) => void

/** Per-row menu/action wiring produced from a mode's menu preset. */
export interface HistoryRowActions {
  actions: readonly ResolvedAction[]
  onAction: (action: ResolvedAction) => void | Promise<void>
}

/** Per-row transient state needed while building mode-specific menu actions. */
export interface HistoryRowState {
  isRenaming: boolean
}

export interface HistoryBulkDeleteResult {
  succeeded: string[]
  failed: Array<{ id: string; error: string }>
}

/** i18n strings that differ between assistant (topic) and agent (session) modes. */
export interface HistoryRecordsStrings {
  /** Filter-bar source field label ("Assistant" / "Agent"). */
  sourceLabel: string
  /** Keyword search placeholder. */
  searchPlaceholder: string
  /** Title-column header label ("Topic" / "Session"). */
  titleColumnLabel: string
  emptyTitle: string
  emptyDescription: string
  loadingTitle: string
  loadingDescription: string
  pinLabel: string
  unpinLabel: string
  deleteLabel: string
  renameDialogTitle: string
}

/**
 * Captures every genuine difference between the two history modes (assistant topics vs. agent
 * sessions) as data, so the controller, content, filter bar, toolbar, and list stay generic.
 */
export interface HistoryRecordDescriptor<T> {
  mode: HistoryRecordsMode

  // --- identity + filtering (consumed by useHistoryRecordsController) ---
  getId: (item: T) => string
  isPinned: (id: string) => boolean
  getSourceId: (item: T) => string
  /** Agent mode only: derive the stream status used by the status filter. */
  statusOf?: (item: T) => HistorySourceStatus
  matchesSearch: (item: T, keywords: string) => boolean
  /** Runs the mode's bulk-delete mutations and reports each item's outcome. */
  onBulkDelete: (ids: string[]) => Promise<HistoryBulkDeleteResult>
  /** Switch the active record after the current one was deleted (null clears it). */
  onActiveRecordChange: (item: T | null) => void

  // --- rendering (consumed by HistoryRecordList / HistoryRecordRow) ---
  /** Inject mode-owned transient state without subscribing the whole list. */
  renderRowState?: (item: T, render: (state: HistoryRowState) => ReactElement) => ReactElement
  getName: (item: T) => string
  getUpdatedAt: (item: T) => string
  getSourceLabel: (item: T) => string
  renderAvatar: (item: T) => ReactNode
  rowHeight: number
  getSelectLabel: (item: T) => string
  /** Build the row's menu actions; `openRename` lets a menu item open the rename dialog. */
  getRowActions: (item: T, openRename: HistoryOpenRename, rowState: HistoryRowState) => HistoryRowActions
  onOpen: (item: T) => void
  onTogglePin: (item: T) => boolean | void | Promise<boolean | void>
  /** Wrap a rendered row with its right-click context menu (returns the row unchanged if empty). */
  renderRowMenu: (item: T, row: ReactElement, actions: HistoryRowActions) => ReactElement

  // --- filter bar + toolbar ---
  /** Valid source ids (assistants/agents that exist) — drives the "selected source vanished" reset. */
  sources: HistorySourceOption[]
  /** Renders the shared assistant/agent selector as the source filter (null = all). */
  renderSourceFilter: (selectedId: string | null, onSelect: (id: string | null) => void) => ReactNode
  statusOptions?: HistoryStatusOption[]
  bulkMoveTargets?: readonly HistoryBulkMoveTarget[]
  /** Assistant mode only: move `ids` to `targetId`; resolves to the ids actually moved (for selection pruning). */
  onBulkMove?: (targetId: string, ids: string[]) => Promise<readonly string[] | undefined>

  // --- rename dialog + strings ---
  onRename: (id: string, name: string) => void | Promise<void>
  strings: HistoryRecordsStrings
}

export type { HistorySourceStatus }
