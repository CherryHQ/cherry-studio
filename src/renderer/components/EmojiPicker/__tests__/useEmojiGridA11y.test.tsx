import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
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

const getCells = (container: HTMLElement) =>
  Array.from(container.querySelectorAll<HTMLButtonElement>('.epr-emoji-category-content .epr-emoji'))

afterEach(() => {
  cleanup()
})

describe('useEmojiGridA11y', () => {
  it('does not invent grid roles the DOM cannot own', () => {
    const { container } = render(<TestPicker />)
    expect(container.querySelector('[role="grid"], [role="rowgroup"], [role="gridcell"]')).toBeNull()
    expect(getCells(container)).toHaveLength(6)
  })

  it('keeps one sequential Tab stop on a visible category cell, never the invisible measurement button', () => {
    const { container } = render(<TestPicker />)
    const measure = document.createElement('button')
    measure.className = 'epr-emoji'
    container.querySelector('.epr-emoji-list')!.before(measure)
    // trigger re-stamp
    container.querySelector('.epr-emoji-list')!.appendChild(document.createElement('li'))
    return waitFor(() => {
      expect(measure.tabIndex).toBe(-1)
      expect(getCells(container).map((cell) => cell.tabIndex)).toEqual([0, -1, -1, -1, -1, -1])
    })
  })

  it('moves the Tab stop with focus without implying selection', () => {
    const { container } = render(<TestPicker />)
    const cells = getCells(container)
    cells[3].focus()
    expect(cells.map((cell) => cell.tabIndex)).toEqual([-1, -1, -1, 0, -1, -1])
    expect(cells[3]).toHaveAttribute('aria-pressed', 'false')
  })

  it('marks only the real selected value as pressed, ignoring U+FE0F differences', () => {
    const { container, rerender } = render(<TestPicker selectedEmoji="🍕" />)
    expect(getCells(container).map((cell) => cell.getAttribute('aria-pressed'))).toEqual([
      'false',
      'false',
      'false',
      'false',
      'true',
      'false'
    ])
    rerender(<TestPicker selectedEmoji={'🍕\uFE0F'} />)
    expect(getCells(container)[4]).toHaveAttribute('aria-pressed', 'true')
    rerender(<TestPicker />)
    expect(getCells(container).every((cell) => cell.getAttribute('aria-pressed') === 'false')).toBe(true)
  })

  describe('vertical keys', () => {
    // rows: [😀 😁] [😂] in category 1, [🍎 🍕 🍇] in category 2
    const setup = () => {
      const { container } = render(<TestPicker />)
      mockRowTops(container, [
        [0, 0, 28],
        [0, 0, 0]
      ])
      return { cells: getCells(container) }
    }

    it('ArrowUp from the second cell of the first row stays put instead of moving left', () => {
      const { cells } = setup()
      cells[1].focus()
      fireEvent.keyDown(cells[1], { key: 'ArrowUp' })
      expect(cells[1]).toHaveFocus()
    })

    it('ArrowDown from the first cell of the last row stays put instead of moving right', () => {
      const { cells } = setup()
      cells[3].focus()
      fireEvent.keyDown(cells[3], { key: 'ArrowDown' })
      expect(cells[3]).toHaveFocus()
    })

    it('moves between rows keeping the column, clamped to the shorter row', () => {
      const { cells } = setup()
      cells[1].focus()
      fireEvent.keyDown(cells[1], { key: 'ArrowDown' })
      expect(cells[2]).toHaveFocus()
      fireEvent.keyDown(cells[2], { key: 'ArrowUp' })
      expect(cells[0]).toHaveFocus()
    })

    it('keeps Home and End inside the current row', () => {
      const { cells } = setup()
      cells[4].focus()
      fireEvent.keyDown(cells[4], { key: 'Home' })
      expect(cells[3]).toHaveFocus()
      fireEvent.keyDown(cells[3], { key: 'End' })
      expect(cells[5]).toHaveFocus()
    })
  })

  it('re-stamps new subtrees mounted by the virtualizer', async () => {
    const { container } = render(<TestPicker />)
    const category = document.createElement('li')
    category.className = 'epr-emoji-category'
    const content = document.createElement('div')
    content.className = 'epr-emoji-category-content'
    const button = document.createElement('button')
    button.className = 'epr-emoji'
    content.appendChild(button)
    category.appendChild(content)
    container.querySelector('.epr-emoji-list')!.appendChild(category)
    await waitFor(() => {
      expect(button).toHaveAttribute('aria-pressed', 'false')
      expect(button.tabIndex).toBe(-1)
    })
  })

  it('scrolls an Up-focused cell clear of the pinned category label', () => {
    const { container } = render(<TestPicker />)
    const body = container.firstElementChild as HTMLElement
    body.classList.add('epr-body')
    mockRowTops(container, [
      [0, 0, 0],
      [40, 40, 40]
    ])
    const cells = getCells(container)
    // Pinned label is 28px tall at the top of the scroll body; the target row sits under it.
    const rect = (top: number, height: number) => ({ top, height }) as DOMRect
    body.getBoundingClientRect = () => rect(100, 300)
    container.querySelectorAll('.epr-emoji-category-label').forEach((label) => {
      ;(label as HTMLElement).getBoundingClientRect = () => rect(100, 28)
    })
    cells[0].getBoundingClientRect = () => rect(110, 32)
    body.scrollTop = 200
    cells[3].focus()

    fireEvent.keyDown(cells[3], { key: 'ArrowUp' })

    expect(cells[0]).toHaveFocus()
    expect(body.scrollTop).toBe(200 - 18)
  })
})
