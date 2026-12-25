/** Validate Agent Note lifecycle transitions against an explicit Git base. */
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'

import { collectChangeScope } from './change-scope.mjs'
import { parseAgentNote } from './verify-agent-note-format'
import { ARCHIVE_MANIFEST_REL, parseArchiveManifest, sha256Hex } from './verify-archived-agent-notes'

const NOTE_PATH =
  /^\.agents\/notes\/(proposed|implemented|rejected|archived)\/(feature|bug-fix|simplification|architecture|process|testing)\/(\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*\.md)$/u

type Lifecycle = 'proposed' | 'implemented' | 'rejected' | 'archived'

interface NoteLocation {
  lifecycle: Lifecycle
  noteClass: string
  filename: string
  path: string
}

export interface NoteTransition {
  identity: string
  from: NoteLocation
  to: NoteLocation
  acceptanceCriteria: string[]
  verification: string[]
}

export interface NoteTransitionReport {
  formatVersion: 1
  resolved: { baseSha: string; headSha: string; mergeBaseSha: string }
  transitions: NoteTransition[]
  errors: string[]
}

const noteLocation = (file: string): NoteLocation | undefined => {
  if (file.endsWith('.zh.md')) return undefined
  const match = NOTE_PATH.exec(file)
  if (!match?.[1] || !match[2] || !match[3]) return undefined
  return { lifecycle: match[1] as Lifecycle, noteClass: match[2], filename: match[3], path: file }
}

const noteIdentity = (note: NoteLocation): string => `${note.noteClass}/${note.filename}`

const repeatedIds = (ids: string[]): string[] => [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))]

export const checkAgentNoteTransition = (
  fromPath: string,
  before: string,
  toPath: string,
  after: string
): { transition?: NoteTransition; errors: string[] } => {
  const from = noteLocation(fromPath)
  const to = noteLocation(toPath)
  if (!from || !to) return { errors: ['transition paths must identify English Agent Notes'] }
  if (noteIdentity(from) !== noteIdentity(to))
    return { errors: ['a lifecycle transition must preserve class and filename'] }

  const proposedNote = parseAgentNote(before)
  const implementedNote = parseAgentNote(after)
  const acceptanceCriteria = proposedNote.acceptanceCriteria.ids
  const verification = implementedNote.verification.ids
  const transition = { identity: noteIdentity(from), from, to, acceptanceCriteria, verification }
  const errors: string[] = []

  const validActiveTransition = from.lifecycle === 'proposed' && ['implemented', 'rejected'].includes(to.lifecycle)
  const validArchiveTransition = ['implemented', 'rejected'].includes(from.lifecycle) && to.lifecycle === 'archived'

  if (!validActiveTransition && !validArchiveTransition) {
    errors.push(`unsupported lifecycle transition: ${from.lifecycle} → ${to.lifecycle}`)
  }
  if (from.lifecycle === 'proposed' && to.lifecycle === 'implemented') {
    if (proposedNote.acceptanceCriteria.malformed.length)
      errors.push(
        `the proposed note has malformed acceptance criteria: ${proposedNote.acceptanceCriteria.malformed.join(', ')}`
      )
    if (implementedNote.verification.malformed.length)
      errors.push(
        `the implemented note has malformed verification: ${implementedNote.verification.malformed.join(', ')}`
      )
    const isUnnumberedHistoricalProposal =
      acceptanceCriteria.length === 0 &&
      proposedNote.acceptanceCriteria.malformed.length === 0 &&
      proposedNote.acceptanceCriteria.hasListItems
    if (acceptanceCriteria.length === 0 && !isUnnumberedHistoricalProposal)
      errors.push('the proposed note has no acceptance-criteria IDs')
    const repeatedCriteria = repeatedIds(acceptanceCriteria)
    if (repeatedCriteria.length) errors.push(`the proposed note repeats criteria: ${repeatedCriteria.join(', ')}`)
    if (!isUnnumberedHistoricalProposal) {
      const missing = acceptanceCriteria.filter((id) => !verification.includes(id))
      if (missing.length) errors.push(`Verification is missing ${missing.join(', ')}`)
      const extra = verification.filter((id) => !acceptanceCriteria.includes(id))
      if (extra.length) errors.push(`Verification contains unknown criteria: ${extra.join(', ')}`)
    }
    const repeatedVerification = repeatedIds(verification)
    if (repeatedVerification.length) errors.push(`Verification repeats criteria: ${repeatedVerification.join(', ')}`)
  }
  if (from.lifecycle === 'proposed' && to.lifecycle === 'rejected' && !/^Status: rejected — \S/mu.test(after)) {
    errors.push('a rejected transition requires a one-line rejection reason')
  }
  return { transition, errors }
}

