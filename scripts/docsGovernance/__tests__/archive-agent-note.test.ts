import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { archiveAgentNote } from '../archive-agent-note'
import { checkArchivedAgentNotes } from '../verify-archived-agent-notes'

const tempDirs: string[] = []

function makeFixtureRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-archive-cli-'))
  tempDirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content)
  }
  return dir
}

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('archiveAgentNote', () => {
  it('moves implemented EN+ZH notes to archived/, removes .i18n.yaml, and seals SHA-256 in manifest.json', () => {
    const root = makeFixtureRepo({
      '.agents/notes/archived/manifest.json': JSON.stringify({ version: 1, entries: [] }),
      '.agents/notes/implemented/bug-fix/2026-10-01-sample.md': '# Sample\n\nStatus: implemented\n',
      '.agents/notes/implemented/bug-fix/2026-10-01-sample.zh.md': '# 示例\n\nStatus: implemented\n',
      '.agents/notes/implemented/bug-fix/2026-10-01-sample.i18n.yaml': 'a: 1\n',
      'src/main/sample.ts': 'export const ok = true\n'
    })

    const res = archiveAgentNote(root, {
      notePath: '.agents/notes/implemented/bug-fix/2026-10-01-sample.md',
      disposition: 'B1',
      successor: 'src/main/sample.ts:1 (@quirk sample)',
      archivedAt: '2026-12-25'
    })

    expect(res.moved).toHaveLength(2)
    expect(res.removedSidecar).toBe('.agents/notes/implemented/bug-fix/2026-10-01-sample.i18n.yaml')
    expect(fs.existsSync(path.join(root, '.agents/notes/implemented/bug-fix/2026-10-01-sample.md'))).toBe(false)
    expect(fs.existsSync(path.join(root, '.agents/notes/archived/bug-fix/2026-10-01-sample.md'))).toBe(true)
    expect(fs.existsSync(path.join(root, '.agents/notes/archived/bug-fix/2026-10-01-sample.zh.md'))).toBe(true)
    expect(checkArchivedAgentNotes(root)).toEqual([])
  })

  it('rejects archiving proposed notes directly (INV-CTX-06) and rejects missing successor paths', () => {
    const root = makeFixtureRepo({
      '.agents/notes/archived/manifest.json': JSON.stringify({ version: 1, entries: [] }),
      '.agents/notes/proposed/feature/2026-10-01-spec.md': '# Spec\n',
      '.agents/notes/implemented/bug-fix/2026-10-01-fix.md': '# Fix\n'
    })

    expect(() =>
      archiveAgentNote(root, {
        notePath: '.agents/notes/proposed/feature/2026-10-01-spec.md',
        disposition: 'superseded',
        successor: '.agents/notes/archived/manifest.json'
      })
    ).toThrow(/implemented\/ or \.agents\/notes\/rejected\//u)

    expect(() =>
      archiveAgentNote(root, {
        notePath: '.agents/notes/implemented/bug-fix/2026-10-01-fix.md',
        disposition: 'B1',
        successor: 'src/main/does-not-exist.ts'
      })
    ).toThrow(/successor path does not exist/u)
  })

  it('preflights destination collisions before mutating any source files or sidecars', () => {
    const root = makeFixtureRepo({
      '.agents/notes/archived/manifest.json': JSON.stringify({ version: 1, entries: [] }),
      '.agents/notes/archived/bug-fix/2026-10-01-sample.zh.md': '# Existing archived ZH\n',
      '.agents/notes/implemented/bug-fix/2026-10-01-sample.md': '# Sample\n',
      '.agents/notes/implemented/bug-fix/2026-10-01-sample.zh.md': '# 示例\n',
      '.agents/notes/implemented/bug-fix/2026-10-01-sample.i18n.yaml': 'pair: 1\n',
      'src/main/sample.ts': 'export const ok = true\n'
    })

    expect(() =>
      archiveAgentNote(root, {
        notePath: '.agents/notes/implemented/bug-fix/2026-10-01-sample.md',
        disposition: 'B1',
        successor: 'src/main/sample.ts:1'
      })
    ).toThrow(/Archive destination already exists: \.agents\/notes\/archived\/bug-fix\/2026-10-01-sample\.zh\.md/u)

    // English source and sidecar MUST still be untouched on disk!
    expect(fs.existsSync(path.join(root, '.agents/notes/implemented/bug-fix/2026-10-01-sample.md'))).toBe(true)
    expect(fs.existsSync(path.join(root, '.agents/notes/implemented/bug-fix/2026-10-01-sample.zh.md'))).toBe(true)
    expect(fs.existsSync(path.join(root, '.agents/notes/implemented/bug-fix/2026-10-01-sample.i18n.yaml'))).toBe(true)
    expect(fs.existsSync(path.join(root, '.agents/notes/archived/bug-fix/2026-10-01-sample.md'))).toBe(false)
  })
})
