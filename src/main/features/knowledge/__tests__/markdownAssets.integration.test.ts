import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { application } from '@application'
import * as files from '@main/utils/file'
import { markdownAssetsPath } from '@main/utils/markdownAssets'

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

it.each([true, false])('cleans unpublished index paths only for marked assets (marked=%s)', async (marked) => {
  const pdf = getKnowledgeBaseFilePath('pending', 'paper.pdf')
  const md = getKnowledgeBaseFilePath('pending', 'paper.md')
  const assets = markdownAssetsPath(md)
  await fs.mkdir(assets, { recursive: true })
  await fs.writeFile(pdf, 'pdf')
  await fs.writeFile(md, 'markdown')
  await fs.writeFile(path.join(assets, 'a.png'), 'image')
  if (marked) await fs.writeFile(path.join(assets, '.cherry-mineru'), '')
  await deleteKnowledgeItemFiles('pending', [{ type: 'file', data: { relativePath: 'paper.pdf' } }])
  await expect(fs.stat(pdf)).rejects.toMatchObject({ code: 'ENOENT' })
  if (marked) {
    await expect(fs.stat(assets)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(md)).rejects.toMatchObject({ code: 'ENOENT' })
  } else {
    expect(await fs.readFile(md, 'utf8')).toBe('markdown')
    expect(await fs.readFile(path.join(assets, 'a.png'), 'utf8')).toBe('image')
  }
})

it('removes other assets and all files and prunes empty directories after EBUSY', async () => {
  const raw = path.dirname(getKnowledgeBaseFilePath('batch', 'a.pdf'))
  const items = ['a', 'b'].map((name) => ({
    type: 'file',
    data: { relativePath: name + '.pdf', indexedRelativePath: name + '.md' }
  }))
  for (const { data } of items) {
    const assets = markdownAssetsPath(path.join(raw, data.indexedRelativePath))
    await fs.mkdir(assets, { recursive: true })
    await fs.writeFile(path.join(assets, '.cherry-mineru'), '')
    await fs.writeFile(path.join(raw, data.relativePath), 'pdf')
    await fs.writeFile(path.join(raw, data.indexedRelativePath), 'md')
  }
  await fs.mkdir(path.join(raw, 'docs'))
  await fs.writeFile(path.join(raw, 'docs/c.txt'), 'text')
  const locked = markdownAssetsPath(path.join(raw, 'a.md'))
  const busy = Object.assign(new Error('locked'), { code: 'EBUSY' })
  const removeDir = files.removeDir
  const spy = vi.spyOn(files, 'removeDir').mockImplementation(async (target) => {
    if (target === locked) throw busy
    await removeDir(target)
  })
  try {
    await expect(
      deleteKnowledgeItemFiles('batch', [...items, { type: 'file', data: { relativePath: 'docs/c.txt' } }])
    ).rejects.toBe(busy)
    expect(await fs.readdir(raw)).toEqual([path.basename(locked)])
  } finally {
    spy.mockRestore()
  }
})

it('restores renamed Markdown and removes only the restored assets on deletion', async () => {
  const source = getKnowledgeBaseFilePath('source', 'report.md')
  const dest = getKnowledgeBaseFilePath('restored', 'report_1.md')
  const images = getKnowledgeBaseFilePath('source', '.report.assets')
  const restored = getKnowledgeBaseFilePath('restored', '.report_1.assets')
  await fs.mkdir(images, { recursive: true })
  await fs.writeFile(path.join(images, '.cherry-mineru'), '')
  await fs.writeFile(path.join(images, 'a.png'), 'image')
  await fs.mkdir(path.dirname(dest), { recursive: true })
  await fs.writeFile(source, '![a](.report.assets/a.png)')
  await fs.copyFile(source, dest)
  await restoreMarkdownAssets(source, dest)
  expect(await fs.readFile(dest, 'utf8')).toBe('![a](.report_1.assets/a.png)')
  expect(await fs.readFile(path.join(restored, 'a.png'), 'utf8')).toBe('image')
  await deleteKnowledgeItemFiles('restored', [{ type: 'file', data: { indexedRelativePath: 'report_1.md' } }])
  await expect(fs.stat(restored)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(fs.stat(dest)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await fs.readFile(path.join(images, 'a.png'), 'utf8')).toBe('image')
})

it('does not remove a legacy material directory with the same stem', async () => {
  const images = getKnowledgeBaseFilePath('legacy', '.report.assets')
  await fs.mkdir(images, { recursive: true })
  await fs.writeFile(path.join(images, 'user.txt'), 'original')
  await deleteKnowledgeItemFiles('legacy', [{ type: 'file', data: { indexedRelativePath: 'report.md' } }])
  expect(await fs.readFile(path.join(images, 'user.txt'), 'utf8')).toBe('original')
})
