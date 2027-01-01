import React from 'react'

export type QuickPanelCloseAction = 'enter' | 'click' | 'esc' | 'outsideclick' | 'enter_empty' | string | undefined
export type QuickPanelTriggerInfo = {
  type: 'input' | 'button'
  position?: number
  originalText?: string
}

export interface QuickPanelInsertTextOptions {
  /** Default cursor; start inserts before the existing draft without replacing its tokens. */
  position?: 'cursor' | 'start'
  /** Default true — turn `${name}` in the inserted text into prompt-variable chips. */
  tokenizeVariables?: boolean
}

export interface QuickPanelInsertTokenOptions {
  /**
   * Default true — append a space after the chip, which is what a standalone pick (a skill, a
   * knowledge base) wants. Pass false when the chip sits inside surrounding text the caller is
   * reproducing verbatim, so `Hello ${name}!` does not become `Hello ${name} !`.
   */
  insertSeparator?: boolean
}

export interface QuickPanelInputAdapter {
  getText: () => string
  getCursorOffset?: () => number
  getSelectionEndOffset?: () => number
  /** Live selection in this adapter's native coordinates, used by delayed input such as dictation. */
  captureReplaceRange?: () => { from: number; to: number } | null
  /** Replaces a range from this adapter's `captureReplaceRange`; coordinates are not portable between adapters. */
  replaceRange?: (range: { from: number; to: number }, text: string) => boolean
  /** Shows an unfinished dictation transcript at the caret without changing the text; `null` clears it. */
  setDictationPreview?: (preview: { text: string; provisionalStart: number } | null) => boolean
  /**
   * Inserts at the cursor unless `position` is `start`. By default `${name}` markers become editable
   * prompt-variable chips (quick phrases rely on it). Pass `tokenizeVariables: false` for text from a source that
   * did not author those markers as fields — a rendered MCP prompt whose body may contain a shell
   * `${HOME}` — so it stays literal.
   */
  insertText: (text: string, options?: QuickPanelInsertTextOptions) => void
  insertToken?: (token: unknown, options?: QuickPanelInsertTokenOptions) => void
  deleteTriggerRange: (range: { from: number; to: number }) => void
  focus: () => void
  /** Sends the current content the way the send button does. */
  submit?: () => void
  /** Announces an edit that is not in the text yet, such as a file being picked; call the result once it is over. */
  beginPendingEdit?: () => () => void
  subscribeInput?: (listener: (event?: QuickPanelInputEvent) => void) => () => void
}

export interface QuickPanelInputEvent {
  isComposing?: boolean
  cause?: 'user-input' | 'state-sync'
}

export type QuickPanelCallBackOptions = {
  context: QuickPanelContextType
  action: QuickPanelCloseAction
  item: QuickPanelListItem
  parentPanel?: QuickPanelOpenOptions
  queryAnchor?: number
  searchText?: string
  inputAdapter?: QuickPanelInputAdapter
}

export type QuickPanelKeyDownEvent = KeyboardEvent | React.KeyboardEvent<HTMLElement>
export type QuickPanelKeyDownHandler = (event: QuickPanelKeyDownEvent) => boolean

/**
 * Filter function type
 * @param item - The item to check
 * @param searchText - The search text (without leading symbol)
 * @param fuzzyRegex - Fuzzy matching regex
 * @param pinyinCache - Cache for pinyin conversions
 * @returns true if item matches the search
 */
export type QuickPanelFilterFn = (
  item: QuickPanelListItem,
  searchText: string,
  fuzzyRegex: RegExp,
  pinyinCache: WeakMap<QuickPanelListItem, string>
) => boolean

/**
 * Sort function type
 * @param items - The filtered items to sort
 * @param searchText - The search text (without leading symbol)
 * @returns sorted items
 */
export type QuickPanelSortFn = (items: QuickPanelListItem[], searchText: string) => QuickPanelListItem[]

