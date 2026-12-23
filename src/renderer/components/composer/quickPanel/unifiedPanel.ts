import * as tinyPinyin from 'tiny-pinyin'

import {
  calculateMatchScore,
  type QuickPanelContextType,
  type QuickPanelFilterFn,
  type QuickPanelInputAdapter,
  type QuickPanelListItem,
  type QuickPanelOpenOptions,
  type QuickPanelSortFn,
  type QuickPanelTriggerInfo
} from '@renderer/components/QuickPanel'

import type {
  ComposerToolLauncher,
  ComposerToolLauncherActionOptions,
  ComposerToolLauncherSource
} from '../toolLauncher'
import { ComposerPanelSymbol } from './symbols'

const COMPOSER_UNIFIED_PANEL_ORDER_SYMBOL = Symbol('ComposerUnifiedPanelOrder')
const ComposerUnifiedPanelRootSearchItemSymbol = Symbol('ComposerUnifiedPanelRootSearchItem')

type ComposerUnifiedPanelSortedItem = QuickPanelListItem & {
  [COMPOSER_UNIFIED_PANEL_ORDER_SYMBOL]?: number
  [ComposerUnifiedPanelRootSearchItemSymbol]?: boolean
}

export interface ComposerUnifiedPanelControl {
  available: boolean
  open: (options?: { launcherId?: string; searchText?: string }) => void
}

export type ComposerUnifiedPanelSelectHandler = (
  launcher: ComposerToolLauncher,
  options: ComposerToolLauncherActionOptions
) => void

export function prepareComposerQuickPanelSearch({
  inputAdapter,
  queryAnchor,
  triggerInfo
}: Pick<ComposerToolLauncherActionOptions, 'inputAdapter' | 'queryAnchor' | 'triggerInfo'>) {
  const text = inputAdapter?.getText()
  const cursorOffset = inputAdapter ? (inputAdapter.getCursorOffset?.() ?? text?.length ?? 0) : undefined
  let searchAnchor =
    triggerInfo?.type === 'input' ? queryAnchor : (queryAnchor ?? triggerInfo?.position ?? cursorOffset)

  if (inputAdapter && triggerInfo?.type === 'input' && queryAnchor !== undefined) {
    const liveText = inputAdapter.getText()
    const rangeEnd = inputAdapter.getCursorOffset?.() ?? liveText.length
    if (rangeEnd > queryAnchor) {
      inputAdapter.deleteTriggerRange({ from: queryAnchor, to: rangeEnd })
      inputAdapter.focus()
      searchAnchor = undefined
    }
  }

  return {
    queryAnchor: searchAnchor,
    trackInputQuery: true,
    consumeQueryOnDismiss: true,
    triggerInfo:
      searchAnchor === undefined ? { type: 'button' as const } : { type: 'button' as const, position: searchAnchor }
  }
}

function createQuickPanelWithParent(
  quickPanel: QuickPanelContextType,
  parentPanel?: QuickPanelOpenOptions
): QuickPanelContextType {
  if (!parentPanel) return quickPanel

  return {
    ...quickPanel,
    open: (options) => {
      quickPanel.open({
        ...options,
        parentPanel: options.parentPanel ?? parentPanel
      })
    }
  }
}

function getLauncherSearchText(launcher: ComposerToolLauncher) {
  return [
    launcher.label,
    launcher.shortcut,
    launcher.description,
    launcher.tooltip,
    launcher.disabledReason,
    launcher.suffix
  ]
    .map((value) => (typeof value === 'string' ? value : ''))
    .join(' ')
}

function getLauncherDescription(launcher: ComposerToolLauncher) {
  if (launcher.disabled && launcher.disabledReason) {
    return launcher.disabledReason
  }
  return launcher.description
}

function isUnifiedPanelRootSearchItem(item: QuickPanelListItem) {
  return Boolean((item as ComposerUnifiedPanelSortedItem)[ComposerUnifiedPanelRootSearchItemSymbol])
}

