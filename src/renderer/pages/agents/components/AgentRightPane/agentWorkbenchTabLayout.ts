export type WorkbenchDockGroup = 'right' | 'bottom'

export interface PersistedSessionTabGroups {
  readonly rightKeys?: readonly string[]
  readonly bottomKeys?: readonly string[]
  readonly rightActiveKey?: string | null
  readonly bottomActiveKey?: string | null
  readonly rightOpen?: boolean
  readonly bottomOpen?: boolean
}

export interface CachedSessionMaximizedState {
  readonly maximizedGroup: WorkbenchDockGroup | null
  readonly conversationSelected?: boolean
}

export const WORKBENCH_NEW_TAB_PREFIX = 'new-tab:'

export function getNewTabKey(group: WorkbenchDockGroup): string {
  return `${WORKBENCH_NEW_TAB_PREFIX}${group}`
}

export function isNewTabKey(
  tabKey: string | null | undefined
): tabKey is `${typeof WORKBENCH_NEW_TAB_PREFIX}${string}` {
  return typeof tabKey === 'string' && tabKey.startsWith(WORKBENCH_NEW_TAB_PREFIX)
}

export interface WorkbenchDockState {
  readonly orderByGroup: {
    readonly right: readonly string[]
    readonly bottom: readonly string[]
  }
  readonly activeKeyByGroup: {
    readonly right: string | null
    readonly bottom: string | null
  }
  readonly openByGroup: {
    readonly right: boolean
    readonly bottom: boolean
  }
  /** Presentation only. Keep the selected resource for restoring the split layout. */
  readonly conversationSelected?: boolean
  readonly maximizedGroup: WorkbenchDockGroup | null
  readonly lastFocusedGroup: WorkbenchDockGroup
  readonly preferredOpenGroups: {
    readonly right: boolean
    readonly bottom: boolean
  }
}

export function isGroupShowingLauncher(state: WorkbenchDockState, group: WorkbenchDockGroup): boolean {
  return (
    state.openByGroup[group] && (state.orderByGroup[group].length === 0 || isNewTabKey(state.activeKeyByGroup[group]))
  )
}

export function oppositeDockGroup(group: WorkbenchDockGroup): WorkbenchDockGroup {
  return group === 'right' ? 'bottom' : 'right'
}

function dedupeKeys(keys: readonly string[] | undefined): string[] {
  if (!Array.isArray(keys)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const key of keys) {
    if (typeof key !== 'string' || key.length === 0 || seen.has(key)) continue
    seen.add(key)
    result.push(key)
  }
  return result
}

function stripEphemeralKeys(keys: readonly string[] | undefined): string[] {
  return dedupeKeys(keys).filter((key) => !isNewTabKey(key))
}

export function createInitialWorkbenchDockState(
  saved?: PersistedSessionTabGroups | null,
  savedMaximized?: CachedSessionMaximizedState | null
): WorkbenchDockState {
  const rightKeys = stripEphemeralKeys(saved?.rightKeys)
  const rightSet = new Set(rightKeys)
  const bottomKeys = stripEphemeralKeys(saved?.bottomKeys).filter((key) => !rightSet.has(key))

  const rightActive =
    saved?.rightActiveKey && !isNewTabKey(saved.rightActiveKey) && rightKeys.includes(saved.rightActiveKey)
      ? saved.rightActiveKey
      : (rightKeys[0] ?? null)
  const bottomActive =
    saved?.bottomActiveKey && !isNewTabKey(saved.bottomActiveKey) && bottomKeys.includes(saved.bottomActiveKey)
      ? saved.bottomActiveKey
      : (bottomKeys[0] ?? null)

  const rightOpen = Boolean(saved?.rightOpen && rightKeys.length > 0)
  const bottomOpen = Boolean(saved?.bottomOpen && bottomKeys.length > 0)
  const maximizedGroup: WorkbenchDockGroup | null =
    savedMaximized?.maximizedGroup === 'right' && rightOpen
      ? 'right'
      : savedMaximized?.maximizedGroup === 'bottom' && bottomOpen
        ? 'bottom'
        : null
  const conversationSelected = Boolean(maximizedGroup && savedMaximized?.conversationSelected)

  return {
    orderByGroup: { right: rightKeys, bottom: bottomKeys },
    activeKeyByGroup: { right: rightActive, bottom: bottomActive },
    openByGroup: { right: rightOpen, bottom: bottomOpen },
    conversationSelected,
    maximizedGroup,
    lastFocusedGroup: maximizedGroup ?? (bottomOpen && !rightOpen ? 'bottom' : 'right'),
    preferredOpenGroups: { right: rightOpen, bottom: bottomOpen }
  }
}

