// @vitest-environment jsdom
import { cleanup, fireEvent, render, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import tasks from '@cherrystudio/gen-ui-protocol/fixtures/tasks.json'

import { GenUiRenderer } from '..'

afterEach(cleanup)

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
