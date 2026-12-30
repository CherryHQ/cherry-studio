import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import iconv from 'iconv-lite'
import { expect, it } from 'vitest'

import { readTextFileWithAutoEncoding } from '@main/utils/legacyFile'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import { createSupportedFileReader } from '../KnowledgeFileReader'

const phrase = '采购清单'

it.each([
  ['txt', phrase],
  ['md', `# Report\n\n${phrase}`],
  ['csv', `item,total\n${phrase},125`],
  ['html', `<p>${phrase}</p>`],
  ['json', JSON.stringify({ title: phrase })],
  ['draftsexport', JSON.stringify([{ content: phrase }])]
])('indexes a UTF-16 .%s file with the same text as its UTF-8 version', async (ext, content) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'knowledge-text-'))
  const file = AbsoluteFilePathSchema.parse(path.join(dir, `report.${ext}`))
  try {
    const reader = createSupportedFileReader(file)
    await writeFile(file, content)
    const expected = (await reader.loadData(file)).map((document) => document.text)
    expect(expected.join('\n')).toContain(phrase)
    for (const encoding of ['utf16-le', 'utf16-be']) {
      await writeFile(file, iconv.encode(content, encoding, { addBOM: true }))
      expect((await reader.loadData(file)).map((document) => document.text)).toEqual(expected)
    }
  } finally {
    await rm(file, { force: true })
    await rmdir(dir)
  }
})

it.each([
  ['report.html', 'gbk', '<meta charset="gbk">', phrase],
  ['resaved.html', 'utf8', '<meta charset="gbk">', '東京本社'],
  ['office.HTM', 'Shift_JIS', '<meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS">', '東京本社']
])('preserves text in %s with a declared charset', async (name, encoding, meta, text) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'knowledge-html-'))
  const file = AbsoluteFilePathSchema.parse(path.join(dir, name))
  const page = `<!doctype html><html><head>${meta}</head><body><p>${text}</p></body></html>`
  try {
    await writeFile(file, iconv.encode(page, encoding))
    const docs = await createSupportedFileReader(file).loadData(file)
    expect(docs.map((doc) => doc.text)).toEqual([text])
    expect(await readTextFileWithAutoEncoding(file)).toBe(page)
  } finally {
    await rm(file, { force: true })
    await rmdir(dir)
  }
})

it('reads a GBK-encoded HTML document', async () => {
  const text = '这是一个没有扩展名的中文文本文件，用于验证自动编码检测。'
  const reader = createSupportedFileReader(AbsoluteFilePathSchema.parse(path.resolve('report.html')))
  const documents = await reader.loadDataAsContent(iconv.encode(`<p>${text}</p>`, 'gbk'))
  expect(documents.map((document) => document.text)).toEqual([text])
})

it('reads binary PDF bytes with the PDF reader', async () => {
  const { PDFDocument } = await import('pdf-lib')
  const pdf = await PDFDocument.create()
  pdf.addPage().drawText('Purchase report')
  const reader = createSupportedFileReader(AbsoluteFilePathSchema.parse(path.resolve('report.pdf')))
  const documents = await reader.loadDataAsContent(await pdf.save())
  expect(documents[0]?.text).toContain('Purchase report')
})
