import { describe, it, expect } from 'vitest'

import { type ActionDescriptor, findEnabledAction, indexMenuItems, projectMenu } from '../menuPresentation'

describe('domain menu presentation', () => {
  const items: ActionDescriptor<{ enabled: boolean }>[] = [
    {
      id: 'position',
      label: 'Position',
      availability: ({ enabled }) => ({ enabled, reason: enabled ? undefined : 'Busy' }),
      children: [
        {
          id: 'left',
          commandId: 'place.left',
          surface: 'menu',
          label: 'Left',
          confirm: { title: 'Move left', confirmText: 'Move', destructive: true }
        },
        { id: 'toolbar', commandId: 'place.right', surface: 'toolbar', label: 'Right' }
      ]
    }
  ]
  it('preserves confirmation and surface filtering when resolving nested commands', () => {
    const projected = projectMenu(items, { enabled: true }, 'menu')
    expect(projected[0].children).toMatchObject([
      { id: 'left', commandId: 'place.left', confirm: { title: 'Move left', confirmText: 'Move', destructive: true } }
    ])
    expect(indexMenuItems(items)('left', { enabled: true })).toBe('place.left')
  })
  it('blocks both direct and nested execution under an unavailable parent', () => {
    const projected = projectMenu(items, { enabled: false }, 'menu')
    expect(projected[0].availability).toMatchObject({ visible: true, enabled: false, reason: 'Busy' })
    expect(findEnabledAction(projected, 'left')).toBeUndefined()
    expect(indexMenuItems(items)('left', { enabled: false })).toBeUndefined()
  })
  it('drops a submenu once its last destination disappears', () => {
    const actions: ActionDescriptor<string[]>[] = [
      {
        id: 'move',
        label: 'Move',
        children: (targets) => targets.map((id) => ({ id, label: id, commandId: 'move.to' }))
      }
    ]
    expect(findEnabledAction(projectMenu(actions, ['abc']), 'abc')?.commandId).toBe('move.to')
    expect(projectMenu(actions, [])).toEqual([])
  })
  it('collapses single-child submenus while keeping the child presentation and parent group/order', () => {
    const actions: ActionDescriptor<{ second: boolean }>[] = [
      {
        id: 'open',
        label: 'Open in',
        group: 'share',
        order: 50,
        collapseSingle: true,
        children: [
          { id: 'open.tab', commandId: 'open.tab', label: 'New tab', order: 10 },
          {
            id: 'open.window',
            commandId: 'open.window',
            label: 'New window',
            order: 20,
            availability: ({ second }) => ({ visible: second })
          }
        ]
      }
    ]

    const collapsed = projectMenu(actions, { second: false })
    expect(collapsed).toMatchObject([
      { id: 'open.tab', commandId: 'open.tab', label: 'New tab', group: 'share', order: 50, children: [] }
    ])

    const expanded = projectMenu(actions, { second: true })
    expect(expanded).toMatchObject([
      {
        id: 'open',
        label: 'Open in',
        group: 'share',
        order: 50,
        children: [{ id: 'open.tab' }, { id: 'open.window' }]
      }
    ])
  })
})
