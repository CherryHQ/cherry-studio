/** Seal an implemented or rejected Agent Note into `.agents/notes/archived/` with SHA-256 manifest entries. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { parseArgs } from 'node:util'

import {
  ARCHIVE_DISPOSITIONS,
  ARCHIVE_MANIFEST_REL,
  type ArchiveDisposition,
  type ArchiveManifest,
  type ArchiveManifestEntry,
  parseArchiveManifest,
  sha256Hex
} from './verify-archived-agent-notes'

const ROOT = path.resolve(__dirname, '../..')
const ALLOWED_SOURCE_RE = /^\.agents\/notes\/(implemented|rejected)\/([^/]+)\/([^/]+)\.md$/u

export interface ArchiveAgentNoteOptions {
  notePath: string
  disposition: ArchiveDisposition
  successor: string
  archivedAt?: string
}

export interface ArchiveAgentNoteResult {
  moved: Array<{ from: string; to: string; sha256: string }>
  removedSidecar?: string
}

const normalize = (value: string): string => value.replaceAll('\\', '/').replace(/^\.\//u, '')

function stripSuccessorSuffix(successor: string): string {
  return successor.split('#', 1)[0].replace(/:\d+(?::\d+)?$/u, '')
}

function validateSuccessorTarget(repoRoot: string, successor: string): void {
  const tokens = successor.split(/\s+/u)
  const firstPathCandidate = tokens.find(
    (t) => t.startsWith('src/') || t.startsWith('docs/') || t.startsWith('.agents/') || t.startsWith('packages/')
  )
  if (!firstPathCandidate) return
  const cleanPath = stripSuccessorSuffix(firstPathCandidate.replace(/^`+|`+$|[,;.)]+$/gu, ''))
  if (cleanPath && !fs.existsSync(path.join(repoRoot, cleanPath))) {
    throw new Error(`successor path does not exist: ${cleanPath}`)
  }
}

export function archiveAgentNote(repoRoot: string, options: ArchiveAgentNoteOptions): ArchiveAgentNoteResult {
  const noteRel = normalize(options.notePath)
  if (noteRel.endsWith('.zh.md')) {
    throw new Error(`Pass the English note path, not the Chinese counterpart: ${noteRel}`)
  }
  const match = ALLOWED_SOURCE_RE.exec(noteRel)
  if (!match) {
    throw new Error(
      `Only notes under .agents/notes/implemented/ or .agents/notes/rejected/ may be archived (got ${noteRel})`
    )
  }
  if (!ARCHIVE_DISPOSITIONS.has(options.disposition)) {
    throw new Error(`Invalid disposition ${JSON.stringify(options.disposition)}; expected B1|B2|B3|B4|superseded`)
  }
  const successor = options.successor.trim()
  if (!successor) throw new Error('successor is required')
  validateSuccessorTarget(repoRoot, successor)

  const archivedAt = options.archivedAt ?? new Date().toISOString().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(archivedAt)) {
    throw new Error(`archivedAt must be YYYY-MM-DD (got ${archivedAt})`)
  }

  const [, , category, slug] = match
  const srcEnAbs = path.join(repoRoot, noteRel)
  if (!fs.existsSync(srcEnAbs)) {
    throw new Error(`Source note does not exist: ${noteRel}`)
  }

  const srcZhRel = noteRel.replace(/\.md$/u, '.zh.md')
  const srcZhAbs = path.join(repoRoot, srcZhRel)
  const srcSidecarRel = noteRel.replace(/\.md$/u, '.i18n.yaml')
  const srcSidecarAbs = path.join(repoRoot, srcSidecarRel)

  const manifestAbs = path.join(repoRoot, ARCHIVE_MANIFEST_REL)
  const hadManifestBefore = fs.existsSync(manifestAbs)
  const originalManifestRaw = hadManifestBefore ? fs.readFileSync(manifestAbs, 'utf8') : null
  let manifest: ArchiveManifest = { version: 1, entries: [] }
  if (originalManifestRaw !== null) {
    const parsed = parseArchiveManifest(originalManifestRaw)
    if (parsed.errors.length > 0 || !parsed.manifest) {
      throw new Error(`Existing ${ARCHIVE_MANIFEST_REL} is invalid:\n${parsed.errors.join('\n')}`)
    }
    manifest = parsed.manifest
  }

  // Preflight all source reads, digests, and destination collisions before mutating the filesystem
  const plan: Array<{
    fromRel: string
    fromAbs: string
    toRel: string
    toAbs: string
    sha256: string
  }> = []

  const stageFile = (fromRel: string, fileName: string): void => {
    const fromAbs = path.join(repoRoot, fromRel)
    const toRel = `.agents/notes/archived/${category}/${fileName}`
    const toAbs = path.join(repoRoot, toRel)
    if (fs.existsSync(toAbs)) {
      throw new Error(`Archive destination already exists: ${toRel}`)
    }
    const bytes = fs.readFileSync(fromAbs)
    plan.push({
      fromRel,
      fromAbs,
      toRel,
      toAbs,
      sha256: sha256Hex(bytes)
    })
  }

  stageFile(noteRel, `${slug}.md`)
  if (fs.existsSync(srcZhAbs)) {
    stageFile(srcZhRel, `${slug}.zh.md`)
  }

  const hadSidecar = fs.existsSync(srcSidecarAbs)
  const originalSidecarBytes = hadSidecar ? fs.readFileSync(srcSidecarAbs) : null

  const newEntries: ArchiveManifestEntry[] = plan.map((item) => ({
    path: item.toRel,
    sha256: item.sha256,
    archivedAt,
    disposition: options.disposition,
    successor
  }))

  const byPath = new Map<string, ArchiveManifestEntry>()
  for (const entry of manifest.entries) byPath.set(entry.path, entry)
  for (const entry of newEntries) byPath.set(entry.path, entry)

  const updated: ArchiveManifest = {
    version: 1,
    entries: [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path))
  }
  const updatedManifestText = `${JSON.stringify(updated, null, 2)}\n`

  const dstDir = path.join(repoRoot, '.agents/notes/archived', category)
  fs.mkdirSync(dstDir, { recursive: true })
  fs.mkdirSync(path.dirname(manifestAbs), { recursive: true })

  const moved: Array<{ from: string; to: string; sha256: string }> = []
  let removedSidecar: string | undefined
  let manifestWritten = false

  try {
    for (const item of plan) {
      fs.renameSync(item.fromAbs, item.toAbs)
      moved.push({ from: item.fromRel, to: item.toRel, sha256: item.sha256 })
    }
    if (hadSidecar) {
      fs.unlinkSync(srcSidecarAbs)
      removedSidecar = srcSidecarRel
    }
    fs.writeFileSync(manifestAbs, updatedManifestText)
    manifestWritten = true
  } catch (error) {
    // Best-effort rollback so failed archive operations never strand partial state
    if (manifestWritten) {
      if (hadManifestBefore && originalManifestRaw !== null) {
        fs.writeFileSync(manifestAbs, originalManifestRaw)
      } else if (fs.existsSync(manifestAbs)) {
        fs.unlinkSync(manifestAbs)
      }
    }
    if (removedSidecar && originalSidecarBytes !== null && !fs.existsSync(srcSidecarAbs)) {
      fs.writeFileSync(srcSidecarAbs, originalSidecarBytes)
    }
    for (let i = moved.length - 1; i >= 0; i -= 1) {
      const m = moved[i]
      const toAbs = path.join(repoRoot, m.to)
      const fromAbs = path.join(repoRoot, m.from)
      if (fs.existsSync(toAbs) && !fs.existsSync(fromAbs)) {
        fs.renameSync(toAbs, fromAbs)
      }
    }
    throw error
  }

  return { moved, removedSidecar }
}

const main = (): void => {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: false,
    strict: true,
    options: {
      note: { type: 'string' },
      disposition: { type: 'string' },
      successor: { type: 'string' },
      date: { type: 'string' }
    }
  })

  if (!values.note || !values.disposition || !values.successor) {
    console.error(
      'Usage: pnpm agent-notes:archive --note <implemented|rejected path> --disposition <B1|B2|B3|B4|superseded> --successor "<active doc / INV-* / @quirk / test>" [--date YYYY-MM-DD]'
    )
    process.exit(1)
  }

  const result = archiveAgentNote(ROOT, {
    notePath: values.note,
    disposition: values.disposition as ArchiveDisposition,
    successor: values.successor,
    archivedAt: values.date
  })

  for (const m of result.moved) {
    console.log(`Archived ${m.from} -> ${m.to} (${m.sha256.slice(0, 12)})`)
  }
  if (result.removedSidecar) {
    console.log(`Removed pairing sidecar ${result.removedSidecar}`)
  }
}

if (require.main === module) main()
