// @vitest-environment jsdom
import { cleanup, fireEvent, render, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import buttons from '@cherrystudio/gen-ui-protocol/fixtures/button-content.json'
import tasks from '@cherrystudio/gen-ui-protocol/fixtures/tasks.json'

import { GenUiRenderer } from '..'

afterEach(cleanup)

it('exposes composed content as one keyboard action and disables it when the host binding retires', async () => {
  const open = vi.fn()
  const user = userEvent.setup()
  const frame = render(<GenUiRenderer input={buttons} interactive actions={new Map([['inspect-build', open]])} />)
  const button = frame.getByRole('button', { name: 'Build artifacts, ready' })
  const title = within(button).getByText('Build artifacts')
  expect(within(button).getByText('Ready')).toBeDefined()
  await user.click(title)
  expect(open).toHaveBeenCalledTimes(1)
  button.focus()
  await user.keyboard('{Enter}')
  expect(open).toHaveBeenCalledTimes(2)
  frame.rerender(<GenUiRenderer input={buttons} interactive />)
  expect(frame.getByRole('button', { name: 'Build artifacts, ready' }).hasAttribute('disabled')).toBe(true)
  await user.click(title)
  expect(open).toHaveBeenCalledTimes(2)
})

it('expands a compact list locally and keeps each action bound to its own item', async () => {
  const user = userEvent.setup()
  const inspect = vi.fn()
  const input = {
    elements: [
      {
        id: 'builds',
        type: 'List',
        props: { plain: true, preview: { count: 1, more: 'All builds', less: 'Fewer builds' } },
        children: ['first', 'last']
      },
      { id: 'first', type: 'Text', props: { text: 'Queued' } },
      { id: 'last', type: 'Button', props: { label: 'Inspect', actionRef: 'inspect' } }
    ]
  }
  const frame = render(<GenUiRenderer input={input} actions={new Map([['inspect', inspect]])} interactive />)
  expect(frame.getAllByRole('listitem')).toHaveLength(1)
  await user.click(frame.getByRole('button', { name: 'All builds', expanded: false }))
  expect(frame.getAllByRole('listitem')).toHaveLength(2)
  expect(inspect).not.toHaveBeenCalled()
  await user.click(frame.getByRole('button', { name: 'Inspect' }))
  expect(inspect).toHaveBeenCalledOnce()
  await user.click(frame.getByRole('button', { name: 'Fewer builds', expanded: true }))
  expect(frame.queryByRole('button', { name: 'Inspect' })).toBeNull()
})

it('preserves the initially visible tab when the first revision is reordered without a tab click', () => {
  const view = (children: string[]) => (
    <GenUiRenderer
      interactive
      input={{
        elements: [
          { id: 'tabs', type: 'Tabs', props: {}, children },
          { id: 'a', type: 'Tab', props: { label: 'First' }, children: ['note'] },
          { id: 'b', type: 'Tab', props: { label: 'Second' }, children: ['text'] },
          { id: 'note', type: 'Input', props: { name: 'note', label: 'Note' } },
          { id: 'text', type: 'Text', props: { text: 'Other' } }
        ]
      }}
    />
  )
  const frame = render(view(['a', 'b']))
  fireEvent.change(frame.getByRole('textbox'), { target: { value: 'draft' } })
  frame.rerender(view(['b', 'a']))
  expect(frame.getByRole('tab', { name: 'First' }).getAttribute('aria-selected')).toBe('true')
  expect(frame.getByDisplayValue('draft')).toBe(frame.getByRole('textbox'))
})

it('shows known cells and readable content from an unrecognized sibling row', () => {
  const input = { elements: tasks.elements.map((item) => (item.id === 'test' ? { ...item, type: 'FutureRow' } : item)) }
  const frame = render(<GenUiRenderer interactive={false} input={input} />)
  expect(frame.getByText('Build')).toBeDefined()
  expect(frame.getByText('Test')).toBeDefined()
})

it('keeps offline filters and typed sort local to each mount, with inert unbound actions', async () => {
  const send = vi.fn()
  const open = vi.fn()
  const user = userEvent.setup()
  const live = within(
    render(<GenUiRenderer input={tasks} interactive actions={new Map([['open-build', open]])} />).container
  )
  const replay = within(render(<GenUiRenderer input={tasks} interactive={false} onSend={send} />).container)
  expect(live.getAllByRole('row')).toHaveLength(3)
  expect(live.getByRole('listitem').textContent).toContain('Timings')
  await user.click(live.getByRole('button', { name: 'Seconds' }))
  expect(live.getAllByRole('row')[1].textContent).toContain('Test')
  expect(replay.getAllByRole('row')[1].textContent).toContain('Build')
  await user.click(replay.getByRole('radio', { name: 'Failed' }))
  expect(replay.getAllByRole('row')).toHaveLength(2)
  expect(live.getAllByRole('row')).toHaveLength(3)
  expect(replay.getByRole<HTMLButtonElement>('button', { name: 'Open build' }).disabled).toBe(true)
  expect(live.getByRole<HTMLButtonElement>('button', { name: 'Open test' }).disabled).toBe(true)
  await user.click(live.getByRole('button', { name: 'Open build' }))
  expect(open).toHaveBeenCalledTimes(1)
  expect(send).not.toHaveBeenCalled()
})

it('keeps the selected tab and compatible edit across reordering, never submits an unfinished message', async () => {
  const send = vi.fn()
  const user = userEvent.setup()
  const view = (children: string[], streaming: boolean, replaced = false) => (
    <GenUiRenderer
      input={{
        elements: [
          { id: 'tabs', type: 'Tabs', props: {}, children },
          { id: 'one', type: 'Tab', props: { label: 'One' }, children: ['text'] },
          { id: 'text', type: 'Text', props: { text: 'First' } },
          { id: 'two', type: 'Tab', props: { label: 'Two' }, children: ['note', 'send'] },
          {
            id: 'note',
            type: replaced ? 'RadioGroup' : 'Input',
            props: { name: 'note', label: 'Note', ...(replaced ? { options: ['draft', 'other'] } : {}) }
          },
          { id: 'send', type: 'Button', props: { label: 'Send', message: 'Read {note}' } },
          { id: 'tail', type: 'Text', props: { text: 'More' } }
        ]
      }}
      interactive
      streaming={streaming}
      onSend={send}
    />
  )
  const frame = render(view(['one', 'two'], false))
  await user.click(frame.getByRole('tab', { name: 'Two' }))
  fireEvent.change(frame.getByRole('textbox'), { target: { value: 'draft' } })
  frame.rerender(view(['two', 'one'], true))
  expect(frame.getByDisplayValue('draft')).toBe(frame.getByRole('textbox'))
  await user.click(frame.getByRole('button', { name: 'Send' }))
  expect(send).not.toHaveBeenCalled()
  frame.rerender(view(['two', 'one'], false))
  await user.click(frame.getByRole('button', { name: 'Send' }))
  expect(send).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledWith('Read draft')
  frame.rerender(view(['two', 'one'], false, true))
  expect(frame.getByRole('radio', { name: 'draft' }).getAttribute('aria-checked')).toBe('false')
})