export function serializeWorkbenchDockState(state: WorkbenchDockState): PersistedSessionTabGroups {
  const rightKeys = stripEphemeralKeys(state.orderByGroup.right)
  const bottomKeys = stripEphemeralKeys(state.orderByGroup.bottom)
  const rightActiveKey =
    state.activeKeyByGroup.right && rightKeys.includes(state.activeKeyByGroup.right)
      ? state.activeKeyByGroup.right
      : isNewTabKey(state.activeKeyByGroup.right)
        ? (rightKeys[0] ?? null)
        : null
  const bottomActiveKey =
    state.activeKeyByGroup.bottom && bottomKeys.includes(state.activeKeyByGroup.bottom)
      ? state.activeKeyByGroup.bottom
      : isNewTabKey(state.activeKeyByGroup.bottom)
        ? (bottomKeys[0] ?? null)
        : null
  return {
    rightKeys,
    bottomKeys,
    rightActiveKey,
    bottomActiveKey,
    rightOpen: state.openByGroup.right && rightKeys.length > 0,
    bottomOpen: state.openByGroup.bottom && bottomKeys.length > 0
  }
}

export function getTabGroup(state: WorkbenchDockState, tabKey: string): WorkbenchDockGroup | null {
  if (state.orderByGroup.bottom.includes(tabKey)) return 'bottom'
  if (state.orderByGroup.right.includes(tabKey)) return 'right'
  return null
}

/**
 * Syncs open resource tab keys into right/bottom groups while preserving each tab's
 * current dock group, collapsing any source group that becomes empty, and placing
 * newly discovered keys in the requested default group.
 */