const git = (root: string, args: string[]): string =>
  execFileSync('git', ['-C', root, '-c', 'core.fsmonitor=false', ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LANG: 'C', LC_ALL: 'C' },
    maxBuffer: 64 * 1024 * 1024
  })

const gitBuffer = (root: string, args: string[]): Buffer =>
  execFileSync('git', ['-C', root, '-c', 'core.fsmonitor=false', ...args], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LANG: 'C', LC_ALL: 'C' },
    maxBuffer: 64 * 1024 * 1024
  })

const treePaths = (root: string, ref: string): Set<string> =>
  new Set(git(root, ['ls-tree', '-r', '--name-only', '-z', ref, '--', '.agents/notes']).split('\0').filter(Boolean))

const noteLocationsMap = (paths: Set<string>): Map<string, NoteLocation[]> => {
  const notes = new Map<string, NoteLocation[]>()
  for (const file of paths) {
    const note = noteLocation(file)
    if (!note) continue
    const identity = noteIdentity(note)
    const list = notes.get(identity) ?? []
    list.push(note)
    notes.set(identity, list)
  }
  for (const list of notes.values()) {
    list.sort((a, b) => a.lifecycle.localeCompare(b.lifecycle))
  }
  return notes
}

const pairPaths = (file: string): string[] => {
  const stem = file.slice(0, -'.md'.length)
  return [file, `${stem}.zh.md`, `${stem}.i18n.yaml`]
}

