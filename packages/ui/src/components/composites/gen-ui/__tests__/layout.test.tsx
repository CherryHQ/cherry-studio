// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import layout from '@cherrystudio/gen-ui-protocol/fixtures/layout.json'

import { GenUiRenderer } from '..'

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

it('fits a badge without shortening the shared document or turning its content into another focus stop', async () => {
  const user = userEvent.setup()
  const text = 'worktree/long-feature-branch-for-the-review'
  const input = {
    elements: [
      { id: 'row', type: 'Stack', props: { direction: 'horizontal' }, children: ['icon', 'name'] },
      { id: 'icon', type: 'Icon', props: { name: 'code' } },
      { id: 'name', type: 'Text', props: { text } }
    ]
  }
  const badge = render(
    <button type="button" aria-label={text}>
      <GenUiRenderer input={input} layout="badge" interactive={false} />
    </button>
  )
  const flow = render(<GenUiRenderer input={input} interactive={false} />)
  const control = within(badge.container).getByRole('button', { name: text })
  expect(within(control).getByTitle(text).textContent).toBe(text)
  expect(control.querySelector('p,div,[tabindex]')).toBeNull()
  expect(within(flow.container).getByText(text).title).toBe('')
  await user.tab()
  expect(document.activeElement).toBe(control)
  await user.tab()
  expect(document.activeElement).toBe(document.body)
})

it('renders an entire multi-line row as one button with a full name and one send per activation', async () => {
  const user = userEvent.setup()
  const send = vi.fn()
  render(<GenUiRenderer input={layout} interactive onSend={send} />)
  const row = screen.getByRole('button', { name: 'Review #42, Restore the widget label, checks failed' })
  expect(row.querySelector('p,div,button,[tabindex]')).toBeNull()
  const title = within(row).getByText('Restore the widget label')
  expect(title.title).toBe('Restore the widget label')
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

it('gives an icon-only actions menu a spoken name and invokes only the selected entry', async () => {
  const user = userEvent.setup()
  const send = vi.fn()
  render(
    <GenUiRenderer
      input={{ elements: [{ ...menu, props: { label: 'More actions', compact: true } }, save, close] }}
      interactive
      onSend={send}
    />
  )
  const trigger = screen.getByRole('button', { name: 'More actions' })
  expect(trigger.textContent).toBe('')
  await user.click(trigger)
  expect(send).not.toHaveBeenCalled()
  await user.click(await screen.findByRole('menuitem', { name: 'Close' }))
  expect(send).toHaveBeenCalledExactlyOnceWith('Close report')
})
