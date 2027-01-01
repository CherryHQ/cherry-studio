import { describe, expect, it } from 'vitest'

import {
  activateWorkbenchTabInGroup,
  closeWorkbenchGroup,
  closeWorkbenchTab,
  createInitialWorkbenchDockState,
  ensureAndActivateWorkbenchTab,
  getNewTabKey,
  getTabGroup,
  isGroupShowingLauncher,
  mergeAllTabsToRightGroup,
  moveWorkbenchTabToGroup,
  openWorkbenchNewTab,
  reconcileWorkbenchDockTabs,
  reorderTabsWithinGroup,
  replaceWorkbenchTabInGroup,
  serializeWorkbenchDockState,
  setWorkbenchGroupMaximized
} from '../agentWorkbenchTabLayout'

describe('agentWorkbenchTabLayout', () => {
  it('moves only the dragged/selected tab between right and bottom, keeps siblings intact, and collapses only empty sources', () => {
    let state = createInitialWorkbenchDockState()
    state = reconcileWorkbenchDockTabs(state, ['browser:p1', 'terminal:t1', 'terminal:t2', 'file:notes.md'])
    state = activateWorkbenchTabInGroup(state, 'right', 'browser:p1')

    expect(state.orderByGroup).toEqual({
      right: ['browser:p1', 'terminal:t1', 'terminal:t2', 'file:notes.md'],
      bottom: []
    })
    expect(state.openByGroup).toEqual({ right: true, bottom: false })

    // Move ONLY terminal:t2 to bottom while browser:p1 stays active on right and terminal:t1 stays put
    state = moveWorkbenchTabToGroup(state, 'terminal:t2', 'bottom')
    expect(state.orderByGroup).toEqual({
      right: ['browser:p1', 'terminal:t1', 'file:notes.md'],
      bottom: ['terminal:t2']
    })
    expect(state.activeKeyByGroup).toEqual({
      right: 'browser:p1',
      bottom: 'terminal:t2'
    })
    expect(state.openByGroup).toEqual({ right: true, bottom: true })

    // Move file:notes.md into the existing bottom tab group without disturbing terminal:t2
    state = moveWorkbenchTabToGroup(state, 'file:notes.md', 'bottom')
    expect(state.orderByGroup).toEqual({
      right: ['browser:p1', 'terminal:t1'],
      bottom: ['terminal:t2', 'file:notes.md']
    })
    expect(state.activeKeyByGroup).toEqual({
      right: 'browser:p1',
      bottom: 'file:notes.md'
    })
    expect(state.openByGroup).toEqual({ right: true, bottom: true })

    // Move file:notes.md back to right -> bottom stays open showing terminal:t2
    state = moveWorkbenchTabToGroup(state, 'file:notes.md', 'right')
    expect(state.orderByGroup).toEqual({
      right: ['browser:p1', 'terminal:t1', 'file:notes.md'],
      bottom: ['terminal:t2']
    })
    expect(state.activeKeyByGroup).toEqual({
      right: 'file:notes.md',
      bottom: 'terminal:t2'
    })
    expect(state.openByGroup).toEqual({ right: true, bottom: true })

    // Move terminal:t2 back into right's existing tab group -> bottom collapses when empty
    state = moveWorkbenchTabToGroup(state, 'terminal:t2', 'right')
    expect(state.orderByGroup).toEqual({
      right: ['browser:p1', 'terminal:t1', 'file:notes.md', 'terminal:t2'],
      bottom: []
    })
    expect(state.activeKeyByGroup).toEqual({
      right: 'terminal:t2',
      bottom: null
    })
    expect(state.openByGroup).toEqual({ right: true, bottom: false })
  })

  it('closes individual tabs cleanly and collapses a group when its last tab closes', () => {
    let state = createInitialWorkbenchDockState({
      rightKeys: ['browser:p1'],
      bottomKeys: ['terminal:t1', 'terminal:t2'],
      rightActiveKey: 'browser:p1',
      bottomActiveKey: 'terminal:t2',
      rightOpen: true,
      bottomOpen: true
    })

    state = closeWorkbenchTab(state, 'terminal:t2')
    expect(state.orderByGroup.bottom).toEqual(['terminal:t1'])
    expect(state.activeKeyByGroup.bottom).toBe('terminal:t1')
    expect(state.openByGroup).toEqual({ right: true, bottom: true })

    state = closeWorkbenchTab(state, 'terminal:t1')
    expect(state.orderByGroup.bottom).toEqual([])
    expect(state.activeKeyByGroup.bottom).toBeNull()
    expect(state.openByGroup).toEqual({ right: true, bottom: false })
  })

  it('handles per-group new tab page, in-place replacement, singleton reuse without disturbing opposite group, and persistence stripping', () => {
    let state = createInitialWorkbenchDockState({
      rightKeys: ['browser:p1', 'files'],
      bottomKeys: ['terminal:t1'],
      rightActiveKey: 'browser:p1',
      bottomActiveKey: 'terminal:t1',
      rightOpen: true,
      bottomOpen: true
    })

    // Opening New tab keeps existing tabs intact and activates ephemeral new-tab:right
    state = openWorkbenchNewTab(state, 'right')
    expect(state.orderByGroup.right).toEqual(['browser:p1', 'files', getNewTabKey('right')])
    expect(state.activeKeyByGroup.right).toBe(getNewTabKey('right'))
    expect(isGroupShowingLauncher(state, 'right')).toBe(true)
    expect(isGroupShowingLauncher(state, 'bottom')).toBe(false)

    // Serializing strips ephemeral new-tab entries and falls back to surviving real tab
    const serializedWithNewTab = serializeWorkbenchDockState(state)
    expect(serializedWithNewTab.rightKeys).toEqual(['browser:p1', 'files'])
    expect(serializedWithNewTab.rightActiveKey).toBe('browser:p1')
    expect(
      serializeWorkbenchDockState({
        ...state,
        activeKeyByGroup: { ...state.activeKeyByGroup, right: null },
        openByGroup: { ...state.openByGroup, right: false }
      }).rightActiveKey
    ).toBeNull()

    // Selecting an existing opposite-group singleton from new-tab:right closes new-tab:right and focuses bottom without moving it
    state = replaceWorkbenchTabInGroup(state, 'right', getNewTabKey('right'), 'terminal:t1')
    expect(state.orderByGroup).toEqual({ right: ['browser:p1', 'files'], bottom: ['terminal:t1'] })
    expect(state.activeKeyByGroup).toEqual({ right: 'files', bottom: 'terminal:t1' })
    expect(state.lastFocusedGroup).toBe('bottom')

    // Opening new-tab:right and creating a new instance replaces new-tab:right in-place
    state = openWorkbenchNewTab(state, 'right')
    state = replaceWorkbenchTabInGroup(state, 'right', getNewTabKey('right'), 'terminal:t2', { forceTargetGroup: true })
    expect(state.orderByGroup.right).toEqual(['browser:p1', 'files', 'terminal:t2'])
    expect(state.activeKeyByGroup.right).toBe('terminal:t2')

    state = setWorkbenchGroupMaximized(state, 'bottom', true)
    expect(state.maximizedGroup).toBe('bottom')

    state = reorderTabsWithinGroup(state, 'right', ['files', 'browser:p1', 'terminal:t2'])
    expect(state.orderByGroup.right).toEqual(['files', 'browser:p1', 'terminal:t2'])

    state = ensureAndActivateWorkbenchTab(state, 'terminal:t1', 'right')
    expect(getTabGroup(state, 'terminal:t1')).toBe('bottom')

    state = mergeAllTabsToRightGroup(state)
    expect(state.orderByGroup).toEqual({ right: ['files', 'browser:p1', 'terminal:t2', 'terminal:t1'], bottom: [] })
    expect(state.openByGroup).toEqual({ right: true, bottom: false })

    const serialized = serializeWorkbenchDockState(state)
    const rehydrated = createInitialWorkbenchDockState(serialized)
    expect(rehydrated.orderByGroup.right).toEqual(['files', 'browser:p1', 'terminal:t2', 'terminal:t1'])

    // Opening zero-tab launcher uses empty group without adding a new-tab pill
    const emptyState = openWorkbenchNewTab(createInitialWorkbenchDockState(), 'right')
    expect(emptyState.orderByGroup.right).toEqual([])
    expect(isGroupShowingLauncher(emptyState, 'right')).toBe(true)

    // Discovering a background tab while zero-tab launcher is open preserves launcher via new-tab:right
    const afterBackgroundTab = reconcileWorkbenchDockTabs(emptyState, ['terminal:t1'])
    expect(afterBackgroundTab.orderByGroup.right).toEqual(['terminal:t1', getNewTabKey('right')])
    expect(afterBackgroundTab.activeKeyByGroup.right).toBe(getNewTabKey('right'))
    expect(isGroupShowingLauncher(afterBackgroundTab, 'right')).toBe(true)

    state = closeWorkbenchGroup(state, 'right')
    expect(state.openByGroup).toEqual({ right: false, bottom: false })
  })

  it('restores cached maximized group and conversation selection only when that group is open', () => {
    const saved = {
      rightKeys: ['changes'],
      bottomKeys: ['terminal:t1'],
      rightActiveKey: 'changes',
      bottomActiveKey: 'terminal:t1',
      rightOpen: true,
      bottomOpen: false
    }

    const restoredRight = createInitialWorkbenchDockState(saved, {
      maximizedGroup: 'right',
      conversationSelected: true
    })
    expect(restoredRight.maximizedGroup).toBe('right')
    expect(restoredRight.conversationSelected).toBe(true)
    expect(restoredRight.lastFocusedGroup).toBe('right')

    const ignoredClosedBottom = createInitialWorkbenchDockState(saved, {
      maximizedGroup: 'bottom',
      conversationSelected: true
    })
    expect(ignoredClosedBottom.maximizedGroup).toBeNull()
    expect(ignoredClosedBottom.conversationSelected).toBe(false)

    // Losing maximization clears conversationSelected across layout reducers.
    const afterNewTab = openWorkbenchNewTab(restoredRight, 'right')
    expect(afterNewTab.maximizedGroup).toBeNull()
    expect(afterNewTab.conversationSelected).toBe(false)

    const afterCloseGroup = closeWorkbenchGroup(restoredRight, 'right')
    expect(afterCloseGroup.maximizedGroup).toBeNull()
    expect(afterCloseGroup.conversationSelected).toBe(false)

    const afterReconcileEmpty = reconcileWorkbenchDockTabs(restoredRight, [])
    expect(afterReconcileEmpty.maximizedGroup).toBeNull()
    expect(afterReconcileEmpty.conversationSelected).toBe(false)
  })
})
