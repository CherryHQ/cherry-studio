import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import StreamZip from 'node-stream-zip'

import { loggerService } from '@logger'
import { atomicWriteFile } from '@main/utils/file'
import { ASSET_MARKER, markdownAssetsPath, ownsMarkdownAssets, rewriteMarkdownImages } from '@main/utils/markdownAssets'
import type { AbsoluteFilePath } from '@shared/types/file'
import { MB } from '@shared/utils/constants'

const logger = loggerService.withContext('MineruImages')

async function publish(output: AbsoluteFilePath, data: string | Buffer, stage?: string) {
  const target = markdownAssetsPath(output)
  const owned = await ownsMarkdownAssets(target)
  if (stage && !owned) {
    const existing = await fs.lstat(target).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (existing) throw new Error('MinerU image directory already exists')
  }
  const backup = owned ? path.join(path.dirname(output), '.mineru-backup-' + randomUUID()) : undefined
  if (backup) await fs.rename(target, backup)
  let installed = false
  try {
    if (stage) {
      await fs.rename(stage, target)
      installed = true
    }
    await atomicWriteFile(output, data)
  } catch (error) {
    if (installed) await fs.rm(target, { recursive: true, force: true })
    if (backup) await fs.rename(backup, target)
    throw error
  }
  if (backup) {
    await fs
      .rm(backup, { recursive: true, force: true })
      .catch((error) => logger.warn('Failed to remove previous MinerU images', error))
  }
}

function regularFile(entry: StreamZip.ZipEntry) {
  const mode = (entry.attr >>> 16) & 0xf000
  return (
    !entry.isDirectory &&
    (!mode || mode === 0x8000) &&
    !/[\\:\0]/.test(entry.name) &&
    entry.name
      .replace(/^(?:\.\/)+/, '')
      .split('/')
      .every((part) => part && !part.startsWith('.'))
  )
}

async function readLimited(
  zip: InstanceType<typeof StreamZip.async>,
  entry: StreamZip.ZipEntry,
  limit: number,
  signal?: AbortSignal
) {
  const error = new Error('MinerU result exceeds extraction limit')
  if (entry.size > limit) throw error
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of await zip.stream(entry)) {
    signal?.throwIfAborted()
    const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    size += data.length
    if (size > limit) throw error
    chunks.push(data)
  }
  return Buffer.concat(chunks, size)
}

export async function persistMineruZip(
  zipPath: string,
  output: AbsoluteFilePath,
  extractImages: boolean,
  signal?: AbortSignal
) {
  const zip = new StreamZip.async({ file: zipPath })
  const target = markdownAssetsPath(output)
  let stage: string | undefined
  try {
    const entries = Object.values(await zip.entries())
    const md = entries.find((entry) => regularFile(entry) && /\.md$/i.test(entry.name))
    if (!md) throw new Error('Result zip does not contain a markdown file')
    const bytes = await readLimited(zip, md, 20 * MB, signal)
    const prefix = md.name.slice(0, md.name.lastIndexOf('/') + 1) + 'images/'
    const names = new Map<string, string>()
    const used = new Set<string>()
    let remaining = 200 * MB - bytes.length
    if (extractImages) {
      for (const entry of entries) {
        if (!entry.name.startsWith(prefix) || !regularFile(entry)) continue
        const original = entry.name.slice(prefix.length)
        if (
          !/^[^/<>:"|?*]+\.(?:jpe?g|png|gif|webp|bmp|svg|avif)$/i.test(original) ||
          /^(?:con|prn|aux|nul|com\d|lpt\d)\./i.test(original)
        ) {
          continue
        }
        if (names.size >= 500) throw new Error('Too many MinerU images')
        const image = await readLimited(zip, entry, Math.min(remaining, 20 * MB), signal)
        remaining -= image.length
        if (!stage) {
          await fs.mkdir(path.dirname(output), { recursive: true })
          stage = await fs.mkdtemp(path.join(path.dirname(output), '.mineru-'))
          await fs.writeFile(path.join(stage, ASSET_MARKER), '')
        }
        let name = original
        for (let i = 1; used.has(name.normalize().toLowerCase()); i++) name = i + '-' + original
        used.add(name.normalize().toLowerCase())
        await fs.writeFile(path.join(stage, name), image, { flag: 'wx', signal })
        names.set(original, name)
      }
    }
    const data = stage ? rewriteMarkdownImages(bytes.toString('utf8'), 'images', target, names) : bytes
    signal?.throwIfAborted()
    await publish(output, data, stage)
  } finally {
    if (stage) {
      await fs
        .rm(stage, { recursive: true, force: true })
        .catch((error) => logger.warn('Failed to clean MinerU staging directory', error))
    }
    await zip.close().catch((error) => logger.warn('Failed to close MinerU archive', error))
  }
}
