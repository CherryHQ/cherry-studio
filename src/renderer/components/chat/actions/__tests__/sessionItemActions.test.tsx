import { describe, expect, it, vi } from 'vitest'

import { executeSessionMenuAction, resolveSessionMenuActions, type SessionActionContext } from '../sessionItemActions'

const t = ((key: string) => key) as SessionActionContext['t']

const exportMenuOptions: SessionActionContext['exportMenuOptions'] = {
  docx: true,
  image: true,
  joplin: true,
  markdown: true,
  markdown_reason: true,
  notion: true,
  obsidian: true,
  plain_text: true,
  siyuan: true,
  yuque: true
}

function createSessionActionFixture(overrides: Partial<SessionActionContext> = {}): SessionActionContext {
  return {
    exportMenuOptions,
    isActiveInCurrentTab: false,
    onAutoRename: vi.fn(),
    onCopyId: vi.fn(),
    onCopyImage: vi.fn(),
    onCopyMarkdown: vi.fn(),
    onCopyPlainText: vi.fn(),
    onCopyTitle: vi.fn(),
    onCopyWorkspacePath: vi.fn(),
    onDelete: vi.fn(),
    onExportImage: vi.fn(),
    onExportJoplin: vi.fn(),
    onExportMarkdown: vi.fn(),
    onExportMarkdownReason: vi.fn(),
    onExportNotion: vi.fn(),
    onExportObsidian: vi.fn(),
    onExportSiyuan: vi.fn(),
    onExportWord: vi.fn(),
    onExportYuque: vi.fn(),
    onSaveToKnowledge: vi.fn(),
    onSaveToNotes: vi.fn(),
    onSetPanePosition: vi.fn(),
    panePosition: 'left',
    pinned: false,
    sessionName: 'Session title',
    startEdit: vi.fn(),
    t,
    ...overrides
  }
}

