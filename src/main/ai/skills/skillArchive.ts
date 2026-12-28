import * as fs from 'node:fs'
import * as path from 'node:path'
import { buffer } from 'node:stream/consumers'

import { isOutsidePath, openReadableFileSnapshot } from '@main/utils/file'
import { findSkillMdPath } from '@main/utils/markdownParser'
import { AbsoluteFilePathSchema } from '@shared/types/file'

export const MAX_SKILL_SIZE = 100 * 1024 * 1024 // 100MB
export const MAX_SKILL_FILES = 20_000

/** Export the complete package without following links outside the installed skill. */
export async function exportSkillArchive(skillDir: string): Promise<Uint8Array> {
  const root = await fs.promises.realpath(skillDir)
  if (!(await findSkillMdPath(root))) throw new Error('Missing SKILL.md')
  const entries: { name: string; data: Buffer; mode: number }[] = []
  let size = 0
  let count = 0
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
      if (++count > MAX_SKILL_FILES) throw new Error('Skill has too many files')
      const filename = path.join(directory, entry.name)
      const real = await fs.promises.realpath(filename)
      if (entry.isSymbolicLink() || isOutsidePath(path.relative(root, real))) {
        throw new Error('Cannot export a skill containing symbolic links')
      }
      if (entry.isDirectory()) {
        await walk(filename)
      } else if (entry.isFile()) {
        const snapshot = await openReadableFileSnapshot(AbsoluteFilePathSchema.parse(real))
        try {
          if (size + snapshot.size > MAX_SKILL_SIZE) throw new Error('Skill exceeds the export size limit')
          const chunks: Buffer[] = []
          for await (const chunk of snapshot.createReadStream()) {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            size += bytes.length
            if (size > MAX_SKILL_SIZE) throw new Error('Skill exceeds the export size limit')
            chunks.push(bytes)
          }
          entries.push({
            name: path.relative(root, filename).split(path.sep).join('/'),
            data: Buffer.concat(chunks),
            mode: (await fs.promises.stat(real)).mode
          })
        } finally {
          await snapshot.close()
        }
      } else {
        throw new Error('Cannot export a non-regular skill file')
      }
    }
  }
  await walk(root)
  const { ZipArchive } = await import('archiver')
  const archive = new ZipArchive()
  for (const entry of entries) archive.append(entry.data, { name: entry.name, mode: entry.mode })
  const [, archived] = await Promise.all([archive.finalize(), buffer(archive)])
  return archived
}
