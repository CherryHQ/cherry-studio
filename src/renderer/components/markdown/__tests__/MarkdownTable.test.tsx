import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { faviconService } from '@renderer/services/FaviconService'
import { exportTableToExcel } from '@renderer/utils/exportExcel'

import { AppMarkdown } from '../AppMarkdown'
import { MarkdownHostProvider } from '../MarkdownHostProvider'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())
vi.mock('react-i18next', () => {
  const t = (key: string) => key
  return { useTranslation: () => ({ t }) }
})

const table = '| Name | Value |\n| --- | --- |\n| Result | 42 |'

describe('Markdown table host capabilities', () => {
  it('copies only the table source and exports its rendered cells', async () => {
    const user = userEvent.setup()
    const copyRichContent = vi.fn()
    const exportTableAsExcel = vi.fn().mockResolvedValue(true)
    render(
      <MarkdownHostProvider copyRichContent={copyRichContent} exportTableAsExcel={exportTableAsExcel}>
        <AppMarkdown>{`Before\n\n${table}\n\nAfter`}</AppMarkdown>
      </MarkdownHostProvider>
    )
    await user.click(screen.getByRole('button', { name: 'common.copy' }))
    expect(copyRichContent).toHaveBeenCalledWith(
      { plainText: table, html: expect.stringContaining('<td>42</td>') },
      { successMessage: 'message.copied' }
    )
    await user.click(screen.getByRole('button', { name: 'common.export.excel' }))
    expect(exportTableAsExcel).toHaveBeenCalledWith([
      ['Name', 'Value'],
      ['Result', '42']
    ])
  })

  it('shows table content without actions when no host provides them', () => {
    render(<AppMarkdown>{table}</AppMarkdown>)
    expect(screen.getByRole('cell', { name: '42' })).toBeVisible()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('reports a failed copy and permits retry', async () => {
    const user = userEvent.setup()
    const copyRichContent = vi
      .fn()
      .mockRejectedValueOnce(new Error('Clipboard unavailable'))
      .mockResolvedValue(undefined)
    const notifyError = vi.fn()
    render(
      <MarkdownHostProvider copyRichContent={copyRichContent} notifyError={notifyError}>
        <AppMarkdown>{table}</AppMarkdown>
      </MarkdownHostProvider>
    )
    await user.click(screen.getByRole('button', { name: 'common.copy' }))
    expect(notifyError).toHaveBeenCalledWith('message.copy.failed')
    await user.click(screen.getByRole('button', { name: 'common.copy' }))
    expect(copyRichContent).toHaveBeenLastCalledWith(
      { plainText: table, html: expect.stringContaining('<td>42</td>') },
      { successMessage: 'message.copied' }
    )
    expect(copyRichContent).toHaveBeenCalledTimes(2)
  })
})

it('appends to one table without revisiting earlier links and copies and exports all rows', async () => {
  const user = userEvent.setup()
  const copyRichContent = vi.fn()
  const exportTableAsExcel = vi.fn()
  const link = vi.fn(() => <a href="#result">result</a>)
  const prefix =
    '| Name | Value |\n| --- | ---: |\n| [result](#result) | 0 |\n' +
    Array.from({ length: 24 }, (_, i) => `| row | ${i + 1} |\n`).join('')
  const answer = (text: string) => (
    <MarkdownHostProvider copyRichContent={copyRichContent} exportTableAsExcel={exportTableAsExcel}>
      <AppMarkdown isStreaming components={{ a: link }}>
        {text}
      </AppMarkdown>
    </MarkdownHostProvider>
  )
  const view = render(answer(prefix))
  const first = screen.getAllByRole('row')[1]
  link.mockClear()
  const source = prefix + '| **last** | 25 |'
  view.rerender(answer(source))
  expect(screen.getAllByRole('table')).toHaveLength(1)
  expect(screen.getAllByRole('row')[1]).toBe(first)
  expect(link).not.toHaveBeenCalled()
  expect(screen.getAllByRole('row')).toHaveLength(27)
  const body = view.container.querySelector('tbody')!
  expect([...body.childNodes].every((node) => node.nodeName === 'TR')).toBe(true)
  await user.click(screen.getByRole('button', { name: 'common.copy' }))
  expect(copyRichContent).toHaveBeenCalledWith(expect.objectContaining({ plainText: source }), expect.anything())
  await user.click(screen.getByRole('button', { name: 'common.export.excel' }))
  expect(exportTableAsExcel.mock.calls[0][0]).toHaveLength(27)
  expect(exportTableAsExcel.mock.calls[0][0].at(-1)).toEqual(['last', '25'])
  view.rerender(answer(source.replace('| row | 11 |', '| changed | 11 |')))
  expect(screen.getByText('changed')).toBeInTheDocument()
})

it('preserves body headers, line breaks and labelled links in exported table data', async () => {
  const user = userEvent.setup()
  const exportTableAsExcel = vi.fn().mockResolvedValue(true)
  render(
    <MarkdownHostProvider exportTableAsExcel={exportTableAsExcel}>
      <AppMarkdown>
        {
          '<table><thead><tr><th>Region</th><th>Note</th></tr></thead><tbody><tr><th>East</th><td>A<br>B <a href="https://example.com">Docs</a></td></tr></tbody></table>'
        }
      </AppMarkdown>
    </MarkdownHostProvider>
  )
  await user.click(screen.getByRole('button', { name: 'common.export.excel' }))
  expect(exportTableAsExcel).toHaveBeenCalledWith([
    ['Region', 'Note'],
    ['East', 'A\nB [Docs](https://example.com/)']
  ])
})

it('keeps grouped headers, line items and the footer in their displayed Excel columns', async () => {
  const sheet = await exportWorksheet(
    '<table><thead><tr><th rowspan="2">Order</th><th colspan="2">Invoice</th></tr>' +
      '<tr><th>Item</th><th>USD</th></tr></thead>' +
      '<tbody><tr><th rowspan="0">A-01</th><td>Tea</td><td>12</td></tr>' +
      '<tr><td>Coffee</td><td>8</td></tr></tbody>' +
      '<tfoot><tr><th colspan="2">Total</th><td>20</td></tr></tfoot></table>'
  )
  const { utils } = await import('@e965/xlsx')
  expect(utils.sheet_to_json(sheet, { header: 1, defval: '' })).toEqual([
    ['Order', 'Invoice', ''],
    ['', 'Item', 'USD'],
    ['A-01', 'Tea', '12'],
    ['', 'Coffee', '8'],
    ['Total', '', '20']
  ])
})

it('preserves labelled links whose label matches the URL path segment', async () => {
  const resolveFavicon = vi
    .spyOn(faviconService, 'resolve')
    .mockResolvedValueOnce('https://icon.horse/icon/example.com')
  try {
    const user = userEvent.setup()
    const exportTableAsExcel = vi.fn().mockResolvedValue(true)
    const { container } = render(
      <MarkdownHostProvider exportTableAsExcel={exportTableAsExcel}>
        <AppMarkdown>
          {
            '<table><thead><tr><th>Name</th></tr></thead><tbody><tr><td><a href="https://example.com/Docs">Docs</a></td></tr></tbody></table>'
          }
        </AppMarkdown>
      </MarkdownHostProvider>
    )
    await waitFor(() => expect(container.querySelector('.markdown-link-favicon img')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'common.export.excel' }))
    expect(exportTableAsExcel).toHaveBeenCalledWith([['Name'], ['[Docs](https://example.com/Docs)']])
  } finally {
    resolveFavicon.mockRestore()
  }
})

it('preserves alignment and escaped pipes in later rows when streaming finishes', () => {
  const source = '| Key | Value |\n| --- | ---: |\n' + '| a | b |\n'.repeat(16) + '| x\\|y | **end** |'
  const view = render(<AppMarkdown isStreaming>{source}</AppMarkdown>)
  const row = screen.getAllByRole('row').at(-1)!
  expect(row.firstElementChild).toHaveTextContent('x|y')
  expect(row.lastElementChild).toHaveStyle({ textAlign: 'right' })
  view.rerender(<AppMarkdown>{source}</AppMarkdown>)
  expect(screen.getAllByRole('row').at(-1)).toBe(row)
  expect(screen.getAllByRole('columnheader')).toHaveLength(2)
})

it.each([383, 384])('exports the trailing amount after a row span with a final span of %i', async (span) => {
  const cells = '<td rowspan="2" colspan="1000">Item</td>'.repeat(16)
  const first = `${cells}<td rowspan="2" colspan="${span}">Total</td>`
  const sheet = await exportWorksheet(`<table><tbody><tr>${first}</tr><tr><td>42</td></tr></tbody></table>`)
  expect(sheet[span === 383 ? 'XFD2' : 'A2'].v).toBe('42')
  expect(sheet.XFE2).toBeUndefined()
})

it('keeps the final amount when column spans would push it beyond XFD', async () => {
  const cells = '<td colspan="1000">Item</td>'.repeat(16)
  const sheet = await exportWorksheet(`<table><tr>${cells}<td colspan="384">Total</td><td>42</td></tr></table>`)
  expect(sheet.Q1.v).toBe('Total')
  expect(sheet.R1.v).toBe('42')
})

async function exportWorksheet(html: string) {
  const XLSX = await import('@e965/xlsx')
  const save = vi.fn().mockResolvedValue('table.xlsx')
  vi.stubGlobal('api', { file: { save } })
  try {
    render(
      <MarkdownHostProvider exportTableAsExcel={exportTableToExcel}>
        <AppMarkdown>{html}</AppMarkdown>
      </MarkdownHostProvider>
    )
    await userEvent.setup().click(screen.getByRole('button', { name: 'common.export.excel' }))
    await waitFor(() => expect(save).toHaveBeenCalledOnce())
    return XLSX.read(save.mock.calls[0][1]).Sheets.Sheet1
  } finally {
    vi.unstubAllGlobals()
  }
}

it('keeps the footer amount under USD in a wide workbook', async () => {
  const header = '<thead><tr><th colspan="998">Item</th><th>Qty</th><th>USD</th></tr></thead>'
  const body = '<tr><td colspan="998">Tea</td><td>2</td><td>20</td></tr>'.repeat(99)
  const footer = '<tfoot><tr><td colspan="999">Total</td><td>20</td></tr></tfoot>'
  const sheet = await exportWorksheet(`<table>${header}<tbody>${body}</tbody>${footer}</table>`)
  expect(sheet.ALL1.v).toBe('USD')
  expect(sheet.ALL101.v).toBe('20')
  expect(sheet.ALK101).toBeUndefined()
})

it('writes only source cells for spans covering 24 million positions', async () => {
  const cells = '<td rowspan="0" colspan="1000">Group</td>'.repeat(16)
  const rest = '<tr><td>42</td></tr>'.repeat(1499)
  const sheet = await exportWorksheet(`<table><tbody><tr>${cells}<td>1</td></tr>${rest}</tbody></table>`)
  const { utils } = await import('@e965/xlsx')
  const column = utils.encode_col(16000)
  expect(sheet[`${column}1`].v).toBe('1')
  expect(sheet[`${column}1500`].v).toBe('42')
  expect(Object.keys(sheet).filter((key) => !key.startsWith('!'))).toHaveLength(1516)
}, 30000)