describe('session item actions', () => {
  it('resolves pin label from pinned state and executes callbacks without agent editing', async () => {
    const onTogglePin = vi.fn()
    const startEdit = vi.fn()
    const actionContext = createSessionActionFixture({
      onTogglePin,
      pinned: true,
      startEdit
    })
    const actions = resolveSessionMenuActions(actionContext)

    const renameAction = actions.find((action) => action.id === 'session.rename')
    const pinAction = actions.find((action) => action.id === 'session.toggle-pin')
    await executeSessionMenuAction(renameAction as (typeof actions)[number], actionContext)
    await executeSessionMenuAction(pinAction as (typeof actions)[number], actionContext)

    expect(startEdit).toHaveBeenCalledWith('Session title')
    expect(onTogglePin).toHaveBeenCalled()
  })

  it('keeps ordinary pinning separate from sidebar shortcuts', async () => {
    const onTogglePin = vi.fn()
    const onToggleSidebar = vi.fn()
    const context = createSessionActionFixture({
      onTogglePin,
      onToggleSidebar,
      pinned: true,
      sidebarPinned: false
    })
    const actions = resolveSessionMenuActions(context)
    const sidebarAction = actions.find((action) => action.id === 'session.toggle-sidebar')

    expect(actions.find((action) => action.id === 'session.toggle-pin')?.label).toBe('agent.session.unpin.title')
    expect(sidebarAction?.label).toBe('launchpad.pin_to_sidebar')

    await executeSessionMenuAction(sidebarAction!, context)
    expect(onToggleSidebar).toHaveBeenCalledOnce()
    expect(onTogglePin).not.toHaveBeenCalled()
  })

  it('keeps open-in-new-window available even when the session is active in the current tab', async () => {
    const onOpenInNewWindow = vi.fn()
    const actionContext = createSessionActionFixture({
      isActiveInCurrentTab: true,
      onOpenInNewWindow
    })
    const actions = resolveSessionMenuActions(actionContext)

    const action = actions.find((candidate) => candidate.id === 'session.open-in-new-window')
    await executeSessionMenuAction(action as (typeof actions)[number], actionContext)
    expect(onOpenInNewWindow).toHaveBeenCalled()
  })

  it('sets the pane position from the position submenu', async () => {
    const onSetPanePosition = vi.fn()
    const actionContext = createSessionActionFixture({ onSetPanePosition })
    const actions = resolveSessionMenuActions(actionContext)
    const positionAction = actions.find((action) => action.id === 'session.position')
    const rightAction = positionAction?.children.find((action) => action.id === 'session.position-right')

    expect(rightAction?.availability.enabled).toBe(true)

    await executeSessionMenuAction(rightAction as (typeof actions)[number], actionContext)

    expect(onSetPanePosition).toHaveBeenCalledWith('right')
  })

  it('sets the pane position back to left from the right pane state', async () => {
    const onSetPanePosition = vi.fn()
    const actionContext = createSessionActionFixture({ onSetPanePosition, panePosition: 'right' })
    const actions = resolveSessionMenuActions(actionContext)
    const positionAction = actions.find((action) => action.id === 'session.position')
    const leftAction = positionAction?.children.find((action) => action.id === 'session.position-left')

    expect(leftAction?.availability.enabled).toBe(true)

    await executeSessionMenuAction(leftAction as (typeof actions)[number], actionContext)

    expect(onSetPanePosition).toHaveBeenCalledWith('left')
  })

  it('labels the recoverable action as Archive and runs without a confirmation', async () => {
    const onDelete = vi.fn()
    const context = createSessionActionFixture({ onDelete })
    const actions = resolveSessionMenuActions(context)
    const deleteAction = actions.find((action) => action.id === 'session.delete')

    expect(deleteAction?.label).toBe('common.archive')
    expect(deleteAction?.danger).toBe(false)
    expect(deleteAction?.confirm).toBeUndefined()

    await executeSessionMenuAction(deleteAction!, context)

    expect(onDelete).toHaveBeenCalledOnce()
  })

  it('does not offer permanent deletion in the conversation menu', () => {
    const actions = resolveSessionMenuActions(createSessionActionFixture())
    expect(actions.map((action) => action.id)).not.toContain('session.delete-permanently')
  })

  it('shows permanent delete with the supplied shortcut and deletes only that session', async () => {
    const onDelete = vi.fn()
    const onDeletePermanently = vi.fn()
    const context = createSessionActionFixture({
      onDelete,
      onDeletePermanently,
      permanentDeleteShortcut: 'Ctrl+Backspace'
    })
    const actions = resolveSessionMenuActions(context)
    const permanentDelete = actions.find((action) => action.id === 'session.delete-permanently')

    expect(actions.map((action) => action.id)).toContain('session.delete-permanently')
    expect(permanentDelete?.label).toBe('common.delete_permanently')
    expect(permanentDelete?.danger).toBe(true)
    expect(permanentDelete?.shortcut).toBe('Ctrl+Backspace')
    expect(permanentDelete?.confirm).toBeUndefined()

    await executeSessionMenuAction(permanentDelete!, context)

    expect(onDeletePermanently).toHaveBeenCalledOnce()
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('refuses permanent delete while the session is pinned, busy, or already deleting', async () => {
    const onDelete = vi.fn()
    const onDeletePermanently = vi.fn()
    const ready = createSessionActionFixture({
      onDelete,
      onDeletePermanently,
      permanentDeleteShortcut: 'Ctrl+Backspace'
    })
    const action = resolveSessionMenuActions(ready).find((candidate) => candidate.id === 'session.delete-permanently')

    for (const blocked of [
      createSessionActionFixture({ ...ready, pinned: true }),
      createSessionActionFixture({ ...ready, isBusy: true }),
      createSessionActionFixture({ ...ready, isDeleting: true })
    ]) {
      const visible = resolveSessionMenuActions(blocked).find(
        (candidate) => candidate.id === 'session.delete-permanently'
      )
      if (blocked.pinned) {
        expect(visible).toBeUndefined()
      } else {
        expect(visible?.availability.enabled).toBe(false)
      }
      expect(await executeSessionMenuAction(action!, blocked)).toBe(false)
    }

    expect(onDeletePermanently).not.toHaveBeenCalled()
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('rejects archiving while generation is unsettled', async () => {
    const context = createSessionActionFixture({ isBusy: true })
    for (const action of resolveSessionMenuActions(context).filter((action) => action.group === 'danger')) {
      expect(action.availability.enabled).toBe(false)
      expect(await executeSessionMenuAction(action, context)).toBe(false)
    }
    expect(context.onDelete).not.toHaveBeenCalled()
  })

  it('keeps Save to Notes independent from export and copy preferences', () => {
    const actions = resolveSessionMenuActions(
      createSessionActionFixture({
        exportMenuOptions: {
          ...exportMenuOptions,
          image: false,
          plain_text: false
        }
      })
    )

    expect(actions.map((action) => action.id)).toContain('session.save-notes')

    const copyAction = actions.find((action) => action.id === 'session.copy')
    expect(copyAction?.children.map((action) => action.id)).toEqual([
      'session.copy.markdown',
      'session.copy.title',
      'session.copy.id',
      'session.copy.workspace-path'
    ])

    const exportAction = actions.find((action) => action.id === 'session.export')
    expect(exportAction?.children.map((action) => action.id)).not.toContain('session.export.image')
  })

  it('groups metadata copy items separately and runs their handlers', async () => {
    const onCopyTitle = vi.fn()
    const onCopyId = vi.fn()
    const onCopyWorkspacePath = vi.fn()
    const context = createSessionActionFixture({
      onCopyId,
      onCopyTitle,
      onCopyWorkspacePath
    })
    const copyAction = resolveSessionMenuActions(context).find((action) => action.id === 'session.copy')

    expect(copyAction?.children.map((child) => ({ id: child.id, group: child.group }))).toEqual([
      { id: 'session.copy.image', group: 'content' },
      { id: 'session.copy.markdown', group: 'content' },
      { id: 'session.copy.plain-text', group: 'content' },
      { id: 'session.copy.title', group: 'metadata' },
      { id: 'session.copy.id', group: 'metadata' },
      { id: 'session.copy.workspace-path', group: 'metadata' }
    ])

    for (const child of copyAction?.children.filter((item) => item.group === 'metadata') ?? []) {
      await executeSessionMenuAction(child, context)
    }

    expect(onCopyTitle).toHaveBeenCalledOnce()
    expect(onCopyId).toHaveBeenCalledOnce()
    expect(onCopyWorkspacePath).toHaveBeenCalledOnce()
  })

  it('omits workspace path copy when no workspace path callback is provided', () => {
    const context = createSessionActionFixture({
      onCopyWorkspacePath: undefined
    })
    const copyAction = resolveSessionMenuActions(context).find((action) => action.id === 'session.copy')

    expect(copyAction?.children.map((child) => child.id)).not.toContain('session.copy.workspace-path')
    expect(copyAction?.children.map((child) => child.id)).toContain('session.copy.title')
    expect(copyAction?.children.map((child) => child.id)).toContain('session.copy.id')
  })

  it('keeps the copy submenu visible when only metadata copy callbacks are provided and hides it when none exist', () => {
    const withMetadataOnly = resolveSessionMenuActions(
      createSessionActionFixture({
        exportMenuOptions: { ...exportMenuOptions, image: false, plain_text: false },
        onCopyImage: undefined,
        onCopyMarkdown: undefined,
        onCopyPlainText: undefined,
        onCopyWorkspacePath: undefined
      })
    )
    const metadataCopyAction = withMetadataOnly.find((action) => action.id === 'session.copy')
    expect(metadataCopyAction?.availability.visible).toBe(true)
    expect(metadataCopyAction?.children.map((child) => child.id)).toEqual(['session.copy.title', 'session.copy.id'])

    const withNoCopyCallbacks = resolveSessionMenuActions(
      createSessionActionFixture({
        onCopyId: undefined,
        onCopyImage: undefined,
        onCopyMarkdown: undefined,
        onCopyPlainText: undefined,
        onCopyTitle: undefined,
        onCopyWorkspacePath: undefined
      })
    )
    expect(withNoCopyCallbacks.find((action) => action.id === 'session.copy')).toBeUndefined()
  })
})

it('hides sidebar shortcuts when the sidebar is unavailable without hiding local pin actions', () => {
  const context = createSessionActionFixture({ onToggleSidebar: undefined })
  const actions = resolveSessionMenuActions(context)
  expect(actions.some((action) => action.id === 'session.toggle-sidebar')).toBe(false)
  const availableActions = resolveSessionMenuActions({ ...context, onToggleSidebar: vi.fn() })
  expect(availableActions.some((action) => action.id === 'session.toggle-sidebar')).toBe(true)
  expect(actions.map((action) => action.id)).toEqual(
    availableActions.filter((action) => action.id !== 'session.toggle-sidebar').map((action) => action.id)
  )
})