export function reconcileWorkbenchDockTabs(
  state: WorkbenchDockState,
  availableKeys: readonly string[],
  savedPlacement?: PersistedSessionTabGroups | null,
  newKeyTargetGroup: WorkbenchDockGroup = 'right'
): WorkbenchDockState {
  const availableSet = new Set(availableKeys)
  const savedBottomSet = new Set(dedupeKeys(savedPlacement?.bottomKeys))
  const nextRight: string[] = []
  const nextBottom: string[] = []
  const placed = new Set<string>()

  for (const key of state.orderByGroup.right) {
    if ((!availableSet.has(key) && !isNewTabKey(key)) || placed.has(key)) continue
    placed.add(key)
    nextRight.push(key)
  }
  for (const key of state.orderByGroup.bottom) {
    if ((!availableSet.has(key) && !isNewTabKey(key)) || placed.has(key)) continue
    placed.add(key)
    nextBottom.push(key)
  }

  for (const key of availableKeys) {
    if (placed.has(key)) continue
    placed.add(key)
    const target = savedBottomSet.has(key) ? 'bottom' : newKeyTargetGroup
    if (target === 'bottom') nextBottom.push(key)
    else nextRight.push(key)
  }

  const rightWasEmptyLauncher =
    state.openByGroup.right && state.orderByGroup.right.length === 0 && state.activeKeyByGroup.right === null
  const bottomWasEmptyLauncher =
    state.openByGroup.bottom && state.orderByGroup.bottom.length === 0 && state.activeKeyByGroup.bottom === null

  if (rightWasEmptyLauncher && nextRight.length > 0) {
    const newTabKey = getNewTabKey('right')
    if (!nextRight.includes(newTabKey)) nextRight.push(newTabKey)
  }
  if (bottomWasEmptyLauncher && nextBottom.length > 0) {
    const newTabKey = getNewTabKey('bottom')
    if (!nextBottom.includes(newTabKey)) nextBottom.push(newTabKey)
  }

  const resolveActive = (
    groupKeys: readonly string[],
    currentActive: string | null,
    preferred?: string | null,
    allowFallback = true
  ) => {
    if (currentActive && groupKeys.includes(currentActive)) return currentActive
    if (preferred && groupKeys.includes(preferred)) return preferred
    return allowFallback ? (groupKeys[0] ?? null) : null
  }

  const nextRightActive =
    rightWasEmptyLauncher && nextRight.length > 0
      ? getNewTabKey('right')
      : resolveActive(
          nextRight,
          state.activeKeyByGroup.right,
          savedPlacement?.rightActiveKey,
          state.openByGroup.right || state.preferredOpenGroups.right
        )
  const nextBottomActive =
    bottomWasEmptyLauncher && nextBottom.length > 0
      ? getNewTabKey('bottom')
      : resolveActive(
          nextBottom,
          state.activeKeyByGroup.bottom,
          savedPlacement?.bottomActiveKey,
          state.openByGroup.bottom || state.preferredOpenGroups.bottom
        )

  const rightOpen =
    nextRight.length > 0 ? state.openByGroup.right : state.openByGroup.right && state.orderByGroup.right.length === 0
  const bottomOpen =
    nextBottom.length > 0
      ? state.openByGroup.bottom
      : state.openByGroup.bottom && state.orderByGroup.bottom.length === 0

  const maximizedGroup =
    state.maximizedGroup === 'right' && rightOpen
      ? 'right'
      : state.maximizedGroup === 'bottom' && bottomOpen
        ? 'bottom'
        : null
  const conversationSelected = Boolean(maximizedGroup && state.conversationSelected)

  const unchanged =
    nextRight.length === state.orderByGroup.right.length &&
    nextBottom.length === state.orderByGroup.bottom.length &&
    nextRight.every((key, i) => key === state.orderByGroup.right[i]) &&
    nextBottom.every((key, i) => key === state.orderByGroup.bottom[i]) &&
    nextRightActive === state.activeKeyByGroup.right &&
    nextBottomActive === state.activeKeyByGroup.bottom &&
    rightOpen === state.openByGroup.right &&
    bottomOpen === state.openByGroup.bottom &&
    maximizedGroup === state.maximizedGroup &&
    conversationSelected === Boolean(state.conversationSelected)

  if (unchanged) return state

  return {
    ...state,
    orderByGroup: { right: nextRight, bottom: nextBottom },
    activeKeyByGroup: { right: nextRightActive, bottom: nextBottomActive },
    openByGroup: { right: rightOpen, bottom: bottomOpen },
    conversationSelected,
    maximizedGroup,
    preferredOpenGroups: {
      right: nextRight.length > 0 ? rightOpen : false,
      bottom: nextBottom.length > 0 ? bottomOpen : false
    }
  }
}

/**
 * Moves a single tab instance to `targetGroup`, opening the target group, activating
 * the moved tab there, leaving all sibling tabs intact, and collapsing the source
 * group only if its last tab moved out.
 */
