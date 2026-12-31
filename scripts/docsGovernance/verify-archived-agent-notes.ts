/** Verify SHA-256 sealing and successor metadata for `.agents/notes/archived/`. */
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

const ROOT = path.resolve(__dirname, '../..')
export const ARCHIVE_DIR_REL = '.agents/notes/archived'
export const ARCHIVE_MANIFEST_REL = '.agents/notes/archived/manifest.json'

export const ARCHIVE_DISPOSITIONS = new Set(['B1', 'B2', 'B3', 'B4', 'superseded'] as const)
export type ArchiveDisposition = 'B1' | 'B2' | 'B3' | 'B4' | 'superseded'

export interface ArchiveManifestEntry {
  path: string
  sha256: string
  archivedAt: string
  disposition: ArchiveDisposition
  successor: string
}

export interface ArchiveManifest {
  version: 1
  entries: ArchiveManifestEntry[]
}

const SHA256_HEX = /^[0-9a-f]{64}$/u
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u

export const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')

const normalizePath = (value: string): string => value.replaceAll('\\', '/')

const isValidArchivePath = (value: string): boolean => {
  const normalized = normalizePath(value)
  if (!normalized.startsWith(`${ARCHIVE_DIR_REL}/`)) return false
  if (normalized === ARCHIVE_MANIFEST_REL) return false
  return !normalized.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
}

export const parseArchiveManifest = (raw: string): { manifest?: ArchiveManifest; errors: string[] } => {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return {
      errors: [`${ARCHIVE_MANIFEST_REL}: invalid JSON (${error instanceof Error ? error.message : String(error)})`]
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { errors: [`${ARCHIVE_MANIFEST_REL}: root must be an object`] }
  }
  const obj = parsed as Record<string, unknown>
  const errors: string[] = []
  if (obj.version !== 1) errors.push(`${ARCHIVE_MANIFEST_REL}: version must be 1`)
  if (!Array.isArray(obj.entries)) {
    errors.push(`${ARCHIVE_MANIFEST_REL}: entries must be an array`)
    return { errors }
  }

  const seen = new Set<string>()
  const entries: ArchiveManifestEntry[] = []
  for (let i = 0; i < obj.entries.length; i += 1) {
    const item = obj.entries[i]
    const label = `${ARCHIVE_MANIFEST_REL}[${i}]`
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      errors.push(`${label}: entry must be an object`)
      continue
    }
    const rec = item as Record<string, unknown>
    const entryPath = typeof rec.path === 'string' ? normalizePath(rec.path) : ''
    if (!isValidArchivePath(entryPath)) {
      errors.push(`${label}: path must be a normalized repo-relative path under ${ARCHIVE_DIR_REL}/`)
    } else if (seen.has(entryPath)) {
      errors.push(`${label}: duplicate archive entry for ${entryPath}`)
    } else {
      seen.add(entryPath)
    }

    const sha256 = typeof rec.sha256 === 'string' ? rec.sha256 : ''
    if (!SHA256_HEX.test(sha256)) errors.push(`${label}: sha256 must be 64 lowercase hex characters`)

    const archivedAt = typeof rec.archivedAt === 'string' ? rec.archivedAt : ''
    if (!ISO_DATE.test(archivedAt)) errors.push(`${label}: archivedAt must be yyyy-mm-dd`)

    const disposition = typeof rec.disposition === 'string' ? rec.disposition : ''
    if (!ARCHIVE_DISPOSITIONS.has(disposition as ArchiveDisposition)) {
      errors.push(`${label}: disposition must be one of B1, B2, B3, B4, superseded`)
    }

    const successor = typeof rec.successor === 'string' ? rec.successor.trim() : ''
    if (!successor)
      errors.push(`${label}: successor must be a non-empty pointer (active doc, INV-*, @quirk, or deletion rationale)`)

    if (entryPath && SHA256_HEX.test(sha256) && ISO_DATE.test(archivedAt) && successor) {
      entries.push({
        path: entryPath,
        sha256,
        archivedAt,
        disposition: disposition as ArchiveDisposition,
        successor
      })
    }
  }

  return { manifest: { version: 1, entries }, errors }
}

const walkArchiveFiles = (repoRoot: string, dirAbs: string, out: string[]): void => {
  if (!fs.existsSync(dirAbs)) return
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    const full = path.join(dirAbs, entry.name)
    if (entry.isDirectory()) {
      walkArchiveFiles(repoRoot, full, out)
    } else if (entry.isFile()) {
      const rel = normalizePath(path.relative(repoRoot, full))
      if (rel !== ARCHIVE_MANIFEST_REL) out.push(rel)
    }
  }
}

export const checkArchivedAgentNotes = (repoRoot: string): string[] => {
  const archiveDir = path.join(repoRoot, ARCHIVE_DIR_REL)
  if (!fs.existsSync(archiveDir)) return []

  const manifestAbs = path.join(repoRoot, ARCHIVE_MANIFEST_REL)
  if (!fs.existsSync(manifestAbs)) {
    return [`${ARCHIVE_MANIFEST_REL}: missing archive seal manifest`]
  }

  const { manifest, errors } = parseArchiveManifest(fs.readFileSync(manifestAbs, 'utf8'))
  if (!manifest) return errors

  const onDisk: string[] = []
  walkArchiveFiles(repoRoot, archiveDir, onDisk)
  const onDiskSet = new Set(onDisk.sort())
  const manifestMap = new Map(manifest.entries.map((entry) => [entry.path, entry]))

  for (const fileRel of onDisk) {
    const entry = manifestMap.get(fileRel)
    if (!entry) {
      errors.push(`${fileRel}: archived file is missing from ${ARCHIVE_MANIFEST_REL}`)
      continue
    }
    const actualSha = sha256Hex(fs.readFileSync(path.join(repoRoot, fileRel)))
    if (actualSha !== entry.sha256) {
      errors.push(
        `${fileRel}: SHA-256 mismatch (expected ${entry.sha256}, actual ${actualSha}) — sealed archived notes are immutable`
      )
    }
  }

  for (const entry of manifest.entries) {
    if (!onDiskSet.has(entry.path)) {
      errors.push(
        `${entry.path}: listed in ${ARCHIVE_MANIFEST_REL} but missing on disk (remove manifest row when deleting an archived note)`
      )
    }
  }

  return errors
}

const main = (): void => {
  const errors = checkArchivedAgentNotes(ROOT)
  if (errors.length > 0) {
    console.error('Archived Agent Notes seal violations:')
    for (const error of errors) console.error(`  ${error}`)
    process.exitCode = 1
    return
  }
  console.log('Archived Agent Notes seal OK.')
}

if (require.main === module) main()
