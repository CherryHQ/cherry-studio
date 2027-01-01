import { afterEach, expect, it, vi } from 'vitest'

import { genUiInputSchema } from '@cherrystudio/gen-ui-protocol'
import { mountView, ui } from '@cherrystudio/plugin-sdk/gen-ui/worker'

afterEach(() => vi.unstubAllGlobals())

it('publishes canonical rows from React without forwarding text nodes, key or callbacks', () => {
  const post = vi.fn()
  vi.stubGlobal('postMessage', post)
  vi.stubGlobal('onmessage', undefined)
  const click = vi.fn()
  mountView(({ target }: { target: string }) => (
    <ui.Box>
      <ui.Button id="report" label="Report due Friday" actionRef={target}>
        <ui.Row gap="xs">
          <ui.Text key="key" id="title" lineClamp={2}>
            Report
          </ui.Text>
          <ui.Spacer />
          <ui.Badge id="due">Friday</ui.Badge>
        </ui.Row>
      </ui.Button>
      <ui.Button id="sort" onClick={click} label="Sort" />
    </ui.Box>
  ))
  const send = (data: object) =>
    globalThis.onmessage?.(new MessageEvent('message', { data: { mountId: 'view', revision: 1, ...data } }))
  send({ kind: 'render', props: { target: 'inspect' } })
  const { elements, events, frame } = JSON.parse(post.mock.calls[0][0])
  const input = genUiInputSchema.parse({ elements: elements.slice(0, -1) })
  expect(input.elements).toMatchObject([
    { type: 'Stack', props: { gap: 'none' }, children: ['report', 'sort'] },
    { type: 'Button', id: 'report', props: { label: 'Report due Friday', actionRef: 'inspect' } },
    { type: 'Stack', props: { direction: 'horizontal', gap: 'xs' } },
    { type: 'Text', id: 'title', props: { text: 'Report', lineClamp: 2 } },
    { type: 'Stack', props: { gap: 'none', grow: true } },
    { type: 'Badge', id: 'due', props: { label: 'Friday' } }
  ])
  expect(events).toEqual([{ id: 'sort', eventId: 1 }])
  expect(elements.at(-1)).toEqual({ type: 'Button', id: 'sort', props: { label: 'Sort' } })
  send({ kind: 'click', frame, eventId: 1 })
  expect(click).toHaveBeenCalledOnce()
})

it('delivers one typed value only to the current field handler and keeps handlers outside the document', () => {
  const post = vi.fn()
  vi.stubGlobal('postMessage', post)
  vi.stubGlobal('onmessage', undefined)
  const text = vi.fn(),
    selected = vi.fn(),
    radio = vi.fn(),
    many = vi.fn()
  mountView(() => (
    <ui.Stack>
      <ui.Input id="notes" name="notes" value="" onChange={text} />
      <ui.Select id="pick" name="pick" options={['red', 'blue']} value="red" onChange={selected} />
      <ui.RadioGroup id="mode" name="mode" options={['light', 'dark']} value="light" onChange={radio} />
      <ui.CheckboxGroup id="many" name="many" options={['a', 'b']} value={['a']} onChange={many} />
      <ui.Button id="go" actionRef="submit" label="Go" disabled />
    </ui.Stack>
  ))
  const send = (data: object) =>
    globalThis.onmessage?.(new MessageEvent('message', { data: { mountId: 'fields', revision: 1, ...data } }))
  send({ kind: 'render', props: {} })
  const first = JSON.parse(post.mock.calls[0][0])
  expect(first.events.map(({ id }: { id: string }) => id)).toEqual(['notes', 'pick', 'mode', 'many'])
  expect(first.elements[1].props).toEqual({ name: 'notes' })
  expect(first.elements.at(-1).props.disabled).toBe(true)
  send({ kind: 'change', frame: 1, eventId: 1, value: '中文' })
  send({ kind: 'change', frame: 1, eventId: 1, value: 'late' })
  send({ kind: 'click', frame: 2, eventId: 2 })
  send({ kind: 'change', frame: 2, eventId: 2, value: 'blue' })
  send({ kind: 'change', frame: 3, eventId: 3, value: 'dark' })
  send({ kind: 'change', frame: 4, eventId: 4, value: ['a', 'b'] })
  expect(text).toHaveBeenCalledExactlyOnceWith('中文')
  expect(selected).toHaveBeenCalledExactlyOnceWith('blue')
  expect(radio).toHaveBeenCalledExactlyOnceWith('dark')
  expect(many).toHaveBeenCalledExactlyOnceWith(['a', 'b'])
})
