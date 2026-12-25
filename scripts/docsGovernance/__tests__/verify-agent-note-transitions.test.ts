import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { checkAgentNoteTransition, collectAgentNoteTransitionReport } from '../verify-agent-note-transitions'
import { ARCHIVE_MANIFEST_REL, sha256Hex } from '../verify-archived-agent-notes'

const proposed = `# Agent Note: Decision

Status: proposed

English | [中文](2026-10-01-decision.zh.md)

## Problem

Problem.

## Proposal

Proposal.

## Alternatives considered

Alternative.

## Acceptance criteria

- AC1 — First outcome. (verification: unit)
- AC2 — Second outcome. (verification: docs gate)

## Risks

Risk.
`

const implemented = `# Agent Note: Decision

Status: implemented

English | [中文](2026-10-01-decision.zh.md)

## Problem

Problem.

## Decision

Decision.

## Alternatives considered

Alternative.

## Consequences

Consequence.

## Verification

- AC1 — \`pnpm test:scripts\`: catches the first regression.
- AC2 — \`pnpm docs:check\`: catches documentation drift.
`

const proposedPath = '.agents/notes/proposed/process/2026-10-01-decision.md'
const implementedPath = '.agents/notes/implemented/process/2026-10-01-decision.md'
const tempDirs: string[] = []

const git = (root: string, ...args: string[]): string =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()

