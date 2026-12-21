import { mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Page, type TestInfo, test } from '@playwright/test'

import type { KnowledgeItemListResponse } from '@shared/data/api/schemas/knowledges'
import { type KnowledgeItem, KnowledgeBaseSchema } from '@shared/data/types/knowledge'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { chooseNativeFile } from '../../../../scripts/e2e/regression/systemAutomation'
import { selectSidebarApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

interface EdgeWhitespaceDirectory {
  /** On-disk subdirectory name; every one differs from the others only by edge whitespace. */
  name: string
  /** Visible title the data source list must render for it. */
  visible: string
}

interface DirectoryRowTitle {
  accessibleName: string | null
  /** Raw DOM `title` attribute: the unmodified source path. */
  source: string | null
  text: string | null
}

// Win32 strips a trailing ASCII space or period from directory names, so the edge whitespace here is
// U+00A0 / U+2002 plus one leading ASCII space; all of them are legal folder names on both CI platforms.
const EDGE_WHITESPACE_DIRECTORIES = [
  { name: 'Unicode', visible: 'Unicode' },
  { name: 'Unicode\u00A0', visible: 'Unicode[U+00A0]' },
  { name: 'Unicode\u2002', visible: 'Unicode[U+2002]' },
  { name: '\u00A0', visible: '[U+00A0]' },
  { name: ' Unicode', visible: '␣Unicode' },
  // Interior whitespace is not an edge and must stay untouched.
  { name: 'In\u3000side', visible: 'In\u3000side' }
] as const satisfies readonly EdgeWhitespaceDirectory[]

const FOLDER_NAME = 'Edge Whitespace'

/** A directory without an indexable file is dropped by the folder scan, so every one gets a note. */
async function createFixtureTree(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true })
  for (const { name } of EDGE_WHITESPACE_DIRECTORIES) {
    const directory = join(folder, name)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'note.md'), `# MP-178\n\nSource directory: ${JSON.stringify(name)}\n`)
  }
}

