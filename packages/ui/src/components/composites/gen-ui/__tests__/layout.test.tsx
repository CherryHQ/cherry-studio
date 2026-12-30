// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import layout from '@cherrystudio/gen-ui-protocol/fixtures/layout.json'

import { GenUiRenderer } from '..'
import { itemClasses } from '../layout'

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('renders an entire multi-line row as one button with a full name and one send per activation', async () => {
  const user = userEvent.setup()
  const send = vi.fn()
  render(<GenUiRenderer input={layout} interactive onSend={send} />)
  const row = screen.getByRole('button', { name: 'Review #42, Restore the widget label, checks failed' })
  expect(row.querySelector('p,div,button,[tabindex]')).toBeNull()
  const title = within(row).getByText('Restore the widget label')
  expect(title.title).toBe('Restore the widget label')
  // Regression #31268: basis-0 with overflow:hidden (line-clamp) collapses height to 0 in auto-height vertical flex.
  const titleClasses = title.className.split(/\s+/)
  expect(titleClasses).toContain('line-clamp-2')
  expect(titleClasses).toContain('grow')
  expect(titleClasses).toContain('basis-auto')
  expect(titleClasses).not.toContain('basis-0')
  expect(row.querySelector('svg')).not.toBeNull()
  expect(within(row).getByText('#42')).toBeTruthy()
  await user.click(within(row).getByText('Checks failed'))
  await user.keyboard('{Enter} ')
  expect(send.mock.calls).toEqual(Array(3).fill(['Open the review for #42']))
  await user.tab()
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'File report, due Friday' }))
})

const note = { id: 'note', type: 'Input', props: { label: 'Note', name: 'note' } }
const menu = { id: 'menu', type: 'Menu', props: { label: 'Actions' }, children: ['save', 'close'] }
const popover = { id: 'details', type: 'Popover', props: { label: 'Details' }, children: ['note'] }
const save = { id: 'save', type: 'Button', props: { label: 'Save', message: 'Save {note}' } }
const close = { id: 'close', type: 'Button', props: { label: 'Close', message: 'Close report' } }
const input = { elements: [popover, note, menu, save, close] }

it('keeps edits and overlays local, returns focus on Escape and dispatches the keyboard selection only once', async () => {
  const user = userEvent.setup()
  const send = vi.fn()
  const first = within(render(<GenUiRenderer input={input} interactive onSend={send} />).container)
  const second = within(render(<GenUiRenderer input={input} interactive onSend={send} />).container)
  const trigger = first.getByRole('button', { name: 'Details' })
  await user.click(trigger)
  expect(second.getByRole('button', { name: 'Details', expanded: false })).toBeTruthy()
  await user.type(screen.getByRole('textbox', { name: 'Note' }), 'today')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(trigger))
  const actions = first.getByRole('button', { name: 'Actions' })
  actions.focus()
  await user.keyboard('{Enter}')
  expect(await screen.findByRole('menuitem', { name: 'Save' })).toBeTruthy()
  await user.keyboard('{ArrowDown}{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(actions))
  expect(send).not.toHaveBeenCalled()
  await user.keyboard('{Enter}')
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Save' })))
  await user.keyboard('{Enter}')
  expect(send).toHaveBeenCalledExactlyOnceWith('Save today')
  await user.click(second.getByRole('button', { name: 'Details' }))
  expect(screen.getByRole<HTMLInputElement>('textbox').value).toBe('')
})

it('dismisses retired actions on revision change and restores focus without selecting a new occupant', async () => {
  const user = userEvent.setup()
  const send = vi.fn()
  const view = render(<GenUiRenderer input={input} interactive onSend={send} />)
  await user.click(screen.getByRole('button', { name: 'Actions' }))
  const old = await screen.findByRole('menuitem', { name: 'Save' })
  view.rerender(
    <GenUiRenderer
      input={{ elements: [popover, note, { ...menu, children: ['close', 'save'] }, save, close] }}
      interactive
      onSend={send}
    />
  )
  expect(screen.queryByRole('menu')).toBeNull()
  fireEvent.click(old)
  expect(send).not.toHaveBeenCalled()
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Actions' })))
  await user.click(screen.getByRole('button', { name: 'Actions' }))
  await screen.findByRole('menu')
  view.rerender(<GenUiRenderer input={{ elements: [popover, note] }} interactive onSend={send} />)
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Details' })))
  expect(send).not.toHaveBeenCalled()
})

