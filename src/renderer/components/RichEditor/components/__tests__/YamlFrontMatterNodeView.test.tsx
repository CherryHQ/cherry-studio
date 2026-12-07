import { cleanup, render, screen } from '@testing-library/react'
import type { NodeViewProps } from '@tiptap/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CommandContextMenuExtraItem } from '@renderer/components/command'

import YamlFrontMatterNodeView from '../YamlFrontMatterNodeView'

const mocks = vi.hoisted(() => ({
  popupMenus: [] as Array<{ extraItems: CommandContextMenuExtraItem[]; align?: string }>
}))

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }) }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@tiptap/react', () => ({
  NodeViewWrapper: ({ children }: { children: ReactNode }) => <div>{children}</div>
}))

vi.mock('@renderer/components/command', () => ({
  CommandContextMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  CommandPopupMenu: ({
    children,
    extraItems,
    align
  }: {
    children: ReactNode
    extraItems: CommandContextMenuExtraItem[]
    align?: string
  }) => {
    mocks.popupMenus.push({ extraItems, align })
    return <>{children}</>
  }
}))

const renderNodeView = (content: string) => {
  const updateAttributes = vi.fn()
  const props = {
    node: { attrs: { content } },
    updateAttributes,
    editor: { getText: () => 'body', commands: {}, view: { dom: document.body } },
    selected: false,
    getPos: () => undefined
  } as unknown as NodeViewProps
  render(<YamlFrontMatterNodeView {...props} />)
  return { updateAttributes }
}

describe('YamlFrontMatterNodeView property actions', () => {
  beforeEach(() => {
    mocks.popupMenus.length = 0
  })

  afterEach(() => {
    cleanup()
  })

  it('opens the property actions from a labelled button through the shared command menu', () => {
    renderNodeView('title: Hello\ncount: 3\n---')

    const triggers = screen.getAllByRole('button', { name: 'richEditor.frontMatter.moreActions' })
    expect(triggers).toHaveLength(2)
    expect(mocks.popupMenus).toHaveLength(2)
    expect(mocks.popupMenus.every((menu) => menu.align === 'end')).toBe(true)
  })

  it('builds the click menu from the same model as the right-click menu: edit, change type, delete', () => {
    renderNodeView('title: Hello\n---')

    const items = mocks.popupMenus[0].extraItems
    expect(items.map((item) => ('id' in item ? item.id : item.type))).toEqual([
      'edit-value',
      'separator',
      'change-type',
      'separator',
      'delete'
    ])
    const changeType = items.find((item) => 'id' in item && item.id === 'change-type')
    expect(changeType && 'children' in changeType ? changeType.children.length : 0).toBe(5)
  })

  it('disables the current type in the change-type submenu', () => {
    renderNodeView('count: 3\n---')

    const changeType = mocks.popupMenus[0].extraItems.find((item) => 'id' in item && item.id === 'change-type')
    const children = changeType && 'children' in changeType ? changeType.children : []
    const number = children.find((child) => 'id' in child && child.id === 'change-type-number')
    expect(number && 'enabled' in number ? number.enabled : undefined).toBe(false)
  })

  it('deletes a property through the menu item', () => {
    const { updateAttributes } = renderNodeView('title: Hello\ncount: 3\n---')

    const del = mocks.popupMenus[0].extraItems.find((item) => 'id' in item && item.id === 'delete')
    expect(del && 'onSelect' in del).toBe(true)
    if (del && 'onSelect' in del) void del.onSelect?.()

    expect(updateAttributes).toHaveBeenCalledTimes(1)
    const next = updateAttributes.mock.calls[0][0].content as string
    expect(next).not.toContain('title')
    expect(next).toContain('count')
  })
})