export type QuickPanelOpenOptions = {
  /** Displayed in the header of read-only panels and the footer of other panels. */
  title?: string
  /** Optional title next to the footer actions. */
  footerTitle?: string
  /** default: [] */
  list: QuickPanelListItem[]
  /** More search results may arrive with the next list update. */
  isLoading?: boolean
  /** Compact actions rendered in the panel footer, outside search and result scrolling. */
  footerActions?: QuickPanelFooterAction[]
  /** default: 0 */
  defaultIndex?: number
  /** default: 7 */
  pageSize?: number
  /** Whether Cmd/Ctrl multi-select is supported, default: false. */
  multiple?: boolean
  /** Read-only panels display list content without row selection or action execution. */
  readOnly?: boolean
  /**
   * Identifies the quick panel, not used to trigger display.
   * Can be `/`, `#`, or another string.
   */
  symbol: string
  /** Trigger info describing how the panel was opened. */
  triggerInfo?: QuickPanelTriggerInfo
  /** Input text offset where the current composer-driven query starts. */
  queryAnchor?: number
  /** Whether this panel tracks and consumes an input trigger query such as `/foo` or `@file`. */
  trackInputQuery?: boolean
  /** Remove this panel's live-filter query on any close. Resource submenus opt in; the root "+" panel must not. */
  consumeQueryOnDismiss?: boolean
  /** Initial tracked search text for panels opened from buttons without inserting query text into the input. */
  initialSearchText?: string
  beforeAction?: (options: QuickPanelCallBackOptions) => void
  afterAction?: (options: QuickPanelCallBackOptions) => void
  onClose?: (options: QuickPanelCallBackOptions) => void
  /** Panel to show when navigating back from this panel. */
  parentPanel?: QuickPanelOpenOptions
  /** Tool manages list + collapse behavior externally (skip filtering/auto-close) */
  manageListExternally?: boolean
  /** Custom filter function for items (follows open-closed principle) */
  filterFn?: QuickPanelFilterFn
  /** Custom sort function for filtered items (follows open-closed principle) */
  sortFn?: QuickPanelSortFn
}

export type QuickPanelListItem = {
  /** Stable identity for selection updates and DOM keys. */
  id?: string
  label: React.ReactNode | string
  shortcut?: string
  description?: React.ReactNode | string
  tooltip?: React.ReactNode | string
  /** In-row element used as the controlled Tooltip trigger. */
  tooltipAnchor?: React.ReactElement
  /**
   * Extra searchable text for items whose visible label/description are not
   * enough or are not plain strings. The default filter treats this as additive
   * with string labels and descriptions; custom filters may choose narrower
   * semantics.
   */
  filterText?: string
  /** Extra searchable aliases that are not rendered in the panel. */
  searchAliases?: readonly string[]
  icon: React.ReactNode | string
  suffix?: React.ReactNode | string
  isSelected?: boolean
  isMenu?: boolean
  disabled?: boolean
  hidden?: boolean
  /**
   * Pinned items do not participate in filtering and always appear at the top.
   * For example, a clear button can be alwaysVisible so it remains visible with
   * matches. Collapse checks still use only regular items, so the panel hides
   * when there are no matches.
   */
  alwaysVisible?: boolean
  /** Keep the current panel open after this item's action runs. */
  keepOpenOnAction?: boolean
  action?: (options: QuickPanelCallBackOptions) => void
}

export type QuickPanelFooterAction = Pick<
  QuickPanelListItem,
  'action' | 'disabled' | 'icon' | 'keepOpenOnAction' | 'label' | 'tooltip'
> & {
  id: string
  ariaLabel: string
  /** Hide this action while the panel has a search query. */
  hideWhenSearching?: boolean
  action: NonNullable<QuickPanelListItem['action']>
}

// Context type definition.
export interface QuickPanelContextType {
  readonly open: (options: QuickPanelOpenOptions) => void
  readonly close: (action?: QuickPanelCloseAction, searchText?: string) => void
  readonly updateItemSelection: (targetItem: QuickPanelListItem, isSelected: boolean) => void
  readonly updateList: (newList: QuickPanelListItem[], options?: { isLoading?: boolean }) => void
  readonly updateFooterActions: (actions: QuickPanelFooterAction[]) => void
  readonly isVisible: boolean
  readonly isLoading: boolean
  readonly symbol: string
  readonly list: QuickPanelListItem[]
  readonly footerActions?: QuickPanelFooterAction[]
  readonly title?: string
  readonly footerTitle?: string
  readonly defaultIndex: number
  readonly pageSize: number
  readonly multiple: boolean
  readonly readOnly?: boolean
  readonly triggerInfo?: QuickPanelTriggerInfo
  readonly queryAnchor?: number
  readonly trackInputQuery?: boolean
  readonly consumeQueryOnDismiss?: boolean
  readonly initialSearchText?: string
  readonly parentPanel?: QuickPanelOpenOptions
  readonly manageListExternally?: boolean
  readonly lastCloseAction?: QuickPanelCloseAction
  readonly filterFn?: QuickPanelFilterFn
  readonly sortFn?: QuickPanelSortFn

  /** Ambient layout hint: when true, the panel fills the available height above the input (home placement). */
  readonly fillToAvailableHeight: boolean
  readonly setFillToAvailableHeight: (fill: boolean) => void

  readonly dispatchKeyDown: (event: QuickPanelKeyDownEvent) => boolean
  readonly getPanelGeneration: () => number
  readonly registerKeyDownHandler: (handler: QuickPanelKeyDownHandler | undefined) => () => void
  readonly onClose?: (Options: QuickPanelCallBackOptions) => void
  readonly beforeAction?: (Options: QuickPanelCallBackOptions) => void
  readonly afterAction?: (Options: QuickPanelCallBackOptions) => void
}

export type QuickPanelScrollTrigger = 'initial' | 'keyboard' | 'none'