it('keeps streamed, unbound and malformed controls inert even inside containers', () => {
  const send = vi.fn()
  const incomplete = { elements: [{ ...menu, children: ['close'] }, close, note] }
  const view = render(<GenUiRenderer input={incomplete} interactive streaming onSend={send} />)
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Actions' }).disabled).toBe(true)
  const bound = { id: 'open', type: 'Button', props: { label: 'Open', actionRef: 'host' }, children: ['body'] }
  view.rerender(
    <GenUiRenderer
      input={{ elements: [bound, { id: 'body', type: 'Stack', props: {}, children: ['close'] }, close] }}
      interactive
      onSend={send}
    />
  )
  expect(screen.queryByText('Close')).toBeNull()
  const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Open' })
  expect(button.disabled).toBe(true)
  fireEvent.click(button)
  expect(send).not.toHaveBeenCalled()
})

it('restores focus by trigger ID when a new frame moves the menu to a different group', async () => {
  const user = userEvent.setup()
  const view = render(<GenUiRenderer input={input} interactive onSend={vi.fn()} />)
  const previous = screen.getByRole('button', { name: 'Actions' })
  await user.click(previous)
  await screen.findByRole('menu')
  const group = { type: 'Stack', id: 'new-parent', props: {}, children: ['menu'] }
  view.rerender(
    <GenUiRenderer input={{ elements: [popover, note, group, menu, save, close] }} interactive onSend={vi.fn()} />
  )
  expect(previous.isConnected).toBe(false)
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Actions' })))
})

it('maps basis=fill to basis-auto on vertical flex axes and basis-0 only on horizontal axes', () => {
  // Regression #31268: vertical and default axes must preserve content height when basis=fill.
  const classes = (value: string) => value.split(/\s+/)
  expect(classes(itemClasses({ basis: 'fill', grow: true }, 'vertical'))).toEqual(
    expect.arrayContaining(['grow', 'basis-auto'])
  )
  expect(classes(itemClasses({ basis: 'fill', grow: true }, 'vertical'))).not.toContain('basis-0')
  expect(classes(itemClasses({ basis: 'fill' }))).toEqual(expect.arrayContaining(['grow', 'basis-auto']))
  expect(classes(itemClasses({ basis: 'fill' }))).not.toContain('basis-0')
  expect(classes(itemClasses({ basis: 'fill' }, 'horizontal'))).toEqual(expect.arrayContaining(['grow', 'basis-0']))
  expect(classes(itemClasses({ basis: 'fill' }, 'horizontal'))).not.toContain('basis-auto')
  expect(classes(itemClasses({ basis: 'fill', grow: false }, 'vertical'))).toEqual(
    expect.arrayContaining(['grow-0', 'basis-auto'])
  )
  expect(classes(itemClasses({ basis: 'fill', grow: false }, 'vertical'))).not.toContain('grow')
  expect(classes(itemClasses({ basis: 'fill', grow: false }, 'vertical'))).not.toContain('basis-0')
  expect(classes(itemClasses({ basis: 'fill', grow: false }, 'horizontal'))).toEqual(
    expect.arrayContaining(['grow-0', 'basis-0'])
  )
  expect(classes(itemClasses({ basis: 'fill', grow: false }, 'horizontal'))).not.toContain('grow')
  expect(classes(itemClasses({ basis: 'fill', grow: false }, 'horizontal'))).not.toContain('basis-auto')
})