export function moveWorkbenchTabToGroup(
  state: WorkbenchDockState,
  tabKey: string,
  targetGroup: WorkbenchDockGroup,
  options?: { insertIndex?: number }
): WorkbenchDockState {
  const sourceGroup = getTabGroup(state, tabKey) ?? targetGroup
  const sourceList = [...state.orderByGroup[sourceGroup]]
  const oldIndex = sourceList.indexOf(tabKey)

  if (sourceGroup === targetGroup && oldIndex !== -1) {
    const filtered = sourceList.filter((key) => key !== tabKey)
    const rawIdx = options?.insertIndex ?? filtered.length
    const clampedIdx = Math.max(0, Math.min(filtered.length, rawIdx))
    filtered.splice(clampedIdx, 0, tabKey)

    const nextOpen = { ...state.openByGroup, [targetGroup]: true }
    return {
      ...state,
      conversationSelected: false,
      orderByGroup: { ...state.orderByGroup, [targetGroup]: filtered },
      activeKeyByGroup: { ...state.activeKeyByGroup, [targetGroup]: tabKey },
      openByGroup: nextOpen,
      lastFocusedGroup: targetGroup,
      preferredOpenGroups: nextOpen
    }
  }

  const nextSource = oldIndex === -1 ? sourceList : sourceList.filter((key) => key !== tabKey)
  const targetList = state.orderByGroup[targetGroup].filter((key) => key !== tabKey)
  const rawIdx = options?.insertIndex ?? targetList.length
  const clampedIdx = Math.max(0, Math.min(targetList.length, rawIdx))
  targetList.splice(clampedIdx, 0, tabKey)

  const sourceWillCollapse = nextSource.length === 0
  let nextSourceActive = state.activeKeyByGroup[sourceGroup]
  if (sourceWillCollapse) {
    nextSourceActive = null
  } else if (nextSourceActive === tabKey) {
    nextSourceActive =
      nextSource[Math.min(oldIndex >= 0 ? oldIndex : 0, nextSource.length - 1)] ?? nextSource[0] ?? null
  }

  const nextOpen = {
    ...state.openByGroup,
    [sourceGroup]: sourceWillCollapse ? false : state.openByGroup[sourceGroup],
    [targetGroup]: true
  }

  const nextMaximized = sourceWillCollapse && state.maximizedGroup === sourceGroup ? null : state.maximizedGroup

  return {
    ...state,
    conversationSelected: false,
    orderByGroup: {
      ...state.orderByGroup,
      [sourceGroup]: nextSource,
      [targetGroup]: targetList
    },
    activeKeyByGroup: {
      ...state.activeKeyByGroup,
      [sourceGroup]: nextSourceActive,
      [targetGroup]: tabKey
    },
    openByGroup: nextOpen,
    maximizedGroup: nextMaximized,
    lastFocusedGroup: targetGroup,
    preferredOpenGroups: nextOpen
  }
}

export function activateWorkbenchTabInGroup(
  state: WorkbenchDockState,
  group: WorkbenchDockGroup,
  tabKey: string
): WorkbenchDockState {
  const existingGroup = getTabGroup(state, tabKey)
  if (existingGroup && existingGroup !== group) {
    return moveWorkbenchTabToGroup(state, tabKey, group)
  }

  const currentList = state.orderByGroup[group]
  const nextList = currentList.includes(tabKey) ? currentList : [...currentList, tabKey]
  const nextOpen = { ...state.openByGroup, [group]: true }
  const nextMaximized = state.maximizedGroup && state.maximizedGroup !== group ? null : state.maximizedGroup

  return {
    ...state,
    conversationSelected: false,
    orderByGroup: { ...state.orderByGroup, [group]: nextList },
    activeKeyByGroup: { ...state.activeKeyByGroup, [group]: tabKey },
    openByGroup: nextOpen,
    maximizedGroup: nextMaximized,
    lastFocusedGroup: group,
    preferredOpenGroups: nextOpen
  }
}

/**
 * Ensures `tabKey` is visible: if already in either group, opens and activates it
 * in its owning group; if brand-new, places it in `preferredGroup`.
 */
export function ensureAndActivateWorkbenchTab(
  state: WorkbenchDockState,
  tabKey: string,
  preferredGroup: WorkbenchDockGroup = 'right'
): WorkbenchDockState {
  const owner = getTabGroup(state, tabKey) ?? preferredGroup
  return activateWorkbenchTabInGroup(state, owner, tabKey)
}

export function reorderTabsWithinGroup(
  state: WorkbenchDockState,
  group: WorkbenchDockGroup,
  nextKeys: readonly string[]
): WorkbenchDockState {
  const allowed = new Set(state.orderByGroup[group])
  const filtered = dedupeKeys(nextKeys).filter((key) => allowed.has(key))
  for (const existing of state.orderByGroup[group]) {
    if (!filtered.includes(existing)) filtered.push(existing)
  }
  return {
    ...state,
    orderByGroup: { ...state.orderByGroup, [group]: filtered }
  }
}