function asUnifiedPanelRootSearchItem(item: QuickPanelListItem): QuickPanelListItem {
  return {
    ...item,
    [ComposerUnifiedPanelRootSearchItemSymbol]: true
  } as ComposerUnifiedPanelSortedItem
}

const sortUnifiedQuickPanelItems: QuickPanelSortFn = (items, searchText) => {
  if (!searchText) return items

  return items
    .map((item, index) => ({
      item,
      index,
      score: calculateMatchScore(item, searchText),
      order: (item as ComposerUnifiedPanelSortedItem)[COMPOSER_UNIFIED_PANEL_ORDER_SYMBOL] ?? index
    }))
    .sort((a, b) => b.score - a.score || a.order - b.order || a.index - b.index)
    .map(({ item }) => item)
}

function getUnifiedQuickPanelMatchText(item: QuickPanelListItem) {
  // `filterText`, when set, is the authoritative search field for the item
  // (e.g. skills set it to their name only). Hidden aliases may still expand search.
  if (item.filterText) {
    return item.searchAliases ? `${item.filterText} ${item.searchAliases.join(' ')}` : item.filterText
  }

  const parts: string[] = []
  if (typeof item.label === 'string') parts.push(item.label)
  if (typeof item.description === 'string') parts.push(item.description)
  if (item.searchAliases) parts.push(...item.searchAliases)
  return parts.join(' ')
}

function getPinyinSearchText(matchText: string) {
  const pinyinWords = tinyPinyin.convertToPinyin(matchText, ' ', true).toLowerCase().split(/\s+/).filter(Boolean)
  const pinyinText = pinyinWords.join('')
  const pinyinInitials = pinyinWords.map((word) => word[0] ?? '').join('')
  return `${pinyinText} ${pinyinInitials}`
}

/**
 * Root panel filter: substring match, plus pinyin and pinyin-initial substring
 * matching for Chinese text. Intentionally avoids loose fuzzy subsequence matching
 * so unrelated rows (e.g. Quick Phrases) don't surface for another item's query.
 */
const filterUnifiedQuickPanelItems: QuickPanelFilterFn = (item, searchText, _fuzzyRegex, pinyinCache) => {
  if (!searchText) return !isUnifiedPanelRootSearchItem(item)

  const matchText = getUnifiedQuickPanelMatchText(item).toLowerCase()
  if (!matchText) return false

  const query = searchText.toLowerCase()
  if (matchText.includes(query)) return true

  if (tinyPinyin.isSupported() && /[\u4e00-\u9fa5]/.test(matchText)) {
    let pinyinText = pinyinCache.get(item)
    if (pinyinText === undefined) {
      pinyinText = getPinyinSearchText(matchText)
      pinyinCache.set(item, pinyinText)
    }
    return pinyinText.includes(query)
  }

  return false
}

function launcherSupportsSource(launcher: ComposerToolLauncher, source: ComposerToolLauncherSource) {
  return !launcher.sources || launcher.sources.includes(source)
}

function getLauncherPreferredSource(launcher: ComposerToolLauncher): ComposerToolLauncherSource {
  return launcherSupportsSource(launcher, 'popover') ? 'popover' : 'root-panel'
}

function getUnifiedChildren(launcher: ComposerToolLauncher, seenLauncherIds?: ReadonlySet<string>) {
  return (launcher.submenu ?? []).filter(
    (item) =>
      !item.hidden &&
      !seenLauncherIds?.has(item.id) &&
      (launcherSupportsSource(item, 'popover') || launcherSupportsSource(item, 'root-panel'))
  )
}

function getSectionChildren(launcher: ComposerToolLauncher, source: ComposerToolLauncherSource) {
  return (launcher.submenu ?? []).filter((item) => !item.hidden && launcherSupportsSource(item, source))
}

