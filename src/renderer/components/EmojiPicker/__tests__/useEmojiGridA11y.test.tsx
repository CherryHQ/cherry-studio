import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { useEmojiGridA11y } from '../useEmojiGridA11y'

// Fixture mirroring the emoji-picker-react DOM the hook augments:
// ul.epr-emoji-list > li.epr-emoji-category > div.epr-emoji-category-content > button.epr-emoji
const buildLibraryDom = (root: HTMLElement) => {
  const list = document.createElement('ul')
  list.className = 'epr-emoji-list'
  for (const categoryName of ['smileys-emotion', 'food-drink']) {
    const category = document.createElement('li')
    category.className = 'epr-emoji-category'
    category.setAttribute('aria-label', categoryName)
    const label = document.createElement('h2')
    label.className = 'epr-emoji-category-label'
    label.textContent = categoryName
    const content = document.createElement('div')
    content.className = 'epr-emoji-category-content'
    for (let index = 0; index < 3; index++) {
      const button = document.createElement('button')
      button.className = 'epr-emoji'
      button.setAttribute('aria-label', `${categoryName} emoji ${index}`)
      button.textContent = '😀'
      content.appendChild(button)
    }
    category.appendChild(label)
    category.appendChild(content)
    list.appendChild(category)
  }
  root.appendChild(list)
  return list
}

const TestPicker = () => {
  const containerRef = useEmojiGridA11y()
  return (
    <div
      ref={(node) => {
        // attach the hook's ref and populate the fixture once mounted
        containerRef.current = node
        if (node && !node.querySelector('.epr-emoji-list')) {
          buildLibraryDom(node)
        }
      }}>
      <span>picker shell</span>
    </div>
  )
}

afterEach(() => {
  cleanup()
})

describe('useEmojiGridA11y', () => {
  it('stamps grid roles onto the emoji-picker-react DOM structure', () => {
    const { container } = render(<TestPicker />)

    expect(container.querySelector('.epr-emoji-list')).toHaveAttribute('role', 'grid')

    const rowgroups = container.querySelectorAll('.epr-emoji-category[role="rowgroup"]')
    expect(rowgroups).toHaveLength(2)

    const rows = container.querySelectorAll('.epr-emoji-category-content[role="row"]')
    expect(rows).toHaveLength(2)

    const cells = container.querySelectorAll('.epr-emoji[role="gridcell"]')
    expect(cells).toHaveLength(6)
    cells.forEach((cell) => expect(cell).toHaveAttribute('aria-selected', 'false'))
  })

  it('moves aria-selected to the focused emoji', () => {
    const { container } = render(<TestPicker />)
    const cells = container.querySelectorAll<HTMLElement>('.epr-emoji[role="gridcell"]')

    cells[0].focus()
    expect(cells[0]).toHaveAttribute('aria-selected', 'true')
    expect(document.activeElement).toBe(cells[0])

    cells[4].focus()
    expect(cells[4]).toHaveAttribute('aria-selected', 'true')
    expect(cells[0]).toHaveAttribute('aria-selected', 'false')
  })

  it('re-stamps roles when the library mounts new subtrees (virtualized scroll)', async () => {
    const { container } = render(<TestPicker />)
    const list = container.querySelector('.epr-emoji-list')!

    const category = document.createElement('li')
    category.className = 'epr-emoji-category'
    const content = document.createElement('div')
    content.className = 'epr-emoji-category-content'
    const button = document.createElement('button')
    button.className = 'epr-emoji'
    content.appendChild(button)
    category.appendChild(content)
    list.appendChild(category)

    await waitFor(() => {
      expect(category).toHaveAttribute('role', 'rowgroup')
      expect(content).toHaveAttribute('role', 'row')
      expect(button).toHaveAttribute('role', 'gridcell')
      expect(button).toHaveAttribute('aria-selected', 'false')
    })
  })
})
