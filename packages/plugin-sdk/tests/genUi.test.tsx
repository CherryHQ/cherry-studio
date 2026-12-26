/** @jsxImportSource @cherrystudio/plugin-sdk/gen-ui */
import { expect, it } from 'vitest'

import tasks from '@cherrystudio/gen-ui-protocol/fixtures/tasks.json'
import { genUi, ui } from '@cherrystudio/plugin-sdk/gen-ui'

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

it('rejects duplicate ids and executable props before publishing a new document', () => {
  expect(() =>
    genUi(
      <ui.List id="list">
        <ui.Text id="list" text="duplicate" />
      </ui.List>
    )
  ).toThrow(/duplicate/i)
  const extra = { onClick: () => {} }
  expect(() => genUi(<ui.Button id="b" actionRef="open" label="Open" {...extra} />)).toThrow(/onClick/)
})
