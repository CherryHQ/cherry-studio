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
