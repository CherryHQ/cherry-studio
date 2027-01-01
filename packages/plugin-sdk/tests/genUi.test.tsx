/** @jsxImportSource @cherrystudio/plugin-sdk/gen-ui */
import { expect, it } from 'vitest'

import tasks from '@cherrystudio/gen-ui-protocol/fixtures/tasks.json'
import { createElement, genUi, ui } from '@cherrystudio/plugin-sdk/gen-ui'

it('produces the same serializable checks document as a model, with stable action references', () => {
  const rows = [
    { id: 'build', title: 'Build', state: 'Failed', time: 12 },
    { id: 'test', title: 'Test', state: 'Passed', time: 2 }
  ]
  const doc = genUi(
    <ui.Card id="card" title="Checks">
      <ui.RadioGroup
        id="filter"
        name="status"
        label="Show"
        direction="horizontal"
        options={['All', 'Failed', 'Passed']}
        defaultValue="All"
      />
      <ui.Table
        id="tasks"
        columns={[
          { key: 'title', label: 'Task', width: 'fill', overflow: 'truncate', sort: 'text' },
          { key: 'state', label: 'Status', width: 'content', overflow: 'wrap' },
          { key: 'time', label: 'Seconds', align: 'end', sort: 'number' },
          { key: 'action', label: 'Details', width: 'content' }
        ]}
        filter={{ field: 'status', key: 'state', all: 'All' }}>
        {rows.map(({ id, ...data }) => (
          <ui.TableRow key={id} id={id} data={data}>
            <ui.Text id={id + 'Title'} text={data.title} />
            <ui.Badge id={id + 'State'} label={data.state} tone={data.state === 'Failed' ? 'error' : 'success'} />
            <ui.Text id={id + 'Time'} text={String(data.time)} />
            <ui.Button id={id + 'Action'} label={'Open ' + id} actionRef={'open-' + id} variant="outline" />
          </ui.TableRow>
        ))}
      </ui.Table>
      <ui.List id="notes">
        <ui.Grid id="note" columns={2} widths={['content', 'fill']}>
          <ui.Icon id="noteIcon" name="info" />
          <ui.Text id="noteText" text="Timings exclude queue time." />
        </ui.Grid>
      </ui.List>
    </ui.Card>
  )
  expect(doc).toEqual(tasks)
  expect(JSON.parse(JSON.stringify(doc))).toEqual(tasks)
})

it('preserves a single child without serializing spread keys or development metadata', () => {
  const label = Object.freeze({ id: 'title', text: 'Build', key: 'label' })
  const list = Object.freeze({ id: 'tasks', key: 'list', __self: {}, __source: { lineNumber: 1 } })
  const doc = genUi(createElement(ui.List, list, <ui.Text {...label} />))
  expect(doc.elements).toEqual([
    { id: 'tasks', type: 'List', props: {}, children: ['title'] },
    { id: 'title', type: 'Text', props: { text: 'Build' } }
  ])
})

it('rejects duplicate ids and executable props before publishing a new document', () => {
  expect(() =>
    genUi(
      <ui.List id="list">
        <ui.Text id="list" text="duplicate" />
      </ui.List>
    )
  ).toThrow(/duplicate/i)
  const extra = { onClick: () => {} }
  // @ts-expect-error Server actions must also reject callbacks from untyped callers at runtime.
  expect(() => genUi(<ui.Button id="b" actionRef="open" label="Open" {...extra} />)).toThrow(/onClick/)
})

it('keeps explicit action and fact ids when an earlier wrapper needs an automatic id', () => {
  const label = 'Report due Friday'
  const renderRow = (id: string) =>
    genUi(
      <ui.Box>
        <ui.Button id="report" actionRef="inspect" label={label}>
          <ui.Row gap="xs">
            <ui.Text id={id} lineClamp={2}>
              Report
            </ui.Text>
            <ui.Spacer />
            <ui.Badge id="due">Friday</ui.Badge>
          </ui.Row>
        </ui.Button>
      </ui.Box>
    )
  const first = renderRow('title').elements[0].id
  const doc = renderRow(first)
  expect(doc.elements[0].id).not.toBe(first)
  expect(doc.elements).toMatchObject([
    { type: 'Stack', props: { gap: 'none' }, children: ['report'] },
    { type: 'Button', id: 'report', props: { label, actionRef: 'inspect' } },
    { type: 'Stack', props: { direction: 'horizontal', gap: 'xs' } },
    { type: 'Text', id: first, props: { text: 'Report', lineClamp: 2 } },
    { type: 'Stack', props: { gap: 'none', grow: true } },
    { type: 'Badge', id: 'due', props: { label: 'Friday' } }
  ])
  expect(new Set(doc.elements.map((node) => node.id)).size).toBe(6)
})

it('rejects conflicting aliases and invalid leaves even when a consumer bypasses TSX types', () => {
  const invalid = [
    // @ts-expect-error Actions need a stable id of their own.
    () => <ui.Button key="row" label="Open" actionRef="go" />,
    // @ts-expect-error Row fixes the direction.
    () => <ui.Row direction="vertical" />,
    // @ts-expect-error Only one source of text.
    () => ui.Text({ id: 'x', text: 'Title', children: 'Label' }),
    // @ts-expect-error Single-line truncation and multiline clamping conflict.
    () => <ui.Text id="x" text="Title" truncate lineClamp={2} />,
    // @ts-expect-error A button cannot send a message and request a host action.
    () => <ui.Button id="go" label="Go" message="Go now" actionRef="go" />,
    // @ts-expect-error Badges take plain text.
    () => ui.Badge({ id: 'x', children: <ui.Text id="y" text="Y" /> }),
    // @ts-expect-error Only portable tokens are allowed.
    () => <ui.Box className="hidden" />,
    // @ts-expect-error Inline styles cannot control layout.
    () => <ui.Grid columns={1} style={{ width: 0 }} />,
    // @ts-expect-error Spacers cannot hide children.
    () => ui.Spacer({ children: <ui.Text id="x">Label</ui.Text> })
  ]
  for (const make of invalid) expect(() => genUi(make())).toThrow()
})