const writeTriplet = (root: string, notePath: string, english: string): void => {
  const stem = notePath.slice(0, -'.md'.length)
  fs.mkdirSync(path.dirname(path.join(root, notePath)), { recursive: true })
  fs.writeFileSync(path.join(root, notePath), english)
  fs.writeFileSync(path.join(root, `${stem}.zh.md`), english)
  fs.writeFileSync(path.join(root, `${stem}.i18n.yaml`), 'pair: recorded\n')
}

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('Agent Note lifecycle transitions', () => {
  it('accepts a proposed-to-implemented transition with complete AC evidence', () => {
    expect(checkAgentNoteTransition(proposedPath, proposed, implementedPath, implemented)).toMatchObject({ errors: [] })
  })

  it('maps ownerless criteria from proposals merged before the owner rule', () => {
    const historical = proposed.replace(/ \(verification: [^)]+\)/gu, '')

    expect(checkAgentNoteTransition(proposedPath, historical, implementedPath, implemented)).toMatchObject({
      errors: []
    })
  })

  it('allows an unnumbered proposal merged before AC IDs were required', () => {
    const historical = proposed.replace(
      '- AC1 — First outcome. (verification: unit)\n- AC2 — Second outcome. (verification: docs gate)',
      '- First outcome.\n- Second outcome.'
    )

    expect(checkAgentNoteTransition(proposedPath, historical, implementedPath, implemented)).toMatchObject({
      errors: []
    })
  })

  it('rejects an implemented note that omits an acceptance criterion', () => {
    const incomplete = implemented.replace('- AC2 — `pnpm docs:check`: catches documentation drift.\n', '')
    expect(checkAgentNoteTransition(proposedPath, proposed, implementedPath, incomplete).errors).toContain(
      'Verification is missing AC2'
    )
  })

  it('requires evidence for criteria in every acceptance-criteria section', () => {
    const duplicateSection = proposed.replace(
      '- AC2 — Second outcome. (verification: docs gate)',
      '## Acceptance criteria\n\n- AC2 — Second outcome. (verification: docs gate)'
    )
    const incomplete = implemented.replace('- AC2 — `pnpm docs:check`: catches documentation drift.\n', '')

    expect(checkAgentNoteTransition(proposedPath, duplicateSection, implementedPath, incomplete).errors).toContain(
      'Verification is missing AC2'
    )
  })

  it('rejects duplicate verification evidence for one acceptance criterion', () => {
    const duplicate = implemented.replace(
      '- AC2 — `pnpm docs:check`: catches documentation drift.',
      '- AC1 — `pnpm test:other`: duplicates the first criterion.\n- AC2 — `pnpm docs:check`: catches documentation drift.'
    )
    expect(checkAgentNoteTransition(proposedPath, proposed, implementedPath, duplicate).errors).toContain(
      'Verification repeats criteria: AC1'
    )
  })

  it('rejects acceptance-criterion evidence hidden inside an HTML comment', () => {
    const hidden = implemented.replace(
      '- AC2 — `pnpm docs:check`: catches documentation drift.',
      '<!--\n- AC2 — `pnpm docs:check`: hidden evidence.\n-->'
    )
    expect(checkAgentNoteTransition(proposedPath, proposed, implementedPath, hidden).errors).toContain(
      'Verification is missing AC2'
    )
  })

  it('rejects malformed source criteria instead of omitting them from the transition', () => {
    const malformed = proposed.replace(
      '- AC2 — Second outcome. (verification: docs gate)',
      '- AC2: Second outcome. (verification: docs gate)'
    )
    const incomplete = implemented.replace('- AC2 — `pnpm docs:check`: catches documentation drift.\n', '')

    expect(checkAgentNoteTransition(proposedPath, malformed, implementedPath, incomplete).errors).toContain(
      'the proposed note has malformed acceptance criteria: AC2'
    )
  })

  it.each([
    ['* AC2 — Second outcome. (verification: docs gate)'],
    ['+ AC2 — Second outcome. (verification: docs gate)'],
    ['  - AC2 — Second outcome. (verification: docs gate)'],
    ['- [ ] AC2 — Second outcome. (verification: docs gate)'],
    ['- [x] AC2 — Second outcome. (verification: docs gate)']
  ])('rejects a source criterion with unsupported list syntax: %s', (entry) => {
    const malformed = proposed.replace('- AC2 — Second outcome. (verification: docs gate)', entry)
    const incomplete = implemented.replace('- AC2 — `pnpm docs:check`: catches documentation drift.\n', '')

    expect(checkAgentNoteTransition(proposedPath, malformed, implementedPath, incomplete).errors).toContain(
      'the proposed note has malformed acceptance criteria: AC2'
    )
  })

  it('rejects verification evidence hidden by an HTML comment inside an HTML block', () => {
    const hidden = implemented.replace(
      '- AC2 — `pnpm docs:check`: catches documentation drift.',
      '<div>\n<!--\n- AC2 — hidden evidence\n-->\n</div>'
    )

    const errors = checkAgentNoteTransition(proposedPath, proposed, implementedPath, hidden).errors

    expect(errors).toContain('Verification is missing AC2')
  })

  it('rejects malformed verification entries instead of omitting them', () => {
    const malformed = implemented.replace(
      '- AC2 — `pnpm docs:check`: catches documentation drift.',
      '* AC2 — `pnpm docs:check`: catches documentation drift.'
    )

    expect(checkAgentNoteTransition(proposedPath, proposed, implementedPath, malformed).errors).toContain(
      'the implemented note has malformed verification: AC2'
    )
  })

  it('rejects lifecycle rewrites after a decision has shipped', () => {
    const rejectedPath = '.agents/notes/rejected/process/2026-10-01-decision.md'
    const rejected = proposed.replace('Status: proposed', 'Status: rejected — superseded')
    expect(checkAgentNoteTransition(implementedPath, implemented, rejectedPath, rejected).errors).toContain(
      'unsupported lifecycle transition: implemented → rejected'
    )
  })

  it('rejects a lifecycle move that leaves source pair artifacts behind', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-note-transition-'))
    tempDirs.push(root)
    git(root, 'init', '--quiet')
    git(root, 'config', 'user.email', 'notes@example.test')
    git(root, 'config', 'user.name', 'Notes Test')
    git(root, 'config', 'commit.gpgsign', 'false')
    writeTriplet(root, proposedPath, proposed)
    git(root, 'add', '.')
    git(root, 'commit', '--quiet', '-m', 'proposed')
    const base = git(root, 'rev-parse', 'HEAD')

    writeTriplet(root, implementedPath, implemented)
    fs.unlinkSync(path.join(root, proposedPath))
    git(root, 'add', '.')
    git(root, 'commit', '--quiet', '-m', 'incomplete transition')

    expect(collectAgentNoteTransitionReport({ base }, root).errors).toEqual(
      expect.arrayContaining([
        `${proposedPath}: head still contains ${proposedPath.replace(/\.md$/u, '.zh.md')}`,
        `${proposedPath}: head still contains ${proposedPath.replace(/\.md$/u, '.i18n.yaml')}`
      ])
    )
  })

  it('allows a historical source note without a pairing sidecar to transition', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-note-transition-'))
    tempDirs.push(root)
    git(root, 'init', '--quiet')
    git(root, 'config', 'user.email', 'notes@example.test')
    git(root, 'config', 'user.name', 'Notes Test')
    git(root, 'config', 'commit.gpgsign', 'false')
    const historical = proposed.replace(
      '- AC1 — First outcome. (verification: unit)\n- AC2 — Second outcome. (verification: docs gate)',
      '- First outcome.\n- Second outcome.'
    )
    fs.mkdirSync(path.dirname(path.join(root, proposedPath)), { recursive: true })
    fs.writeFileSync(path.join(root, proposedPath), historical)
    fs.writeFileSync(path.join(root, proposedPath.replace(/\.md$/u, '.zh.md')), historical)
    git(root, 'add', '.')
    git(root, 'commit', '--quiet', '-m', 'historical proposal')
    const base = git(root, 'rev-parse', 'HEAD')

    writeTriplet(root, implementedPath, implemented)
    fs.unlinkSync(path.join(root, proposedPath))
    fs.unlinkSync(path.join(root, proposedPath.replace(/\.md$/u, '.zh.md')))
    git(root, 'add', '.')
    git(root, 'commit', '--quiet', '-m', 'complete transition')

    expect(collectAgentNoteTransitionReport({ base }, root).errors).toEqual([])
  })

  it('ignores untouched historical cross-lifecycle duplicates in merge-base while rejecting newly introduced duplicates (INV-CTX-09)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-note-dup-'))
    tempDirs.push(root)
    git(root, 'init', '--quiet')
    git(root, 'config', 'user.email', 'notes@example.test')
    git(root, 'config', 'user.name', 'Notes Test')
    git(root, 'config', 'commit.gpgsign', 'false')

    // Pre-existing duplicate in base
    writeTriplet(root, proposedPath, proposed)
    writeTriplet(root, implementedPath, implemented)
    git(root, 'add', '.')
    git(root, 'commit', '--quiet', '-m', 'base with pre-existing duplicate')
    const base = git(root, 'rev-parse', 'HEAD')

    // Unrelated commit should NOT be blocked by the pre-existing duplicate
    fs.writeFileSync(path.join(root, 'README.md'), 'unrelated\n')
    git(root, 'add', '.')
    git(root, 'commit', '--quiet', '-m', 'unrelated change')
    expect(collectAgentNoteTransitionReport({ base }, root).errors).toEqual([])

    // Introducing a NEW duplicate in head MUST fail
    const newProp = '.agents/notes/proposed/feature/2026-12-25-dup.md'
    const newImpl = '.agents/notes/implemented/feature/2026-12-25-dup.md'
    writeTriplet(root, newProp, proposed)
    writeTriplet(root, newImpl, implemented)
    git(root, 'add', '.')
    git(root, 'commit', '--quiet', '-m', 'introduce new duplicate')
    expect(collectAgentNoteTransitionReport({ base }, root).errors).toEqual(
      expect.arrayContaining([
        'feature/2026-12-25-dup.md: introduces cross-lifecycle duplicate (implemented, proposed)'
      ])
    )
  })

  it('validates implemented-to-archived transitions preserving existing Chinese counterparts and rejects proposed-to-archived', () => {
    const archivedPath = '.agents/notes/archived/process/2026-10-01-decision.md'
    const archivedZhPath = '.agents/notes/archived/process/2026-10-01-decision.zh.md'
    expect(checkAgentNoteTransition(proposedPath, proposed, archivedPath, implemented).errors).toContain(
      'unsupported lifecycle transition: proposed → archived'
    )

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-note-archive-'))
    tempDirs.push(root)
    git(root, 'init', '--quiet')
    git(root, 'config', 'user.email', 'notes@example.test')
    git(root, 'config', 'user.name', 'Notes Test')
    git(root, 'config', 'commit.gpgsign', 'false')
    writeTriplet(root, implementedPath, implemented)
    git(root, 'add', '.')
    git(root, 'commit', '--quiet', '-m', 'implemented')
    const base = git(root, 'rev-parse', 'HEAD')

    // First verify archiving English alone while dropping the existing Chinese counterpart FAILS
    fs.unlinkSync(path.join(root, implementedPath))
    fs.unlinkSync(path.join(root, implementedPath.replace(/\.md$/u, '.zh.md')))
    fs.unlinkSync(path.join(root, implementedPath.replace(/\.md$/u, '.i18n.yaml')))
    fs.mkdirSync(path.dirname(path.join(root, archivedPath)), { recursive: true })
    fs.writeFileSync(path.join(root, archivedPath), implemented)
    fs.writeFileSync(
      path.join(root, ARCHIVE_MANIFEST_REL),
      JSON.stringify({
        version: 1,
        entries: [
          {
            path: archivedPath,
            sha256: sha256Hex(implemented),
            archivedAt: '2026-12-25',
            disposition: 'superseded',
            successor: 'docs/dev/references/ai/README.md'
          }
        ]
      })
    )
    git(root, 'add', '.')
    git(root, 'commit', '--quiet', '-m', 'drop zh during archive')
    expect(collectAgentNoteTransitionReport({ base }, root).errors).toEqual(
      expect.arrayContaining([`${archivedZhPath}: head is missing ${archivedZhPath}`])
    )

    // Now archive and seal BOTH English and Chinese counterparts -> passes cleanly
    fs.writeFileSync(path.join(root, archivedZhPath), implemented)
    fs.writeFileSync(
      path.join(root, ARCHIVE_MANIFEST_REL),
      JSON.stringify({
        version: 1,
        entries: [
          {
            path: archivedPath,
            sha256: sha256Hex(implemented),
            archivedAt: '2026-12-25',
            disposition: 'superseded',
            successor: 'docs/dev/references/ai/README.md'
          },
          {
            path: archivedZhPath,
            sha256: sha256Hex(implemented),
            archivedAt: '2026-12-25',
            disposition: 'superseded',
            successor: 'docs/dev/references/ai/README.md'
          }
        ]
      })
    )
    git(root, 'add', '.')
    git(root, 'commit', '--quiet', '-m', 'archive both en and zh')

    const report = collectAgentNoteTransitionReport({ base }, root)
    expect(report.errors).toEqual([])
    expect(report.transitions).toHaveLength(1)
    expect(report.transitions[0]?.to.lifecycle).toBe('archived')
  })
})