function createUnifiedPanelActionOptions(options: {
  source: ComposerToolLauncherSource
  inputAdapter?: QuickPanelInputAdapter
  quickPanel: QuickPanelContextType
  parentPanel?: QuickPanelOpenOptions
  queryAnchor?: number
  searchText?: string
  triggerInfo?: QuickPanelTriggerInfo
}) {
  return {
    source: options.source,
    inputAdapter: options.inputAdapter,
    quickPanel: createQuickPanelWithParent(options.quickPanel, options.parentPanel),
    triggerInfo: options.triggerInfo ?? options.quickPanel.triggerInfo ?? { type: 'button' as const },
    parentPanel: options.parentPanel,
    queryAnchor: options.queryAnchor,
    searchText: options.searchText
  }
}

function createUnifiedPanelListItem(
  launcher: ComposerToolLauncher,
  options: {
    source: ComposerToolLauncherSource
    inputAdapter?: QuickPanelInputAdapter
    quickPanel: QuickPanelContextType
    onToolLauncherSelect?: ComposerUnifiedPanelSelectHandler
    getRootPanelOptions?: () => QuickPanelOpenOptions
    ancestorLauncherIds?: ReadonlySet<string>
  }
): QuickPanelListItem {
  const nextAncestorLauncherIds = new Set(options.ancestorLauncherIds)
  nextAncestorLauncherIds.add(launcher.id)
  const children = getUnifiedChildren(launcher, nextAncestorLauncherIds)

  return {
    id: launcher.id,
    label: launcher.label,
    shortcut: launcher.shortcut,
    description: getLauncherDescription(launcher),
    tooltip: launcher.tooltip,
    tooltipAnchor: launcher.tooltipAnchor,
    icon: launcher.icon,
    suffix: launcher.suffix,
    searchAliases: launcher.searchAliases,
    isSelected: launcher.active,
    isMenu: launcher.kind === 'panel' || launcher.kind === 'group' || children.length > 0,
    disabled: launcher.disabled,
    filterText: getLauncherSearchText(launcher),
    action: ({ context, parentPanel: actionParentPanel, queryAnchor, searchText }) => {
      const parentPanel = actionParentPanel ?? options.getRootPanelOptions?.()
      const triggerInfo = context.triggerInfo ?? options.quickPanel.triggerInfo
      const nextQueryAnchor = triggerInfo?.type === 'input' ? undefined : queryAnchor

      if (children.length > 0) {
        openUnifiedPanelSubmenu(launcher, {
          ...options,
          ancestorLauncherIds: nextAncestorLauncherIds,
          parentPanel,
          queryAnchor: nextQueryAnchor
        })
        return
      }

      options.onToolLauncherSelect?.(
        launcher,
        createUnifiedPanelActionOptions({
          ...options,
          parentPanel,
          queryAnchor: nextQueryAnchor,
          searchText,
          triggerInfo
        })
      )
    }
  }
}

function hasLoadingRootSearchItems(launcher: ComposerToolLauncher, ancestors?: ReadonlySet<string>): boolean {
  if (launcher.disabled || ancestors?.has(launcher.id)) return false
  if (launcher.rootSearchLoading) return true
  if (!launcher.submenu?.length) return false
  const seen = new Set(ancestors).add(launcher.id)
  return getUnifiedChildren(launcher, seen).some((child) => hasLoadingRootSearchItems(child, seen))
}

function createUnifiedPanelRootSearchItems(
  launcher: ComposerToolLauncher,
  options: {
    inputAdapter?: QuickPanelInputAdapter
    quickPanel: QuickPanelContextType
    onToolLauncherSelect?: ComposerUnifiedPanelSelectHandler
    getRootPanelOptions?: () => QuickPanelOpenOptions
    ancestorLauncherIds?: ReadonlySet<string>
  }
): QuickPanelListItem[] {
  const ancestorLauncherIds = new Set(options.ancestorLauncherIds)
  if (launcher.disabled || ancestorLauncherIds.has(launcher.id)) return []
  ancestorLauncherIds.add(launcher.id)

  const customPanelItems = (launcher.rootSearchItems ?? [])
    .filter((item) => !item.hidden && !item.disabled && !item.isMenu && Boolean(item.action))
    .map(asUnifiedPanelRootSearchItem)
  const submenuItems = getUnifiedChildren(launcher, ancestorLauncherIds).flatMap((child) => {
    const childAncestorLauncherIds = new Set(ancestorLauncherIds)
    childAncestorLauncherIds.add(child.id)
    const children = getUnifiedChildren(child, childAncestorLauncherIds)
    const childItems =
      (child.kind === 'command' || child.kind === 'dialog') &&
      !child.disabled &&
      Boolean(child.action) &&
      children.length === 0
        ? [
            asUnifiedPanelRootSearchItem(
              createUnifiedPanelListItem(child, {
                ...options,
                ancestorLauncherIds,
                source: getLauncherPreferredSource(child)
              })
            )
          ]
        : []

    return [...childItems, ...createUnifiedPanelRootSearchItems(child, { ...options, ancestorLauncherIds })]
  })

  return [...customPanelItems, ...submenuItems]
}

