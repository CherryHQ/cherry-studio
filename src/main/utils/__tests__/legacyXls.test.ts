import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { utils, write } from '@e965/xlsx'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { expect, it } from 'vitest'

import { readFile } from '@main/ai/tools/adapters/aiSdk/builtin/ReadFileTool'
import { createSupportedFileReader } from '@main/features/knowledge/pipeline/readers/KnowledgeFileReader'
import { fileStorage } from '@main/services/FileStorage'
import { tryExtractLegacyXlsText } from '@main/utils/legacyXls'
import { AbsoluteFilePathSchema } from '@shared/types/file'

const book = utils.book_new()
utils.book_append_sheet(
  book,
  utils.aoa_to_sheet([
    ['Item', 'Qty'],
    ['铅笔', 12]
  ]),
  '库存'
)
utils.book_append_sheet(book, utils.aoa_to_sheet([['Status'], ['Ready']]), 'Orders')
const bytes: Buffer = write(book, { bookType: 'biff8', type: 'buffer' })
const expected = '库存\nItem,Qty\n铅笔,12\n\nOrders\nStatus\nReady'

it('reads a legacy XLS attachment through read_file', async ({ onTestFinished }) => {
  MockApplicationUtils.setService('FileManager', {
    getById: () => ({ ext: 'XLS' }),
    getVersion: () => ({ mtime: 1, size: bytes.length }),
    read: () => ({ content: bytes })
  })
  onTestFinished(() => MockApplicationUtils.resetServices())
  const name = 'inventory.XLS'
  const result = await readFile(
    { filename: name },
    { attachments: [{ fileEntryId: 'inventory', displayName: name, handle: name }] }
  )
  expect(result).toMatchObject({ text: expected })
})

it('reads a legacy XLS through the external file reader', async ({ onTestFinished }) => {
  const path = join(tmpdir(), `inventory-${randomUUID()}.XLS`)
  await writeFile(path, bytes)
  onTestFinished(() => rm(path))
  await expect(fileStorage.readExternalFile({} as Electron.IpcMainInvokeEvent, path)).resolves.toBe(expected)
})

it('reads a legacy XLS through the knowledge file reader', async () => {
  const reader = createSupportedFileReader(AbsoluteFilePathSchema.parse(join(tmpdir(), 'inventory.xls')))
  const documents = await reader.loadDataAsContent(bytes, 'inventory.xls')
  expect(documents.map((doc) => doc.text)).toEqual([expected])
})

it('reads an early XLS without a compound file wrapper', async () => {
  const early = utils.book_new()
  utils.book_append_sheet(early, utils.aoa_to_sheet([['Pencils', 12]]), 'Stock')
  const raw: Buffer = write(early, { bookType: 'biff2', type: 'buffer' })
  await expect(tryExtractLegacyXlsText(new Uint8Array(raw))).resolves.toBe('Sheet1\nPencils,12')
})
