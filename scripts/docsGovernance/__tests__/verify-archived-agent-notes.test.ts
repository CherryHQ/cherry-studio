import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { ARCHIVE_MANIFEST_REL, checkArchivedAgentNotes, sha256Hex } from '../verify-archived-agent-notes'

const tempDirs: string[] = []

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-archive-seal-'))
  tempDirs.push(dir)
  fs.mkdirSync(path.join(dir, '.agents/notes/archived/bug-fix'), { recursive: true })
  return dir
}

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('verify-archived-agent-notes', () => {
  it('passes when every archived file matches its SHA-256 and metadata in manifest.json', () => {
    const root = makeTempRepo()
    const noteRel = '.agents/notes/archived/bug-fix/2026-11-01-old-quirk.md'
    const body = '# Agent Note: Old quirk\n'
    fs.writeFileSync(path.join(root, noteRel), body)
    fs.writeFileSync(
      path.join(root, ARCHIVE_MANIFEST_REL),
      JSON.stringify({
        version: 1,
        entries: [
          {
            path: noteRel,
            sha256: sha256Hex(body),
            archivedAt: '2026-12-25',
            disposition: 'B1',
            successor: 'src/main/window.ts (@quirk window-blur)'
          }
        ]
      })
    )

    expect(checkArchivedAgentNotes(root)).toEqual([])
  })

  it('rejects tampered archived files whose SHA-256 no longer matches manifest.json', () => {
    const root = makeTempRepo()
    const noteRel = '.agents/notes/archived/bug-fix/2026-11-01-old-quirk.md'
    const original = '# Agent Note: Old quirk\n'
    fs.writeFileSync(path.join(root, noteRel), `${original}Tampered edit.\n`)
    fs.writeFileSync(
      path.join(root, ARCHIVE_MANIFEST_REL),
      JSON.stringify({
        version: 1,
        entries: [
          {
            path: noteRel,
            sha256: sha256Hex(original),
            archivedAt: '2026-12-25',
            disposition: 'B1',
            successor: 'src/main/window.ts'
          }
        ]
      })
    )

    expect(checkArchivedAgentNotes(root)).toEqual(expect.arrayContaining([expect.stringContaining('SHA-256 mismatch')]))
  })

  it('rejects unsealed files on disk and orphan manifest entries', () => {
    const root = makeTempRepo()
    const unsealedRel = '.agents/notes/archived/bug-fix/2026-11-02-unsealed.md'
    const deletedRel = '.agents/notes/archived/bug-fix/2026-11-03-deleted.md'
    fs.writeFileSync(path.join(root, unsealedRel), '# Unsealed\n')
    fs.writeFileSync(
      path.join(root, ARCHIVE_MANIFEST_REL),
      JSON.stringify({
        version: 1,
        entries: [
          {
            path: deletedRel,
            sha256: sha256Hex('gone'),
            archivedAt: '2026-12-25',
            disposition: 'B4',
            successor: 'deleted mechanical patch'
          }
        ]
      })
    )

    const errors = checkArchivedAgentNotes(root)
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`${unsealedRel}: archived file is missing`),
        expect.stringContaining(`${deletedRel}: listed in ${ARCHIVE_MANIFEST_REL} but missing on disk`)
      ])
    )
  })
})
