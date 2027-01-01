import { describe, expect, it } from 'vitest'

import i18n from '@renderer/i18n/resolver'

import {
  resolveSessionCommand,
  sessionCommandIds,
  resolveSessionMenuActions,
  type SessionActionContext
} from '../sessionItemActions'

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
    t,
    exportMenuOptions,
    panePosition: 'left',
    pinned: false,
    hasWorkspacePath: true,
    supported: new Set(sessionCommandIds),
    ...overrides
  }
}

describe('session item actions', () => {
  it('routes rename, pin and sidebar through independent commands', () => {
    const context = createSessionActionFixture({
      pinned: true,
      sidebarPinned: false,
      canTogglePin: true,
      canToggleSidebar: true
    })
    const actions = resolveSessionMenuActions(context)
    const pinMenu = actions.find((item) => item.id === 'session.pin-menu')
    expect(pinMenu?.children.find((item) => item.id === 'session.toggle-pin')?.label).toBe('agent.session.unpin.title')
    expect(pinMenu?.children.find((item) => item.id === 'session.toggle-sidebar')?.label).toBe(
      'launchpad.pin_to_sidebar'
    )
    for (const id of ['session.rename', 'session.toggle-pin', 'session.toggle-sidebar'])
      expect(resolveSessionCommand(context, id)?.command).toBe(id)
  })
  it('groups session actions into edit, organize, share, and danger sections and collapses single-option submenus', () => {
    const full = createSessionActionFixture({
      canTogglePin: true,
      canToggleSidebar: true,
      canToggleDone: true,
      canMoveToCustomGroup: true,
      customGroupTargets: [{ id: 'g-1', name: 'Group 1' }],
      canOpenInNewTab: true,
      canOpenInNewWindow: true
    })
    const actions = resolveSessionMenuActions(full)
    expect(actions.map((item) => [item.id, item.group])).toEqual([
      ['session.rename-menu', 'edit'],
      ['session.pin-menu', 'organize'],
      ['session.toggle-done', 'organize'],
      ['session.move-to-group', 'organize'],
      ['session.open', 'share'],
      ['session.export', 'share'],
      ['session.copy', 'share'],
      ['session.delete', 'danger']
    ])

    const singleOption = resolveSessionMenuActions(
      createSessionActionFixture({
        supported: new Set(['session.rename', 'session.delete']),
        canTogglePin: true,
        canToggleSidebar: false,
        canOpenInNewTab: false,
        canOpenInNewWindow: true
      })
    )
    expect(singleOption.map((item) => [item.id, item.group])).toEqual([
      ['session.rename', 'edit'],
      ['session.toggle-pin', 'organize'],
      ['session.open-in-new-window', 'share'],
      ['session.delete', 'danger']
    ])
  })
  it('keeps window opening independent of tab opening', () => {
    const context = createSessionActionFixture({ canOpenInNewWindow: true })
    expect(resolveSessionCommand(context, 'session.open-in-new-window')?.command).toBe('session.open-in-new-window')
    expect(resolveSessionCommand(context, 'session.open-in-new-tab')).toBeUndefined()
  })
  it.each([
    ['left', 'right'],
    ['right', 'left']
  ] as const)('offers changing panes from %s to %s', (panePosition, next) => {
    const context = createSessionActionFixture({ canSetPanePosition: true, panePosition })
    const action = resolveSessionMenuActions(context)
      .find((item) => item.id === 'session.position')
      ?.children.find((item) => item.id === 'session.position-' + next)
    expect(action?.availability.enabled).toBe(true)
    expect(resolveSessionCommand(context, action!.id)?.command).toBe('session.position-' + next)
  })
  it('offers archive without confirmation and requires explicit support for permanent deletion', () => {
    const context = createSessionActionFixture()
    const actions = resolveSessionMenuActions(context)
    expect(actions.find((item) => item.id === 'session.delete')).toMatchObject({
      label: 'common.archive',
      danger: false,
      confirm: undefined
    })
    expect(actions.map((item) => item.id)).not.toContain('session.delete-permanently')
    expect(resolveSessionCommand(context, 'session.delete-permanently')).toBeUndefined()
    expect(resolveSessionCommand({ ...context, isBusy: true }, 'session.delete')).toBeUndefined()
  })
  it('revalidates permanent deletion even after the menu has opened', () => {
    const ready = createSessionActionFixture({ canDeletePermanently: true, permanentDeleteShortcut: 'Ctrl+Backspace' })
    const id = 'session.delete-permanently'
    expect(resolveSessionMenuActions(ready).find((item) => item.id === id)).toMatchObject({
      label: 'common.delete_permanently',
      danger: true,
      shortcut: 'Ctrl+Backspace'
    })
    expect(resolveSessionCommand(ready, id)?.command).toBe(id)
    for (const blocked of [
      { ...ready, isBusy: true },
      { ...ready, isDeleting: true }
    ]) {
      const item = resolveSessionMenuActions(blocked).find((action) => action.id === id)
      expect(item).toBeDefined()
      expect(item?.availability.enabled).toBe(false)
      expect(resolveSessionCommand(blocked, id)).toBeUndefined()
    }
  })

  it('offers permanent deletion for a pinned session', () => {
    // Pinning must not hide or block permanent deletion.
    const context = createSessionActionFixture({ canDeletePermanently: true, pinned: true })
    const action = resolveSessionMenuActions(context).find((candidate) => candidate.id === 'session.delete-permanently')

    expect(action).toBeDefined()
    expect(action?.availability.enabled).toBe(true)
    expect(resolveSessionCommand(context, action!.id)?.command).toBe('session.delete-permanently')
  })
  it('rejects removed and current groups after projecting the move submenu', () => {
    const context = createSessionActionFixture({
      canMoveToCustomGroup: true,
      customGroupTargets: [{ id: 'a/b', name: 'Test' }]
    })
    const action = resolveSessionMenuActions(context)
      .flatMap((item) => item.children)
      .find((item) => item.label === 'Test')!
    expect(resolveSessionCommand(context, action.id)).toEqual({ command: 'session.move-to-group', destination: 'a/b' })
    expect(resolveSessionCommand({ ...context, currentGroupId: 'a/b' }, action.id)).toBeUndefined()
    expect(resolveSessionCommand({ ...context, customGroupTargets: [] }, action.id)).toBeUndefined()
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

    const exportAction = actions.find((action) => action.id === 'session.export')
    expect(exportAction?.children.map((action) => [action.id, action.group])).toContainEqual([
      'session.save-notes',
      'internal'
    ])
    expect(exportAction?.children.map((action) => [action.id, action.group])).toContainEqual([
      'session.save-knowledge',
      'internal'
    ])
    expect(exportAction?.children.map((action) => action.id)).not.toContain('session.export.image')

    const copyAction = actions.find((action) => action.id === 'session.copy')
    expect(copyAction?.children.map((action) => action.id)).toEqual([
      'session.copy.markdown',
      'session.copy.title',
      'session.copy.id',
      'session.copy.workspace-path'
    ])
  })

  it('separates copy metadata, hides missing paths and removes empty submenus', () => {
    const copy = (overrides: Partial<SessionActionContext>) =>
      resolveSessionMenuActions(createSessionActionFixture(overrides)).find((item) => item.id === 'session.copy')
    const children = copy({})!.children
    expect(children.map((item) => item.group)).toEqual([
      'content',
      'content',
      'content',
      'metadata',
      'metadata',
      'metadata'
    ])
    expect(children.map((item) => resolveSessionCommand(createSessionActionFixture(), item.id)?.command)).toEqual([
      'session.copy.image',
      'session.copy.markdown',
      'session.copy.plain-text',
      'session.copy.title',
      'session.copy.id',
      'session.copy.workspace-path'
    ])
    const supported = new Set(['session.copy.title', 'session.copy.id', 'session.copy.workspace-path'])
    expect(copy({ supported, hasWorkspacePath: false })?.children.map((item) => item.id)).toEqual([
      'session.copy.title',
      'session.copy.id'
    ])
    expect(copy({ supported: new Set() })).toBeUndefined()
  })

  it('offers session.toggle-done in context menu and disables it while busy or deleting', () => {
    const active = createSessionActionFixture({ canToggleDone: true, completed: false })
    expect(resolveSessionMenuActions(active).find((item) => item.id === 'session.toggle-done')).toMatchObject({
      label: 'agent.session.mark_done',
      availability: { visible: true, enabled: true }
    })
    expect(resolveSessionCommand(active, 'session.toggle-done')?.command).toBe('session.toggle-done')

    const completed = createSessionActionFixture({ canToggleDone: true, completed: true })
    expect(resolveSessionMenuActions(completed).find((item) => item.id === 'session.toggle-done')).toMatchObject({
      label: 'agent.session.mark_active',
      availability: { visible: true, enabled: true }
    })

    for (const blocked of [
      { ...active, isBusy: true },
      { ...active, isDeleting: true }
    ]) {
      expect(resolveSessionMenuActions(blocked).find((item) => item.id === 'session.toggle-done')).toMatchObject({
        availability: { visible: true, enabled: false }
      })
      expect(resolveSessionCommand(blocked, 'session.toggle-done')).toBeUndefined()
    }
  })

  it.each([
    { action: 'Complete', completed: false },
    { action: 'Restore', completed: true }
  ] as const)('uses the Greek Done heading when changing the completion flag for $action', async ({ completed }) => {
    await i18n.loadLanguages('el-GR')
    const t = i18n.getFixedT('el-GR')
    const context = createSessionActionFixture({ t, canToggleDone: true, completed })
    const label = resolveSessionMenuActions(context).find((item) => item.id === 'session.toggle-done')?.label
    const heading = t('agent.session.group.status.done')

    expect(label?.toLocaleLowerCase('el-GR').match(/[\p{L}\p{M}]+/gu)).toContain(heading.toLocaleLowerCase('el-GR'))
  })
})

it('hides sidebar shortcuts when the sidebar is unavailable without hiding local pin actions', () => {
  const context = createSessionActionFixture({ canTogglePin: true, canToggleSidebar: false })
  const actions = resolveSessionMenuActions(context)
  expect(actions.some((action) => action.id === 'session.toggle-pin')).toBe(true)
  expect(actions.some((action) => action.id === 'session.pin-menu')).toBe(false)
  const availableActions = resolveSessionMenuActions({ ...context, canToggleSidebar: true })
  const pinMenu = availableActions.find((action) => action.id === 'session.pin-menu')
  expect(pinMenu?.children.map((action) => action.id)).toEqual(['session.toggle-pin', 'session.toggle-sidebar'])
})
