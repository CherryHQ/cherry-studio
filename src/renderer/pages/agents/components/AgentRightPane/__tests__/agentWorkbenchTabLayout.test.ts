import { describe, expect, it } from 'vitest'

import {
  activateWorkbenchTabInGroup,
  closeWorkbenchGroup,
  closeWorkbenchTab,
  createInitialWorkbenchDockState,
  ensureAndActivateWorkbenchTab,
  getTabGroup,
  mergeAllTabsToRightGroup,
  moveWorkbenchTabToGroup,
  openWorkbenchLauncherForGroup,
  reconcileWorkbenchDockTabs,
  reorderTabsWithinGroup,
  returnFromWorkbenchLauncherInGroup,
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

  it('handles per-group launcher, maximize/restore, within-group reorder, and mergeAllTabsToRightGroup', () => {
    let state = createInitialWorkbenchDockState({
      rightKeys: ['browser:p1', 'files'],
      bottomKeys: ['terminal:t1'],
      rightActiveKey: 'browser:p1',
      bottomActiveKey: 'terminal:t1',
      rightOpen: true,
      bottomOpen: true
    })

    state = openWorkbenchLauncherForGroup(state, 'right')
    expect(state.launcherGroup).toBe('right')
    state = returnFromWorkbenchLauncherInGroup(state, 'right')
    expect(state.launcherGroup).toBeNull()
    expect(state.activeKeyByGroup.right).toBe('browser:p1')

    state = setWorkbenchGroupMaximized(state, 'bottom', true)
    expect(state.maximizedGroup).toBe('bottom')

    state = reorderTabsWithinGroup(state, 'right', ['files', 'browser:p1'])
    expect(state.orderByGroup.right).toEqual(['files', 'browser:p1'])

    state = ensureAndActivateWorkbenchTab(state, 'terminal:t1', 'right')
    expect(getTabGroup(state, 'terminal:t1')).toBe('bottom')

    state = mergeAllTabsToRightGroup(state)
    expect(state.orderByGroup).toEqual({ right: ['files', 'browser:p1', 'terminal:t1'], bottom: [] })
    expect(state.openByGroup).toEqual({ right: true, bottom: false })

    const serialized = serializeWorkbenchDockState(state)
    const rehydrated = createInitialWorkbenchDockState(serialized)
    expect(rehydrated.orderByGroup.right).toEqual(['files', 'browser:p1', 'terminal:t1'])

    state = closeWorkbenchGroup(state, 'right')
    expect(state.openByGroup).toEqual({ right: false, bottom: false })
  })
})