export function closeWorkbenchTab(state: WorkbenchDockState, tabKey: string): WorkbenchDockState {
  const group = getTabGroup(state, tabKey)
  if (!group) return state

  const oldList = state.orderByGroup[group]
  const idx = oldList.indexOf(tabKey)
  const nextList = oldList.filter((key) => key !== tabKey)
  const nextActive =
    nextList.length === 0
      ? null
      : state.activeKeyByGroup[group] === tabKey
        ? (nextList[Math.min(idx, nextList.length - 1)] ?? nextList[0] ?? null)
        : state.activeKeyByGroup[group]

  const empty = nextList.length === 0
  const nextOpen = {
    ...state.openByGroup,
    [group]: empty ? false : state.openByGroup[group]
  }
  const nextMaximized = empty && state.maximizedGroup === group ? null : state.maximizedGroup

  return {
    ...state,
    orderByGroup: { ...state.orderByGroup, [group]: nextList },
    activeKeyByGroup: { ...state.activeKeyByGroup, [group]: nextActive },
    openByGroup: nextOpen,
    conversationSelected: Boolean(nextMaximized && state.conversationSelected),
    maximizedGroup: nextMaximized,
    preferredOpenGroups: nextOpen
  }
}

export function openWorkbenchNewTab(state: WorkbenchDockState, group: WorkbenchDockGroup): WorkbenchDockState {
  const nextOpen = { ...state.openByGroup, [group]: true }
  const nextMaximized = state.maximizedGroup === group ? null : state.maximizedGroup
  const nextConversationSelected = Boolean(nextMaximized && state.conversationSelected)
  const currentList = state.orderByGroup[group]
  if (currentList.length === 0) {
    return {
      ...state,
      openByGroup: nextOpen,
      conversationSelected: nextConversationSelected,
      maximizedGroup: nextMaximized,
      lastFocusedGroup: group,
      preferredOpenGroups: nextOpen
    }
  }
  const newTabKey = getNewTabKey(group)
  const nextList = currentList.includes(newTabKey) ? currentList : [...currentList, newTabKey]
  return {
    ...state,
    orderByGroup: { ...state.orderByGroup, [group]: nextList },
    activeKeyByGroup: { ...state.activeKeyByGroup, [group]: newTabKey },
    openByGroup: nextOpen,
    conversationSelected: nextConversationSelected,
    maximizedGroup: nextMaximized,
    lastFocusedGroup: group,
    preferredOpenGroups: nextOpen
  }
}

export function replaceWorkbenchTabInGroup(
  state: WorkbenchDockState,
  group: WorkbenchDockGroup,
  oldTabKey: string | null | undefined,
  newTabKey: string,
  options?: { readonly forceTargetGroup?: boolean }
): WorkbenchDockState {
  const existingGroup = getTabGroup(state, newTabKey)
  if (existingGroup && existingGroup !== group && !options?.forceTargetGroup) {
    const cleaned =
      oldTabKey && oldTabKey !== newTabKey && isNewTabKey(oldTabKey) ? closeWorkbenchTab(state, oldTabKey) : state
    return activateWorkbenchTabInGroup(cleaned, existingGroup, newTabKey)
  }

  let working = state
  if (existingGroup && existingGroup !== group && options?.forceTargetGroup) {
    working = moveWorkbenchTabToGroup(state, newTabKey, group)
  }

  const currentList = working.orderByGroup[group]
  const oldIdx = oldTabKey ? currentList.indexOf(oldTabKey) : -1
  let nextList: string[]
  if (currentList.includes(newTabKey)) {
    const newIdx = currentList.indexOf(newTabKey)
    if (
      options?.forceTargetGroup &&
      oldIdx >= 0 &&
      oldTabKey !== newTabKey &&
      isNewTabKey(oldTabKey) &&
      newIdx > oldIdx
    ) {
      const stripped = currentList.filter((key) => key !== newTabKey)
      const insertAt = stripped.indexOf(oldTabKey)
      if (insertAt >= 0) stripped[insertAt] = newTabKey
      else stripped.push(newTabKey)
      nextList = stripped
    } else {
      nextList =
        oldTabKey && oldTabKey !== newTabKey ? currentList.filter((key) => key !== oldTabKey) : [...currentList]
    }
  } else if (oldIdx >= 0) {
    nextList = [...currentList]
    nextList[oldIdx] = newTabKey
  } else {
    nextList = [...currentList, newTabKey]
  }

  const nextOpen = { ...working.openByGroup, [group]: true }
  return {
    ...working,
    conversationSelected: false,
    orderByGroup: { ...working.orderByGroup, [group]: nextList },
    activeKeyByGroup: { ...working.activeKeyByGroup, [group]: newTabKey },
    openByGroup: nextOpen,
    maximizedGroup: working.maximizedGroup === group && isNewTabKey(newTabKey) ? null : working.maximizedGroup,
    lastFocusedGroup: group,
    preferredOpenGroups: nextOpen
  }
}