export const collectAgentNoteTransitionReport = (
  { base, head = 'HEAD' }: { base: string; head?: string },
  cwd = process.cwd()
): NoteTransitionReport => {
  const scope = collectChangeScope({ base, head }, cwd)
  const root = scope.repositoryRoot
  const beforePaths = treePaths(root, scope.resolved.mergeBaseSha)
  const afterPaths = treePaths(root, scope.resolved.headSha)
  const beforeNotes = noteLocationsMap(beforePaths)
  const afterNotes = noteLocationsMap(afterPaths)
  const transitions: NoteTransition[] = []
  const errors: string[] = []

  // Detect NEW cross-lifecycle duplicate identities introduced between merge-base and head,
  // while tolerating untouched historical duplicates already present in merge-base (INV-CTX-09).
  for (const [identity, afterList] of [...afterNotes.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (afterList.length <= 1) continue
    const beforeLifecycles = new Set((beforeNotes.get(identity) ?? []).map((n) => n.lifecycle))
    const afterLifecycles = afterList.map((n) => n.lifecycle)
    const introducedNewOverlap = beforeLifecycles.size <= 1 || afterLifecycles.some((lc) => !beforeLifecycles.has(lc))
    if (introducedNewOverlap) {
      errors.push(`${identity}: introduces cross-lifecycle duplicate (${afterLifecycles.join(', ')})`)
    }
  }

  let headArchiveManifest: ReturnType<typeof parseArchiveManifest> | undefined
  const getHeadArchiveManifest = (): ReturnType<typeof parseArchiveManifest> => {
    if (headArchiveManifest) return headArchiveManifest
    if (!afterPaths.has(ARCHIVE_MANIFEST_REL)) {
      headArchiveManifest = { errors: [`${ARCHIVE_MANIFEST_REL}: missing at head`] }
      return headArchiveManifest
    }
    headArchiveManifest = parseArchiveManifest(git(root, ['show', `${scope.resolved.headSha}:${ARCHIVE_MANIFEST_REL}`]))
    return headArchiveManifest
  }

  for (const identity of [...beforeNotes.keys()].sort()) {
    const beforeList = beforeNotes.get(identity)!
    const afterList = afterNotes.get(identity) ?? []
    // Untouched historical duplicate in base: do not fabricate a transition.
    if (beforeList.length > 1) continue
    const from = beforeList[0]
    if (afterList.length === 0) {
      if (from.lifecycle === 'proposed')
        errors.push(`${identity}: proposed note was removed without an implemented or rejected successor`)
      continue
    }
    // If head introduced a duplicate, that error was already reported above; skip transition check.
    if (afterList.length > 1) continue
    const to = afterList[0]
    if (from.lifecycle === to.lifecycle) continue

    for (const pairPath of pairPaths(from.path)) {
      if (beforePaths.has(pairPath) && afterPaths.has(pairPath))
        errors.push(`${from.path}: head still contains ${pairPath}`)
    }

    if (to.lifecycle === 'archived') {
      const zhFromPath = from.path.replace(/\.md$/u, '.zh.md')
      const zhToPath = to.path.replace(/\.md$/u, '.zh.md')
      const requiredArchivedPaths = [to.path]
      if (beforePaths.has(zhFromPath)) {
        requiredArchivedPaths.push(zhToPath)
      }

      for (const archivedTarget of requiredArchivedPaths) {
        if (beforePaths.has(archivedTarget)) errors.push(`${archivedTarget}: base already contains ${archivedTarget}`)
        if (!afterPaths.has(archivedTarget)) errors.push(`${archivedTarget}: head is missing ${archivedTarget}`)
      }

      const manifestResult = getHeadArchiveManifest()
      if (manifestResult.errors.length) {
        errors.push(...manifestResult.errors.map((e) => `${identity}: ${e}`))
      } else {
        for (const archivedTarget of requiredArchivedPaths) {
          if (!afterPaths.has(archivedTarget)) continue
          const entry = manifestResult.manifest?.entries.find((item) => item.path === archivedTarget)
          if (!entry) {
            errors.push(`${identity}: archived note ${archivedTarget} is missing from ${ARCHIVE_MANIFEST_REL}`)
          } else {
            const actualSha = sha256Hex(gitBuffer(root, ['show', `${scope.resolved.headSha}:${archivedTarget}`]))
            if (actualSha !== entry.sha256) {
              errors.push(`${identity}: archived note ${archivedTarget} SHA-256 does not match ${ARCHIVE_MANIFEST_REL}`)
            }
          }
        }
      }
    } else {
      for (const pairPath of pairPaths(to.path)) {
        if (beforePaths.has(pairPath)) errors.push(`${to.path}: base already contains ${pairPath}`)
        if (!afterPaths.has(pairPath)) errors.push(`${to.path}: head is missing ${pairPath}`)
      }
    }

    const checked = checkAgentNoteTransition(
      from.path,
      git(root, ['show', `${scope.resolved.mergeBaseSha}:${from.path}`]),
      to.path,
      git(root, ['show', `${scope.resolved.headSha}:${to.path}`])
    )
    if (checked.transition) transitions.push(checked.transition)
    errors.push(...checked.errors.map((error) => `${identity}: ${error}`))
  }

  return { formatVersion: 1, resolved: scope.resolved, transitions, errors }
}

const renderReport = (report: NoteTransitionReport): string => {
  if (report.transitions.length === 0) return 'No Agent Note lifecycle transitions found.\n'
  return `${report.transitions
    .map(
      ({ identity, from, to, acceptanceCriteria }) =>
        `${identity}: ${from.lifecycle} → ${to.lifecycle}${acceptanceCriteria.length ? ` (${acceptanceCriteria.join(', ')})` : ''}`
    )
    .join('\n')}\n`
}

const main = (): void => {
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: false,
      strict: true,
      options: {
        base: { type: 'string' },
        head: { type: 'string', default: 'HEAD' },
        json: { type: 'boolean', default: false }
      }
    })
    if (!values.base) throw new Error('missing required --base <ref>')
    const report = collectAgentNoteTransitionReport({ base: values.base, head: values.head })
    process.stdout.write(values.json ? `${JSON.stringify(report, null, 2)}\n` : renderReport(report))
    if (report.errors.length) {
      for (const error of report.errors) console.error(`  ${error}`)
      process.exitCode = 1
    }
  } catch (error) {
    console.error(`agent-notes:check-transition: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

if (require.main === module) main()
