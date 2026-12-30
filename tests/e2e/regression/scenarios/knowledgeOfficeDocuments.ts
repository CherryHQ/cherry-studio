import { copyFile, mkdir, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

import { expect, type JSHandle, type Locator, type Page, type TestInfo, test } from '@playwright/test'

import type { KnowledgeItemListResponse } from '@shared/data/api/schemas/knowledges'
import {
  type KnowledgeItem,
  type KnowledgeItemChunk,
  KnowledgeBaseSchema,
  KnowledgeItemChunkSchema
} from '@shared/data/types/knowledge'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { chooseNativeFile } from '../../../../scripts/e2e/regression/systemAutomation'
import { selectSidebarApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

interface OfficeFixture {
  file: string
  heading: string
  marker: string
  sentence: string
  /** Source syntax that must never reach a chunk once the document is converted to Markdown. */
  leakedMarkup: RegExp
}

const FIXTURES = [
  {
    file: 'sample.rtf',
    heading: 'MP-176 Rich Text Fixture',
    marker: 'MP176_RTF_MARKER_72071',
    sentence: 'an RTF data source is converted to readable prose',
    leakedMarkup: /\\rtf1|\\ansi|\\deff0|\\fonttbl|\\par\b/
  },
  {
    file: 'sample.odt',
    heading: 'MP-176 OpenDocument Fixture',
    marker: 'MP176_ODT_MARKER_40273',
    sentence: 'an OpenDocument text source is converted to readable prose',
    leakedMarkup: /<\?xml|<\/?(?:office|text|manifest):[^>]*>/
  }
] as const satisfies readonly OfficeFixture[]

const fixtureFor = (file: string) => FIXTURES.find((fixture) => fixture.file === file)!

/** Photoshop signature and header: a binary format no knowledge reader may treat as text. */
function unsupportedPsd(): Buffer {
  const header = Buffer.alloc(1024)
  header.write('8BPS', 0, 'ascii')
  header.writeUInt16BE(1, 4)
  header.writeUInt16BE(3, 12)
  header.writeUInt32BE(16, 14)
  header.writeUInt32BE(16, 18)
  header.writeUInt16BE(8, 22)
  header.writeUInt16BE(3, 24)
  return header
}

export async function knowledgeOfficeDocuments(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push({
    type: 'coverage-note',
    description:
      'BM25 base: the real picker, anydoc conversion, chunking and indexing run locally; the embedding phase has its own coverage in MP-60 and K-01.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'The native Open panel greys out extensions outside the Knowledge filter, so automation cannot pick an unsupported file there to observe the "Skipped N unsupported file(s)" toast. The rejection is checked through the same knowledge.add_items request the picker submits, and through the directory scan that skips it.'
  })

  // Repository fixtures are copied into the run-owned fixture root: the native picker only accepts
  // run-owned paths, and a real import must read the bytes that ship with the repository.
  const repositoryFixtures = resolve('tests/e2e/regression/fixtures/office-documents')
  const filesDirectory = join(app.paths.fixtures, 'MP-176', 'files')
  const folderDirectory = join(app.paths.fixtures, 'MP-176', 'office-folder')
  await mkdir(filesDirectory, { recursive: true })
  await mkdir(folderDirectory, { recursive: true })
  for (const { file } of FIXTURES) {
    await copyFile(join(repositoryFixtures, file), join(filesDirectory, file))
    await copyFile(join(repositoryFixtures, file), join(folderDirectory, file))
  }
  const psd = unsupportedPsd()
  await writeFile(join(filesDirectory, 'unsupported.psd'), psd)
  await writeFile(join(folderDirectory, 'unsupported.psd'), psd)
  // The application records resolved paths; macOS run directories often live behind a symlink.
  const files = await realpath(filesDirectory)
  const folder = await realpath(folderDirectory)
  const unsupportedPath = join(files, 'unsupported.psd')

  const baseResponse = (await page.evaluate(
    (name) => window.api.ipcApi.request('knowledge.create_base', { base: { name, chunkSize: 128, chunkOverlap: 0 } }),
    app.resourceName(`Office documents ${Date.now()}`)
  )) as IpcResult<unknown>
  expect(baseResponse, JSON.stringify(baseResponse)).toMatchObject({ ok: true })
  if (!baseResponse.ok) throw new Error(baseResponse.error.message)
  const base = KnowledgeBaseSchema.parse(baseResponse.data)
  let toasts: JSHandle<{ entries: { type: string; text: string }[]; stop: () => void }> | undefined
  try {
    await page.reload()
    await selectSidebarApp(page, 'Knowledge Base')
    await page.locator('[data-ui~="knowledge.navigation"]').getByText(base.name, { exact: true }).click()
    const panel = page.locator('[data-ui~="knowledge.content"]')
    await expect(panel.getByText('No data sources yet', { exact: true })).toBeVisible()
    // Toasts auto-dismiss; record every sonner toast as it mounts so a transient warning cannot escape.
    toasts = await page.evaluateHandle(() => {
      const entries: { type: string; text: string }[] = []
      const known = new Map<Element, number>()
      const record = () => {
        for (const toast of document.querySelectorAll('[data-sonner-toast]')) {
          let index = known.get(toast)
          if (index === undefined) {
            index = entries.length
            known.set(toast, index)
            entries.push({ type: toast.getAttribute('data-type') ?? '', text: '' })
          }
          entries[index].text = toast.textContent ?? ''
        }
      }
      const observer = new MutationObserver(record)
      observer.observe(document.body, { childList: true, subtree: true })
      record()
      return { entries, stop: () => observer.disconnect() }
    })

    const listItems = async (groupId: string | null): Promise<KnowledgeItem[]> => {
      const items: KnowledgeItem[] = []
      let cursor: string | undefined
      do {
        const response = await page.evaluate(
          ({ baseId, groupId, cursor }) =>
            window.api.dataApi.request({
              id: 'mp176-items',
              method: 'GET',
              path: `/knowledge-bases/${baseId}/items`,
              params: { groupId, cursor, limit: 100 }
            }),
          { baseId: base.id, groupId, cursor }
        )
        expect(response.status).toBe(200)
        const data = response.data as KnowledgeItemListResponse
        items.push(...data.items)
        cursor = data.nextCursor
      } while (cursor)
      return items
    }
    const itemBySource = async (source: string) => (await listItems(null)).find((item) => item.data.source === source)
    const chunksOf = async (itemId: string) => {
      const response = (await page.evaluate(
        ({ baseId, itemId }) => window.api.ipcApi.request('knowledge.list_item_chunks', { baseId, itemId }),
        { baseId: base.id, itemId }
      )) as IpcResult<KnowledgeItemChunk[]>
      expect(response, JSON.stringify(response)).toMatchObject({ ok: true })
      if (!response.ok) throw new Error(response.error.message)
      return KnowledgeItemChunkSchema.array().parse(response.data)
    }
    const waitUntilReady = async (item: KnowledgeItem): Promise<KnowledgeItem> => {
      await expect
        .poll(async () => (await listItems(item.groupId ?? null)).find(({ id }) => id === item.id)?.status, {
          timeout: 180_000,
          message: `${basename(item.data.source)} must finish indexing`
        })
        .toBe('completed')
      const ready = (await listItems(item.groupId ?? null)).find(({ id }) => id === item.id)!
      expect(ready.error).toBeNull()
      return ready
    }
    const assertReadableChunks = (item: KnowledgeItem, chunks: KnowledgeItemChunk[], fixture: OfficeFixture) => {
      expect(item.type).toBe('file')
      expect(chunks.length, `${fixture.file} must produce indexed chunks`).toBeGreaterThan(0)
      const text = chunks.map((chunk) => chunk.content).join('\n')
      expect(text).toContain(fixture.heading)
      expect(text).toContain(fixture.marker)
      expect(text).toContain(fixture.sentence)
      expect(text, 'Chunks must hold converted prose, not the source control words or markup').not.toMatch(
        fixture.leakedMarkup
      )
      expect(
        chunks.every((chunk) => chunk.itemId === item.id && chunk.metadata.source.endsWith(fixture.file)),
        'Every chunk must belong to its converted source'
      ).toBe(true)
    }
    const addSource = async (entry: 'File' | 'Folder', path: string) => {
      const add = page.getByRole('button', { name: 'Add Data Source', exact: true })
      if (await add.isVisible()) {
        await add.click()
        await page.getByRole('menuitem', { name: entry, exact: true }).click()
      } else {
        await page.getByRole('button', { name: entry, exact: true }).click()
      }
      chooseNativeFile(app.record.platform, { ...app.paths, fixtures: dirname(path) }, path)
    }
    const viewChunks = async (row: Locator, fixture: OfficeFixture, label: string) => {
      await row.hover()
      await row.getByRole('button', { name: 'More', exact: true }).click()
      await page.getByRole('menuitem', { name: 'View Chunks', exact: true }).click()
      await expect(panel.getByText(fixture.file, { exact: true })).toBeVisible()
      await expect(panel.getByText(fixture.marker, { exact: false })).toBeVisible()
      await expect(panel.getByText(fixture.sentence, { exact: false })).toBeVisible()
      await expect(panel).not.toContainText(fixture.leakedMarkup)
      const count = panel.getByText(/^[1-9]\d* chunks$/)
      await expect(count).toBeVisible()
      expect(Number.parseInt((await count.innerText()).trim(), 10)).toBeGreaterThan(0)
      await screenshot(label)
      await panel.getByRole('button', { name: 'Back', exact: true }).click()
      await expect(page.getByRole('button', { name: 'Add Data Source', exact: true })).toBeVisible()
    }

    for (const fixture of FIXTURES) {
      const source = join(files, fixture.file)
      await test.step(`Import ${fixture.file} through Add Data Source → File`, async () => {
        await addSource('File', source)
        const row = page.getByRole('row', { name: `Open ${fixture.file}`, exact: true })
        await expect(row).toBeVisible()
        await expect(row.getByText('Ready', { exact: true })).toBeVisible({ timeout: 180_000 })
        const item = await itemBySource(source)
        expect(item, `${fixture.file} must be stored as a file source`).toBeDefined()
        const ready = await waitUntilReady(item!)
        assertReadableChunks(ready, await chunksOf(ready.id), fixture)
        await screenshot(`MP-176 ${fixture.file} imported and ready`)
      })
      await test.step(`View Chunks shows readable ${fixture.file} prose`, async () => {
        await viewChunks(
          page.getByRole('row', { name: `Open ${fixture.file}`, exact: true }),
          fixture,
          `MP-176 ${fixture.file} readable chunks`
        )
      })
    }

    await test.step('Directory import lists the RTF and ODT files and skips the unsupported PSD', async () => {
      await addSource('Folder', folder)
      const folderRow = page.getByRole('row', { name: `Open ${basename(folder)}`, exact: true })
      await expect(folderRow).toBeVisible()
      await expect(folderRow.getByText('Ready', { exact: true })).toBeVisible({ timeout: 180_000 })
      const directory = await itemBySource(folder)
      expect(directory, 'The picked folder must be stored as a directory source').toBeDefined()
      expect(directory!.type).toBe('directory')
      // The folder scan reports only supported children; an unsupported sibling never becomes an item.
      await expect.poll(async () => (await listItems(directory!.id)).length, { timeout: 60_000 }).toBe(FIXTURES.length)
      const children = await listItems(directory!.id)
      expect(children.map((child) => child.data.source).sort()).toEqual(
        FIXTURES.map(({ file }) => join(folder, file)).sort()
      )
      expect(children.some((child) => child.data.source === join(folder, 'unsupported.psd'))).toBe(false)
      for (const child of children) {
        const ready = await waitUntilReady(child)
        assertReadableChunks(ready, await chunksOf(ready.id), fixtureFor(basename(child.data.source)))
      }
      await folderRow.click()
      for (const { file } of FIXTURES) {
        const row = page.getByRole('row', { name: `Open ${file}`, exact: true })
        await expect(row).toBeVisible()
        await expect(row.getByText('Ready', { exact: true })).toBeVisible()
      }
      await expect(page.getByRole('row', { name: 'Open unsupported.psd', exact: true })).toHaveCount(0)
      await screenshot('MP-176 directory import lists RTF and ODT children')
      await panel.getByRole('button', { name: 'Back', exact: true }).click()
    })

    await test.step('An unsupported PSD is rejected with a readable reason instead of being indexed', async () => {
      const rejected = (await page.evaluate(
        ({ baseId, path }) =>
          window.api.ipcApi.request('knowledge.add_items', {
            baseId,
            items: [{ type: 'file', data: { path, source: path } }]
          }),
        { baseId: base.id, path: unsupportedPath }
      )) as IpcResult<unknown>
      expect(rejected).toMatchObject({ ok: false, error: { message: expect.stringMatching(/unsupported/i) } })
      const sources = (await listItems(null)).map((item) => item.data.source)
      expect(sources).not.toContain(unsupportedPath)
      expect(sources.filter((source) => source.endsWith('.psd'))).toEqual([])
      const chunks = await Promise.all(
        (await listItems(null)).filter((item) => item.type === 'file').map((item) => chunksOf(item.id))
      )
      expect(JSON.stringify(chunks)).not.toContain('8BPS')
    })

    await test.step('No unsupported-format or submit failure toast accompanied the accepted documents', async () => {
      const entries = await toasts!.evaluate(({ entries, stop }) => {
        stop()
        return entries
      })
      await testInfo.attach('MP-176 toasts', {
        body: JSON.stringify(entries, null, 2),
        contentType: 'application/json'
      })
      expect(
        entries.filter(({ text }) => /unsupported|Failed to add data source|could not be saved/i.test(text)),
        'Accepted documents must not be reported as skipped or failed: ' + JSON.stringify(entries)
      ).toEqual([])
    })
  } finally {
    await toasts?.dispose().catch(() => undefined)
    await page.evaluate((baseId) => window.api.ipcApi.request('knowledge.delete_base', { baseId }), base.id)
  }
}
