import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Locator } from '@playwright/test'

import type { KnowledgeItemListResponse } from '@shared/data/api/schemas/knowledges'
import { type KnowledgeAddItemInput, KnowledgeBaseSchema, KnowledgeItemChunkSchema } from '@shared/data/types/knowledge'
import { LATEST_PRIVACY_POLICY_VERSION } from '@shared/utils/constants'

import { captureMaskedScreenshot } from '../../../scripts/e2e/regression/screenshotEvidence'
import { expect, test } from './fixtures/electron.fixture'

const BLOCKED_REASON =
  'This folder was not rebuilt because it contains independently added documents. Its existing documents were kept.'

test('reindex keeps independently added documents and allows ordinary folders to rebuild', async ({
  mainWindow: page
}, testInfo) => {
  test.setTimeout(300_000)
  const sourceDir = await mkdtemp(join(tmpdir(), 'kb-27388-'))
  const protectedName = 'Protected folder'
  const ordinaryName = 'Ordinary folder'
  const protectedPath = join(sourceDir, protectedName)
  const ordinaryPath = join(sourceDir, ordinaryName)
  const originalText = 'This document came from the protected folder.'
  const originalBody = `# Original\n${originalText}\n`
  const noteText = 'This document was added separately from the directory scan.'
  const ordinaryText = 'This document can be rebuilt from disk.'
  const rebuiltMarker = 'KB27388_REBUILT'
  let baseId: string | undefined

  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, []))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }

  try {
    await mkdir(protectedPath)
    await mkdir(ordinaryPath)
    await writeFile(join(protectedPath, 'original.md'), originalBody)
    await writeFile(join(ordinaryPath, 'ordinary.md'), `# Ordinary\n${ordinaryText}\n`)

    const shell = page.locator('[data-ui="app.content"]').first()
    const onboarding = page.locator('[data-onboarding-language-select]')
    await expect(shell.or(onboarding).filter({ visible: true }).first()).toBeVisible({ timeout: 120_000 })
    await page.evaluate(
      (privacyVersion) =>
        window.api.preference.setMultiple({
          'app.language': 'en-US',
          'app.onboarding.provider_setup.status': 'skipped',
          'app.privacy.policy_version': privacyVersion
        }),
      LATEST_PRIVACY_POLICY_VERSION
    )
    await expect(shell).toBeVisible({ timeout: 60_000 })
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-US')

    const created = await page.evaluate(
      (name) =>
        window.api.ipcApi.request('knowledge.create_base', {
          base: { name, chunkSize: 128, chunkOverlap: 0 }
        }),
      `Directory rebuild ${Date.now()}`
    )
    expect(created, JSON.stringify(created)).toMatchObject({ ok: true })
    const base = KnowledgeBaseSchema.parse((created as { data: unknown }).data)
    baseId = base.id

    const addItems = async (items: KnowledgeAddItemInput[]) => {
      const result = await page.evaluate((input) => window.api.ipcApi.request('knowledge.add_items', input), {
        baseId: base.id,
        items
      })
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true })
    }
    const itemPath = `/knowledge-bases/${base.id}/items`
    const readItems = async () => {
      const response = await page.evaluate(
        (path) => window.api.dataApi.request({ id: 'kb-27388-read-items', method: 'GET', path }),
        itemPath
      )
      expect(response.status, JSON.stringify(response)).toBe(200)
      return (response.data as KnowledgeItemListResponse).items
    }
    const waitForCompletedItems = async (count: number) => {
      await expect
        .poll(async () => (await readItems()).map(({ status }) => status), { timeout: 60_000 })
        .toEqual(Array.from({ length: count }, () => 'completed'))
    }

    await addItems([{ type: 'directory', data: { source: protectedPath } }])
    await waitForCompletedItems(2)
    const protectedRoot = (await readItems()).find((item) => item.type === 'directory')!
    await addItems([
      {
        type: 'note',
        groupId: protectedRoot.id,
        data: { source: 'Independent note', content: noteText }
      },
      { type: 'directory', data: { source: ordinaryPath } }
    ])
    await waitForCompletedItems(5)

    const knowledgeNavButton = page.getByRole('button', { name: 'Knowledge Base', exact: true }).first()
    const launchpadButton = page.getByRole('button', { name: 'Launchpad', exact: true }).first()
    await expect(knowledgeNavButton.or(launchpadButton).first()).toBeVisible({ timeout: 120_000 })
    if (await knowledgeNavButton.isVisible()) {
      await knowledgeNavButton.click()
    } else {
      await launchpadButton.click()
      await page.getByRole('button', { name: 'Knowledge Base', exact: true }).last().click()
    }
    await page.locator('[data-ui~="knowledge.navigation"]').getByText(base.name, { exact: true }).click()
    const panel = page.locator('[data-ui~="knowledge.content"]')
    const grid = panel.getByRole('grid', { name: 'Data sources', exact: true })
    const protectedRow = grid.getByRole('row').filter({ has: page.getByText(protectedName, { exact: true }) })
    const ordinaryRow = grid.getByRole('row').filter({ has: page.getByText(ordinaryName, { exact: true }) })
    const reindex = async (row: Locator) => {
      await row.getByRole('button', { name: 'More', exact: true }).click()
      await page.getByRole('menuitem', { name: 'Reindex', exact: true }).click()
    }
    const snapshot = async () =>
      (await readItems())
        .map(({ id, groupId, type, data, status, error }) => ({
          id,
          groupId,
          type,
          data,
          status,
          error
        }))
        .sort((left, right) => left.id.localeCompare(right.id))
    const readChunks = async (itemId: string) => {
      const response = await page.evaluate(
        ({ baseId, itemId }) => window.api.ipcApi.request('knowledge.list_item_chunks', { baseId, itemId }),
        { baseId: base.id, itemId }
      )
      expect(response, JSON.stringify(response)).toMatchObject({ ok: true })
      return KnowledgeItemChunkSchema.array().parse((response as { data: unknown }).data)
    }
    const readStoredFile = async (itemId: string) => {
      const response = await page.evaluate(
        (itemId) => window.api.ipcApi.request('knowledge.get_file_path', { itemId }),
        itemId
      )
      expect(response, JSON.stringify(response)).toMatchObject({ ok: true })
      return readFile((response as { data: string }).data, 'utf8')
    }

    await expect(protectedRow.getByText('Ready', { exact: true })).toBeVisible()
    await expect(ordinaryRow.getByText('Ready', { exact: true })).toBeVisible()
    await screenshot('knowledge-rebuild-ready')
    const before = await snapshot()
    await testInfo.attach('knowledge-items-before-reindex', {
      body: JSON.stringify({ path: itemPath, items: before }, null, 2),
      contentType: 'application/json'
    })
    const protectedChildren = before.filter(
      ({ groupId, type }) => groupId === protectedRoot.id && (type === 'file' || type === 'note')
    )
    expect(protectedChildren).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'file', status: 'completed' }),
        expect.objectContaining({ type: 'note', status: 'completed' })
      ])
    )
    const protectedDocuments = await Promise.all(
      protectedChildren.map(async ({ id, type }) => {
        const chunks = await readChunks(id)
        expect(chunks.length).toBeGreaterThan(0)
        expect(chunks.map(({ content }) => content).join('\n')).toContain(type === 'file' ? originalText : noteText)
        const storedFile = type === 'file' ? await readStoredFile(id) : undefined
        if (type === 'file') expect(storedFile).toEqual(originalBody)
        return { id, chunks, storedFile }
      })
    )

    await reindex(protectedRow)
    const alert = page.getByRole('alert').filter({ hasText: 'Failed to reindex data source' })
    for (const phrase of ['independently added documents', 'existing documents were kept']) {
      const message = alert.getByText(phrase, { exact: false })
      await expect(message).toBeVisible()
      expect(
        await message.evaluate((element) => ({
          overflowX: element.scrollWidth - element.clientWidth,
          overflowY: element.scrollHeight - element.clientHeight
        }))
      ).toEqual({ overflowX: 0, overflowY: 0 })
    }
    await screenshot('knowledge-rebuild-blocked-toast')

    await page.mouse.move(0, 0)
    await expect(protectedRow.getByText('Error', { exact: true })).toBeVisible()
    const reason = protectedRow.getByText(BLOCKED_REASON, { exact: true })
    await expect(reason).toBeVisible()
    const reasonBox = (await reason.boundingBox())!
    const rowBox = (await protectedRow.boundingBox())!
    expect(reasonBox).not.toBeNull()
    expect(rowBox).not.toBeNull()
    expect(reasonBox.y).toBeGreaterThanOrEqual(rowBox.y)
    expect(reasonBox.y + reasonBox.height).toBeLessThanOrEqual(rowBox.y + rowBox.height)
    expect(reasonBox.x).toBeGreaterThanOrEqual(rowBox.x)
    expect(reasonBox.x + reasonBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width)
    await expect(alert).toBeHidden()
    await screenshot('knowledge-rebuild-blocked-row')

    const after = await snapshot()
    await testInfo.attach('knowledge-items-after-blocked-reindex', {
      body: JSON.stringify({ path: itemPath, items: after }, null, 2),
      contentType: 'application/json'
    })
    expect(after).toEqual(
      before.map((item) =>
        item.id === protectedRoot.id ? { ...item, status: 'failed', error: 'directory_rebuild_blocked' } : item
      )
    )
    for (const { id, chunks, storedFile } of protectedDocuments) {
      expect(await readChunks(id)).toEqual(chunks)
      if (storedFile !== undefined) expect(await readStoredFile(id)).toEqual(storedFile)
    }

    const ordinaryRoot = after.find(({ type, data }) => type === 'directory' && data.source === ordinaryPath)!
    const oldChild = after.find(({ groupId }) => groupId === ordinaryRoot.id)!
    await writeFile(join(ordinaryPath, 'ordinary.md'), `# Ordinary\n${rebuiltMarker}\n`)
    await reindex(ordinaryRow)
    // A new completed child proves that Ready belongs to the new rebuild.
    await expect
      .poll(async () => {
        const items = await readItems()
        return {
          rootStatus: items.find(({ id }) => id === ordinaryRoot.id)?.status,
          children: items.filter(({ groupId }) => groupId === ordinaryRoot.id).map(({ id, status }) => ({ id, status }))
        }
      })
      .toEqual({
        rootStatus: 'completed',
        children: [{ id: expect.not.stringMatching(oldChild.id), status: 'completed' }]
      })
    const rebuiltChild = (await readItems()).find(({ groupId }) => groupId === ordinaryRoot.id)!
    const rebuiltChunks = await readChunks(rebuiltChild.id)
    expect(rebuiltChunks.length).toBeGreaterThan(0)
    const rebuiltText = rebuiltChunks.map(({ content }) => content).join('\n')
    expect(rebuiltText).toContain(rebuiltMarker)
    expect(rebuiltText).not.toContain(ordinaryText)
    await expect(ordinaryRow.getByText('Error', { exact: true })).toHaveCount(0)
    await expect(ordinaryRow.getByText('Ready', { exact: true })).toBeVisible()
    await screenshot('knowledge-rebuild-ordinary-ready')
  } finally {
    if (baseId) {
      await page
        .evaluate((baseId) => window.api.ipcApi.request('knowledge.delete_base', { baseId }), baseId)
        .catch(() => {})
    }
    await rm(sourceDir, { recursive: true, force: true })
  }
})