export async function knowledgeDirectoryEdgeWhitespace(
  app: RegressionApp,
  page: Page,
  testInfo: TestInfo
): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push({
    type: 'coverage-note',
    description:
      'BM25 base: the real native folder picker, directory scan, copy and indexing run locally on Markdown fixtures; no model or embedding provider is involved.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'The tab marker (␉) and a trailing ASCII space (␣) are not exercised: Win32 strips trailing spaces from directory names and the Windows filename rules reject control characters, so such folders cannot be indexed on the Windows runner. The ASCII-space marker is covered by a leading-space directory; the tab marker stays with the renderer unit test.'
  })

  // The native picker only accepts run-owned paths. The application records resolved paths, and macOS
  // run directories often live behind a symlink, so the on-disk tree is compared through its real path.
  const fixtureRoot = join(app.paths.fixtures, 'MP-178')
  await createFixtureTree(join(fixtureRoot, FOLDER_NAME))
  const folder = await realpath(join(fixtureRoot, FOLDER_NAME))

  const baseResponse = (await page.evaluate(
    (name) => window.api.ipcApi.request('knowledge.create_base', { base: { name } }),
    app.resourceName(`Edge whitespace titles ${Date.now()}`)
  )) as IpcResult<unknown>
  expect(baseResponse, JSON.stringify(baseResponse)).toMatchObject({ ok: true })
  if (!baseResponse.ok) throw new Error(baseResponse.error.message)
  const base = KnowledgeBaseSchema.parse(baseResponse.data)

  let bodyCompleted = false
  try {
    await page.reload()
    await selectSidebarApp(page, 'Knowledge Base')
    await page.locator('[data-ui~="knowledge.navigation"]').getByText(base.name, { exact: true }).click()
    const panel = page.locator('[data-ui~="knowledge.content"]')
    const grid = panel.getByRole('grid', { name: 'Data sources', exact: true })
    await expect(panel.getByText('No data sources yet', { exact: true })).toBeVisible()

    const listItems = async (groupId: string | null): Promise<KnowledgeItem[]> => {
      const items: KnowledgeItem[] = []
      let cursor: string | undefined
      do {
        const response = await page.evaluate(
          ({ baseId, groupId, cursor }) =>
            window.api.dataApi.request({
              id: 'mp178-items',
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

    await test.step('Import a folder whose subdirectories differ only by edge whitespace', async () => {
      const add = page.getByRole('button', { name: 'Add Data Source', exact: true })
      if (await add.isVisible()) {
        await add.click()
        await page.getByRole('menuitem', { name: 'Folder', exact: true }).click()
      } else {
        await page.getByRole('button', { name: 'Folder', exact: true }).click()
      }
      chooseNativeFile(app.record.platform, app.paths, folder)

      const folderRow = grid.getByRole('row', { name: `Open ${FOLDER_NAME}`, exact: true })
      await expect(folderRow).toBeVisible({ timeout: 60_000 })
      await expect.poll(async () => (await listItems(null)).length, { timeout: 60_000 }).toBe(1)
      const [rootItem] = await listItems(null)
      expect(rootItem.type).toBe('directory')
      expect(rootItem.data.source, 'The picked folder must be stored as a directory source').toBe(folder)
      // The scan copies every supported file first and only then writes the child rows.
      await expect
        .poll(async () => (await listItems(rootItem.id)).length, {
          timeout: 180_000,
          message: 'The folder scan must list every subdirectory'
        })
        .toBe(EDGE_WHITESPACE_DIRECTORIES.length)
      const children = await listItems(rootItem.id)
      expect(children.map((child) => child.type)).toEqual(
        Array.from({ length: EDGE_WHITESPACE_DIRECTORIES.length }, () => 'directory')
      )
      expect(children.map((child) => child.data.source).sort()).toEqual(
        EDGE_WHITESPACE_DIRECTORIES.map(({ name }) => join(folder, name)).sort()
      )
      await screenshot('MP-178 folder imported with edge-whitespace subdirectories')
    })

    await test.step('Subdirectory rows mark edge whitespace by code point and keep the original path', async () => {
      await grid.getByRole('row', { name: `Open ${FOLDER_NAME}`, exact: true }).click()
      await expect(panel.getByRole('button', { name: 'Back', exact: true })).toBeVisible()
      const rows = grid.getByRole('rowgroup').getByRole('row')
      await expect(rows).toHaveCount(EDGE_WHITESPACE_DIRECTORIES.length)

      // Playwright trims and folds whitespace in text and attribute matchers, which would equate
      // "Unicode" with "Unicode\u00A0"; the raw DOM strings are read and compared instead.
      const titles = await rows.evaluateAll((elements): DirectoryRowTitle[] =>
        elements.map((row) => {
          const label = row.querySelector('span[title]')
          return {
            accessibleName: row.getAttribute('aria-label'),
            source: label?.getAttribute('title') ?? null,
            text: label?.textContent ?? null
          }
        })
      )
      await testInfo.attach('MP-178 directory row titles', {
        body: JSON.stringify({ folder, titles }, null, 2),
        contentType: 'application/json'
      })

      expect(titles.map(({ source }) => source).sort()).toEqual(
        EDGE_WHITESPACE_DIRECTORIES.map(({ name }) => join(folder, name)).sort()
      )
      const rowsBySource = new Map(titles.map(({ source, ...row }) => [source, row] as const))
      for (const { name, visible } of EDGE_WHITESPACE_DIRECTORIES) {
        const row = rowsBySource.get(join(folder, name))
        expect(row?.text, `visible title of ${JSON.stringify(name)}`).toBe(visible)
        expect(row?.accessibleName, `accessible name of ${JSON.stringify(name)}`).toBe(`Open ${visible}`)
      }
      const visibleTitles = titles.map(({ text }) => text)
      expect(new Set(visibleTitles).size, 'No two subdirectories may share a visible title').toBe(
        EDGE_WHITESPACE_DIRECTORIES.length
      )
      for (const text of visibleTitles) expect(text?.trim(), 'No subdirectory may render as a blank row').toBeTruthy()
      await screenshot('MP-178 subdirectory titles inside the folder')
    })
    bodyCompleted = true
  } finally {
    try {
      const deleted = (await page.evaluate(
        (baseId) => window.api.ipcApi.request('knowledge.delete_base', { baseId }),
        base.id
      )) as IpcResult<void>
      const message = deleted.ok
        ? 'MP-178 deletes its knowledge base'
        : `MP-178 could not delete its knowledge base (${deleted.error.code}: ${deleted.error.message})`
      if (bodyCompleted) expect(deleted.ok, message).toBe(true)
      else if (!deleted.ok) testInfo.annotations.push({ type: 'cleanup-error', description: message })
    } catch (error) {
      if (bodyCompleted) throw error
      testInfo.annotations.push({
        type: 'cleanup-error',
        description: `MP-178 knowledge base deletion failed: ${String(error)}`
      })
    } finally {
      // The generated tree is not evidence; whitespace-only names must not reach the uploaded fixtures.
      await rm(fixtureRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