it('keeps horizontal axis propagation across horizontal Stacks and composed Buttons, and resets it inside Grid, vertical Stack, and hinted Button wrappers', () => {
  const axisInput = {
    elements: [
      { id: 'root', type: 'Stack', props: {}, children: ['horiz', 'fit-horiz', 'comp-btn', 'grid-host', 'hint-host'] },
      {
        id: 'horiz',
        type: 'Stack',
        props: { direction: 'horizontal', width: 'fill' },
        children: ['horiz-item']
      },
      { id: 'horiz-item', type: 'Text', props: { text: 'Horizontal fill', basis: 'fill' } },
      {
        id: 'fit-horiz',
        type: 'Stack',
        props: { direction: 'horizontal', width: 'content' },
        children: ['fit-item']
      },
      { id: 'fit-item', type: 'Text', props: { text: 'Content horizontal fill', basis: 'fill', lineClamp: 2 } },
      {
        id: 'comp-btn',
        type: 'Button',
        props: { label: 'Composed', message: 'Go', width: 'content' },
        children: ['comp-direct', 'comp-grid', 'comp-v-stack']
      },
      { id: 'comp-direct', type: 'Text', props: { text: 'Composed button direct fill', basis: 'fill' } },
      { id: 'comp-grid', type: 'Grid', props: { columns: 1 }, children: ['comp-grid-item'] },
      {
        id: 'comp-grid-item',
        type: 'Text',
        props: { text: 'Composed button grid fill', basis: 'fill', lineClamp: 2 }
      },
      { id: 'comp-v-stack', type: 'Stack', props: { direction: 'vertical' }, children: ['comp-v-item'] },
      {
        id: 'comp-v-item',
        type: 'Text',
        props: { text: 'Composed button vertical fill', basis: 'fill', lineClamp: 2 }
      },
      {
        id: 'grid-host',
        type: 'Stack',
        props: { direction: 'horizontal', width: 'fill' },
        children: ['nested-grid']
      },
      { id: 'nested-grid', type: 'Grid', props: { columns: 1 }, children: ['grid-item'] },
      { id: 'grid-item', type: 'Text', props: { text: 'Grid nested fill', basis: 'fill', lineClamp: 2 } },
      {
        id: 'hint-host',
        type: 'Stack',
        props: { direction: 'horizontal', width: 'fill' },
        children: ['hint-button']
      },
      {
        id: 'hint-button',
        type: 'Button',
        props: { label: 'Hinted', message: 'Send {missing}', width: 'fill', basis: 'fill' }
      }
    ]
  }
  render(<GenUiRenderer input={axisInput} interactive onSend={vi.fn()} />)
  const classesOf = (el: HTMLElement) => el.className.split(/\s+/)

  const horizItem = classesOf(screen.getByText('Horizontal fill'))
  expect(horizItem).toContain('grow')
  expect(horizItem).toContain('basis-0')
  expect(horizItem).not.toContain('basis-auto')

  const fitItem = classesOf(screen.getByText('Content horizontal fill'))
  expect(fitItem).toContain('grow')
  expect(fitItem).toContain('basis-0')
  expect(fitItem).not.toContain('basis-auto')

  const compDirect = classesOf(screen.getByText('Composed button direct fill'))
  expect(compDirect).toContain('grow')
  expect(compDirect).toContain('basis-0')
  expect(compDirect).not.toContain('basis-auto')

  const compGridItem = classesOf(screen.getByText('Composed button grid fill'))
  expect(compGridItem).toContain('grow')
  expect(compGridItem).toContain('basis-auto')
  expect(compGridItem).not.toContain('basis-0')

  const compVItem = classesOf(screen.getByText('Composed button vertical fill'))
  expect(compVItem).toContain('grow')
  expect(compVItem).toContain('basis-auto')
  expect(compVItem).not.toContain('basis-0')

  const gridItem = classesOf(screen.getByText('Grid nested fill'))
  expect(gridItem).toContain('basis-auto')
  expect(gridItem).not.toContain('basis-0')

  const hintedButton = classesOf(screen.getByRole('button', { name: 'Hinted' }))
  expect(hintedButton).toContain('basis-auto')
  expect(hintedButton).not.toContain('basis-0')
})

it('keeps basis-0 on sibling buttons in a content-sized horizontal button row', () => {
  // Regression for #31268 AC4: switching a content-sized horizontal Stack to vertical axis makes basis-auto resolve to w-full and wrap buttons into a column.
  const buttonRowInput = {
    elements: [
      {
        id: 'row',
        type: 'Stack',
        props: { direction: 'horizontal', width: 'content', gap: 'sm' },
        children: ['save', 'send']
      },
      { id: 'save', type: 'Button', props: { label: 'Save', message: 'Save', width: 'fill', basis: 'fill' } },
      { id: 'send', type: 'Button', props: { label: 'Send', message: 'Send', width: 'fill', basis: 'fill' } }
    ]
  }
  render(<GenUiRenderer input={buttonRowInput} interactive onSend={vi.fn()} />)
  const classesOf = (el: HTMLElement) => el.className.split(/\s+/)

  const saveButton = screen.getByRole('button', { name: 'Save' })
  const sendButton = screen.getByRole('button', { name: 'Send' })
  const containerClasses = classesOf(saveButton.parentElement!)
  expect(containerClasses).toEqual(expect.arrayContaining(['flex-row', 'w-fit', 'flex-wrap']))

  for (const button of [saveButton, sendButton]) {
    const classes = classesOf(button)
    expect(classes).toContain('grow')
    expect(classes).toContain('basis-0')
    expect(classes).not.toContain('basis-auto')
  }
})