type UnifiedPanelSubmenuItemOptions = Omit<Parameters<typeof createUnifiedPanelListItem>[1], 'source'>

export function createUnifiedPanelSubmenuItems(
  launcher: ComposerToolLauncher,
  options: UnifiedPanelSubmenuItemOptions
): QuickPanelListItem[] {
  const nextAncestorLauncherIds = new Set(options.ancestorLauncherIds)
  nextAncestorLauncherIds.add(launcher.id)
  return getUnifiedChildren(launcher, nextAncestorLauncherIds).map((child) =>
    createUnifiedPanelListItem(child, {
      ...options,
      ancestorLauncherIds: nextAncestorLauncherIds,
      source: getLauncherPreferredSource(child)
    })
  )
}

function openUnifiedPanelSubmenu(
  launcher: ComposerToolLauncher,
  options: UnifiedPanelSubmenuItemOptions & { parentPanel?: QuickPanelOpenOptions; queryAnchor?: number }
) {
  const childItems = createUnifiedPanelSubmenuItems(launcher, options)
  options.quickPanel.open({
    title: typeof launcher.label === 'string' ? launcher.label : undefined,
    list: childItems,
    symbol: launcher.id,
    // A single-select submenu opens with the keyboard on the current value (active child), so
    // the focused row and the selection check never land on two different rows.
    defaultIndex: childItems.findIndex((child) => child.isSelected && !child.disabled),
    parentPanel: options.parentPanel,
    queryAnchor: options.queryAnchor,
    // A submenu is opened by a selection, so its query starts empty and is typed, not triggered.
    triggerInfo: { type: 'button' },
    trackInputQuery: true,
    consumeQueryOnDismiss: true
  })
}

function createUnifiedSectionItems(
  launchers: readonly ComposerToolLauncher[],
  options: {
    source: ComposerToolLauncherSource
    seenLauncherIds: Set<string>
    excludedLauncherIds?: ReadonlySet<string>
    inputAdapter?: QuickPanelInputAdapter
    quickPanel: QuickPanelContextType
    onToolLauncherSelect?: ComposerUnifiedPanelSelectHandler
    getRootPanelOptions?: () => QuickPanelOpenOptions
  }
) {
  let isLoading = false
  const items = launchers.flatMap((launcher) => {
    if (launcher.hidden || options.seenLauncherIds.has(launcher.id) || options.excludedLauncherIds?.has(launcher.id)) {
      return []
    }

    const children = getSectionChildren(launcher, options.source)
    const supportsSource = launcherSupportsSource(launcher, options.source)

    if (!supportsSource && children.length === 0) return []

    options.seenLauncherIds.add(launcher.id)
    isLoading ||= hasLoadingRootSearchItems(launcher)
    const rootItem = createUnifiedPanelListItem(
      { ...launcher, submenu: getUnifiedChildren(launcher) },
      {
        ...options,
        ancestorLauncherIds: new Set(),
        source: options.source
      }
    )
    const rootSearchItems = createUnifiedPanelRootSearchItems(launcher, {
      ...options,
      ancestorLauncherIds: new Set()
    })

    return [rootItem, ...rootSearchItems]
  })
  return { items, isLoading }
}

