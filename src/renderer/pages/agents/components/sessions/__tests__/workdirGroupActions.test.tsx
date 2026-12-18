import { t } from 'i18next'
import { describe, expect, it } from 'vitest'

import { menuEntries } from '@renderer/components/chat/actions/bindMenu'
import { CommandContributions } from '@renderer/services/command/contributions'
import { MenuRegistryService } from '@renderer/services/command/MenuRegistryService'

import {
  executeWorkdirGroupAction,
  resolveWorkdirGroupActions,
  type WorkdirGroupActionContext,
  workdirGroupMenu
} from '../workdirGroupActions'

function createWorkdirMenuContext(overrides: Partial<WorkdirGroupActionContext> = {}): WorkdirGroupActionContext {
  return {
    canDelete: true,
    canRename: true,
    canPin: true,
    pinned: false,
    group: { id: 'workspace-a', label: 'Project A' },
    workdirPath: '/project-a',
    onDelete: () => {},
    onOpen: () => {},
    onRename: () => {},
    onTogglePin: () => {},
    t,
    ...overrides
  }
}

describe('workspace menu actions', () => {
  it('toggles the selected workspace and blocks changes while pins are loading', async () => {
    const pinnedGroups = new Set<string>()
    const context = createWorkdirMenuContext({
      onTogglePin: (group) => {
        if (pinnedGroups.has(group.id)) pinnedGroups.delete(group.id)
        else pinnedGroups.add(group.id)
      }
    })
    const action = resolveWorkdirGroupActions(context).find((item) => item.id === 'workdir-group.toggle-pin')
    if (!action) throw new Error('Workspace menu is missing its pin action')

    await executeWorkdirGroupAction(action, context)
    expect([...pinnedGroups]).toEqual(['workspace-a'])
    await executeWorkdirGroupAction(action, { ...context, pinned: true, pinDisabled: true })
    expect([...pinnedGroups]).toEqual(['workspace-a'])
    await executeWorkdirGroupAction(action, { ...context, pinned: true })
    expect([...pinnedGroups]).toEqual([])
    expect(resolveWorkdirGroupActions({ ...context, canPin: false }).map((item) => item.id)).not.toContain(
      'workdir-group.toggle-pin'
    )
  })

  // Prevent pin from forming an isolated third menu section between regular actions and delete.
  it('groups regular project actions together and separates only delete into danger', () => {
    const context = createWorkdirMenuContext()
    const actions = resolveWorkdirGroupActions(context)

    expect(actions.map((action) => ({ id: action.id, group: action.group }))).toEqual([
      { id: 'workdir-group.rename', group: undefined },
      { id: 'workdir-group.open', group: undefined },
      { id: 'workdir-group.toggle-pin', group: undefined },
      { id: 'workdir-group.delete', group: 'danger' }
    ])

    const menus = new MenuRegistryService(new CommandContributions())
    const menu = workdirGroupMenu(context)
    const entries = menuEntries(menu.location, menu.target, menu.read).contributions
    const resolvedItems = menus.resolve(menu.location, {}, {}, entries).items

    expect(
      resolvedItems.map((item) =>
        item.type === 'separator' ? '|' : item.type === 'command' ? item.command : item.type
      )
    ).toEqual(['workdir-group.rename', 'workdir-group.open', 'workdir-group.toggle-pin', '|', 'workdir-group.delete'])
  })
})
