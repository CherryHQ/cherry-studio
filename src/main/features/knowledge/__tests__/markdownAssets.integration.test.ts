import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { application } from '@application'

import { deleteKnowledgeItemFiles, getKnowledgeBaseFilePath, restoreMarkdownAssets } from '../pathStorage'

let root: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'knowledge-assets-'))
  vi.mocked(application.getPath).mockReturnValue(root)
})
afterEach(async () => {
  vi.mocked(application.getPath).mockReset()
  await fs.rm(root, { recursive: true, force: true })
})

it('restores renamed Markdown and removes only the restored assets on deletion', async () => {
  const source = getKnowledgeBaseFilePath('source', 'report.md')
  const dest = getKnowledgeBaseFilePath('restored', 'report_1.md')
  const images = getKnowledgeBaseFilePath('source', 'report.assets')
  const restored = getKnowledgeBaseFilePath('restored', 'report_1.assets')
  await fs.mkdir(images, { recursive: true })
  await fs.writeFile(path.join(images, '.cherry-mineru'), '')
  await fs.writeFile(path.join(images, 'a.png'), 'image')
  await fs.mkdir(path.dirname(dest), { recursive: true })
  await fs.writeFile(source, '![a](report.assets/a.png)')
  await fs.copyFile(source, dest)
  await restoreMarkdownAssets(source, dest)
  expect(await fs.readFile(dest, 'utf8')).toBe('![a](report_1.assets/a.png)')
  expect(await fs.readFile(path.join(restored, 'a.png'), 'utf8')).toBe('image')
  await deleteKnowledgeItemFiles('restored', [{ type: 'file', data: { indexedRelativePath: 'report_1.md' } }])
  await expect(fs.stat(restored)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(fs.stat(dest)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await fs.readFile(path.join(images, 'a.png'), 'utf8')).toBe('image')
})

it('does not remove a legacy material directory with the same stem', async () => {
  const images = getKnowledgeBaseFilePath('legacy', 'report.assets')
  await fs.mkdir(images, { recursive: true })
  await fs.writeFile(path.join(images, 'user.txt'), 'original')
  await deleteKnowledgeItemFiles('legacy', [{ type: 'file', data: { indexedRelativePath: 'report.md' } }])
  expect(await fs.readFile(path.join(images, 'user.txt'), 'utf8')).toBe('original')
})
