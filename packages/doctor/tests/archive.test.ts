import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { extractArchive, safeJoin, writeArchive } from '../src/backup/archive'

const directories: string[] = []

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'doctor-archive-'))
  directories.push(directory)
  return directory
}

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true })
})

describe('backup archive', () => {
  it('round-trips files and reports per-entry digests', async () => {
    const directory = tempDir()
    const nested = join(directory, 'input.txt')
    writeFileSync(nested, 'hello doctor')
    const archive = join(directory, 'backup.tar.gz')

    const result = await writeArchive(
      [
        { name: 'db/cherrystudio.sqlite', data: Buffer.from('sqlite bytes') },
        { name: 'notes/input.txt', filePath: nested }
      ],
      archive
    )
    expect(result.entries['db/cherrystudio.sqlite'].size).toBe(12)

    const extracted = await extractArchive(archive, join(directory, 'out'))
    expect(extracted.entries['notes/input.txt']).toEqual(result.entries['notes/input.txt'])
    expect(readFileSync(join(directory, 'out', 'notes', 'input.txt'), 'utf8')).toBe('hello doctor')
  })

  it('extracts only the entries requested by the filter', async () => {
    const directory = tempDir()
    const archive = join(directory, 'backup.tar.gz')
    await writeArchive(
      [
        { name: 'db/cherrystudio.sqlite', data: Buffer.from('db') },
        { name: 'logs/app.log', data: Buffer.from('log') }
      ],
      archive
    )

    const extracted = await extractArchive(archive, join(directory, 'out'), (name) => name.startsWith('db/'))
    expect(Object.keys(extracted.entries)).toEqual(['db/cherrystudio.sqlite'])
    expect(extracted.skipped).toEqual(['logs/app.log'])
  })

  it('rejects entries that escape the destination directory', () => {
    expect(() => safeJoin('/tmp/doctor', '../escape')).toThrow(/escapes/)
  })
})