function hasUnifiedSectionItems(
  launchers: readonly ComposerToolLauncher[],
  source: ComposerToolLauncherSource,
  seenLauncherIds: Set<string>
) {
  return launchers.some((launcher) => {
    if (launcher.hidden || seenLauncherIds.has(launcher.id)) return false

    const children = getSectionChildren(launcher, source)
    const supportsSource = launcherSupportsSource(launcher, source)

    if (!supportsSource && children.length === 0) return false

    seenLauncherIds.add(launcher.id)
    return true
  })
}

export function hasUnifiedQuickPanelRootContent(
  launchers: readonly ComposerToolLauncher[],
  options: {
    leadingItems?: readonly QuickPanelListItem[]
    additionalItems?: readonly QuickPanelListItem[]
  } = {}
) {
  if ((options.leadingItems?.length ?? 0) > 0) return true
  if ((options.additionalItems?.length ?? 0) > 0) return true

  const seenLauncherIds = new Set<string>()
  return (
    hasUnifiedSectionItems(launchers, 'popover', seenLauncherIds) ||
    hasUnifiedSectionItems(launchers, 'root-panel', seenLauncherIds)
  )
}

export function createUnifiedQuickPanelOpenOptions(
  launchers: readonly ComposerToolLauncher[],
  options: {
    inputAdapter?: QuickPanelInputAdapter
    quickPanel: QuickPanelContextType
    onToolLauncherSelect?: ComposerUnifiedPanelSelectHandler
    title?: string
    leadingItems?: readonly QuickPanelListItem[]
    additionalItems?: readonly QuickPanelListItem[]
    queryAnchor?: number
    triggerInfo?: QuickPanelTriggerInfo
    initialSearchText?: string
    excludedLauncherIds?: ReadonlySet<string>
  }
): QuickPanelOpenOptions {
  const getRootPanelOptions = () =>
    createUnifiedQuickPanelOpenOptions(launchers, {
      ...options
    })
  const seenLauncherIds = new Set<string>()

  const primaryItems = createUnifiedSectionItems(launchers, {
    ...options,
    source: 'popover',
    seenLauncherIds,
    getRootPanelOptions
  })
  // Trailing launchers (e.g. slash commands) render after regular root-panel launchers
  // and caller additional items.
  const commandItems = createUnifiedSectionItems(
    launchers.filter((launcher) => launcher.rootPanelPlacement !== 'trailing'),
    {
      ...options,
      source: 'root-panel',
      seenLauncherIds,
      getRootPanelOptions
    }
  )
  const trailingCommandItems = createUnifiedSectionItems(
    launchers.filter((launcher) => launcher.rootPanelPlacement === 'trailing'),
    {
      ...options,
      source: 'root-panel',
      seenLauncherIds,
      getRootPanelOptions
    }
  )
  // Leading items (e.g. Chat's new-conversation / Agent's new-task shortcuts) go through the same
  // exclusion filter as launchers, so pinning one to the toolbar removes it here too.
  const leadingItems = options.excludedLauncherIds
    ? options.leadingItems?.filter((item) => !item.id || !options.excludedLauncherIds?.has(item.id))
    : options.leadingItems
  const list = [
    ...(leadingItems ?? []),
    ...primaryItems.items,
    ...commandItems.items,
    ...(options.additionalItems ?? []),
    ...trailingCommandItems.items
  ].map((item, order) => ({ ...item, [COMPOSER_UNIFIED_PANEL_ORDER_SYMBOL]: order }))

  return {
    title: options.title,
    list,
    ...(primaryItems.isLoading || commandItems.isLoading || trailingCommandItems.isLoading ? { isLoading: true } : {}),
    symbol: ComposerPanelSymbol.Root,
    queryAnchor: options.queryAnchor,
    triggerInfo: options.triggerInfo ?? { type: 'button' },
    trackInputQuery: true,
    initialSearchText: options.initialSearchText,
    filterFn: filterUnifiedQuickPanelItems,
    sortFn: sortUnifiedQuickPanelItems
  }
}
