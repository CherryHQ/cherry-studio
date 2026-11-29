import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { useEmojiGridA11y } from '../useEmojiGridA11y'

// Fixture mirroring the emoji-picker-react DOM the hook augments:
// ul.epr-emoji-list > li.epr-emoji-category > div.epr-emoji-category-content > button.epr-emoji
const buildLibraryDom = (root: HTMLElement) => {
  const list = document.createElement('ul')
  list.className = 'epr-emoji-list'
  const glyphs = [
    ['😀', '😁', '😂'],
    ['🍎', '🍕', '🍇']
  ]
  ;['smileys-emotion', 'food-drink'].forEach((categoryName, categoryIndex) => {
    const category = document.createElement('li')
    category.className = 'epr-emoji-category'
    category.setAttribute('aria-label', categoryName)
    const label = document.createElement('h2')
    label.className = 'epr-emoji-category-label'
    label.textContent = categoryName
    const content = document.createElement('div')
    content.className = 'epr-emoji-category-content'
    glyphs[categoryIndex].forEach((glyph, index) => {
      const button = document.createElement('button')
      button.className = 'epr-emoji'
      button.setAttribute('aria-label', `${categoryName} emoji ${index}`)
      button.textContent = glyph
      content.appendChild(button)
    })
    category.appendChild(label)
    category.appendChild(content)
    list.appendChild(category)
  })
  root.appendChild(list)
  return list
}

const mockRowTops = (root: HTMLElement, tops: number[][]) => {
  root.querySelectorAll('.epr-emoji-category-content').forEach((content, categoryIndex) => {
    content.querySelectorAll('.epr-emoji').forEach((button, index) => {
      Object.defineProperty(button, 'offsetTop', { value: tops[categoryIndex][index], configurable: true })
    })
  })
}

const TestPicker = ({ selectedEmoji }: { selectedEmoji?: string }) => {
  const containerRef = useEmojiGridA11y(selectedEmoji)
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

const getCells = (container: HTMLElement) => Array.from(container.querySelectorAll<HTMLButtonElement>('.epr-emoji'))

afterEach(() => {
  cleanup()
})

describe('useEmojiGridA11y', () => {
  it('stamps grid roles without advertising one row per wrapping category', () => {
    const { container } = render(<TestPicker />)

    expect(container.querySelector('.epr-emoji-list')).toHaveAttribute('role', 'grid')
    expect(container.querySelectorAll('.epr-emoji-category[role="rowgroup"]')).toHaveLength(2)
    // The flat category content wraps into visual rows, so it is not a single row.
    expect(container.querySelector('.epr-emoji-category-content')).not.toHaveAttribute('role')
    expect(getCells(container)).toHaveLength(6)
    getCells(container).forEach((cell) => expect(cell).toHaveAttribute('role', 'gridcell'))
  })

  it('exposes two-dimensional positions that match the measured visual rows', () => {
    const { container } = render(<TestPicker />)
    // category 1: two rows (2 + 1); category 2: one row (3)
    mockRowTops(container, [
      [0, 0, 28],
      [0, 0, 0]
    ])
    // trigger a re-stamp through the mutation observer
    container.querySelector('.epr-emoji-list')!.appendChild(document.createElement('li'))

    return waitFor(() => {
      const cells = getCells(container)
      expect(cells[0]).toHaveAttribute('aria-rowindex', '1')
      expect(cells[0]).toHaveAttribute('aria-colindex', '1')
      expect(cells[1]).toHaveAttribute('aria-rowindex', '1')
      expect(cells[1]).toHaveAttribute('aria-colindex', '2')
      // vertical neighbor: same column, next row
      expect(cells[2]).toHaveAttribute('aria-rowindex', '2')
      expect(cells[2]).toHaveAttribute('aria-colindex', '1')
      // row indices continue across categories
      expect(cells[3]).toHaveAttribute('aria-rowindex', '3')
      expect(container.querySelector('.epr-emoji-list')).toHaveAttribute('aria-rowcount', '3')
      expect(container.querySelector('.epr-emoji-list')).toHaveAttribute('aria-colcount', '3')
    })
  })

  it('keeps one sequential Tab stop in the grid and moves it with focus', () => {
    const { container } = render(<TestPicker />)
    const cells = getCells(container)

    expect(cells.map((cell) => cell.tabIndex)).toEqual([0, -1, -1, -1, -1, -1])

    cells[3].focus()
    expect(cells.map((cell) => cell.tabIndex)).toEqual([-1, -1, -1, 0, -1, -1])
    // focus does not imply selection
    expect(cells[3]).toHaveAttribute('aria-selected', 'false')
  })

  it('exposes aria-selected only for the real selected value', () => {
    const { container } = render(<TestPicker selectedEmoji="🍕" />)
    const cells = getCells(container)

    expect(cells.map((cell) => cell.getAttribute('aria-selected'))).toEqual([
      'false',
      'false',
      'false',
      'false',
      'true',
      'false'
    ])

    // Focusing another emoji, then leaving the grid for the search box,
    // never produces a selection.
    cells[0].focus()
    expect(cells[0]).toHaveAttribute('aria-selected', 'false')
    ;(document.querySelector('body') as HTMLElement).focus?.()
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
      expect(button).toHaveAttribute('role', 'gridcell')
      expect(button).toHaveAttribute('aria-selected', 'false')
      expect(button.tabIndex).toBe(-1)
    })
  })
})