export function closeWorkbenchGroup(state: WorkbenchDockState, group: WorkbenchDockGroup): WorkbenchDockState {
  const cleanList = stripEphemeralKeys(state.orderByGroup[group])
  const nextActive =
    state.activeKeyByGroup[group] && cleanList.includes(state.activeKeyByGroup[group])
      ? state.activeKeyByGroup[group]
      : isNewTabKey(state.activeKeyByGroup[group])
        ? (cleanList[0] ?? null)
        : null
  const nextOpen = { ...state.openByGroup, [group]: false }
  const nextMaximized = state.maximizedGroup === group ? null : state.maximizedGroup
  const nextPreferred =
    nextOpen.right || nextOpen.bottom
      ? nextOpen
      : {
          right: group === 'right' || stripEphemeralKeys(state.orderByGroup.right).length > 0,
          bottom: group === 'bottom'
        }
  return {
    ...state,
    orderByGroup: { ...state.orderByGroup, [group]: cleanList },
    activeKeyByGroup: { ...state.activeKeyByGroup, [group]: nextActive },
    openByGroup: nextOpen,
    conversationSelected: Boolean(nextMaximized && state.conversationSelected),
    maximizedGroup: nextMaximized,
    lastFocusedGroup: nextOpen[oppositeDockGroup(group)] ? oppositeDockGroup(group) : group,
    preferredOpenGroups: nextPreferred
  }
}

export function setWorkbenchGroupMaximized(
  state: WorkbenchDockState,
  group: WorkbenchDockGroup,
  maximized: boolean
): WorkbenchDockState {
  if (maximized && !state.openByGroup[group]) return state
  return {
    ...state,
    conversationSelected: false,
    maximizedGroup: maximized ? group : state.maximizedGroup === group ? null : state.maximizedGroup
  }
}

/**
 * Restores all open tabs into the right group without closing any underlying live
 * resources, collapsing bottom cleanly (used by Restore defaults).
 */
export function mergeAllTabsToRightGroup(state: WorkbenchDockState): WorkbenchDockState {
  const keepNewTab = isNewTabKey(state.activeKeyByGroup.right) || isNewTabKey(state.activeKeyByGroup.bottom)
  const baseRight = stripEphemeralKeys([...state.orderByGroup.right, ...state.orderByGroup.bottom])
  const anyWasOpen = state.openByGroup.right || state.openByGroup.bottom
  const mergedRight = keepNewTab && baseRight.length > 0 ? [...baseRight, getNewTabKey('right')] : baseRight
  const nextActiveRight =
    keepNewTab && baseRight.length > 0
      ? getNewTabKey('right')
      : state.activeKeyByGroup.right && baseRight.includes(state.activeKeyByGroup.right)
        ? state.activeKeyByGroup.right
        : state.activeKeyByGroup.bottom && baseRight.includes(state.activeKeyByGroup.bottom)
          ? state.activeKeyByGroup.bottom
          : (baseRight[0] ?? null)
  const nextOpen = {
    right: anyWasOpen,
    bottom: false
  }

  const nextMaximized = state.maximizedGroup ? 'right' : null

  return {
    ...state,
    orderByGroup: { right: mergedRight, bottom: [] },
    activeKeyByGroup: { right: nextActiveRight, bottom: null },
    openByGroup: nextOpen,
    conversationSelected: Boolean(nextMaximized && state.conversationSelected),
    maximizedGroup: nextMaximized,
    lastFocusedGroup: 'right',
    preferredOpenGroups: { right: nextOpen.right && baseRight.length > 0, bottom: false }
  }
}
