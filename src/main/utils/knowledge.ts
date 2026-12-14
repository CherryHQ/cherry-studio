import path from 'node:path'

import type { KnowledgeItem } from '@shared/data/types/knowledge'
import { FILE_NAME_MAX_LENGTH } from '@shared/utils/file'

export const DEFAULT_RELEVANT_SCORE = 0

/**
 * Return the first variant of `relativePath` that satisfies `isFree`, starting from the
 * bare path and then inserting an incrementing `_N` suffix before the extension
 * (`report.pdf` → `report_1.pdf` → `report_2.pdf` …). `isFree` decides what "free" means,
 * so one caller can test a single reserved set while another also checks a processed
 * sibling per candidate. Pure: it mutates nothing — the caller commits the chosen path.
 *
 * Lives here (knowledge util) rather than `@main/utils/file` on purpose: it is the
 * knowledge base's interim collision handling for its `raw/<name>` store. Once the file
 * manager owns file identity (UUID storage), this can migrate to a unified dedup there.
 */
export function nextFreeKnowledgeRelativePath(
  relativePath: string,
  isFree: (candidate: string) => boolean,
  splitExtension = true
): string {
  // Directory prefixes are not filenames: a folder `report.v2` must dedupe to
  // `report.v2_1`, not `report_1.v2`. Callers pass splitExtension=false for those.
  const ext = splitExtension ? path.extname(relativePath) : ''
  const stem = relativePath.slice(0, relativePath.length - ext.length)
  const fileStemStart = stem.lastIndexOf('/') + 1
  const directory = stem.slice(0, fileStemStart)
  const fileStem = stem.slice(fileStemStart)

  for (let suffix = 0; ; suffix += 1) {
    const suffixText = suffix === 0 ? '' : `_${suffix}`
    const candidateStem = fileStem.slice(0, Math.max(0, FILE_NAME_MAX_LENGTH - ext.length - suffixText.length))
    const candidateExt = ext
      .slice(0, FILE_NAME_MAX_LENGTH - candidateStem.length - suffixText.length)
      .replace(/[\s.]+$/, '')
    const candidate = `${directory}${candidateStem}${suffixText}${candidateExt}`
    if (isFree(candidate)) {
      return candidate
    }
  }
}

export function isDirectChildPath(parentDir: string, candidatePath: string): boolean {
  const relative = path.relative(parentDir, candidatePath)
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative) &&
    !relative.includes(path.sep)
  )
}

export function isIndependentDirectoryChild(
  parentDirSource: string,
  item: Pick<KnowledgeItem, 'type' | 'data'>
): boolean {
  if (item.type !== 'file' && item.type !== 'directory') return true
  const parentDir = path.resolve(parentDirSource)
  const candidate = path.resolve(item.data.source)
  const relative = path.relative(parentDir, candidate)
  return !isDirectChildPath(parentDir, candidate) || relative.startsWith('.')
}

export function hasMaterialUnderDirectoryPrefixes(
  items: ReadonlyArray<Pick<KnowledgeItem, 'type' | 'data'>>,
  prefixes: ReadonlySet<string>
): boolean {
  if (!prefixes.size) return false
  for (const prefix of prefixes) {
    const normalizedPrefix = prefix.replace(/\/+$/, '')
    if (!normalizedPrefix) continue
    const matches = (candidate: unknown) =>
      typeof candidate === 'string' && (candidate === normalizedPrefix || candidate.startsWith(`${normalizedPrefix}/`))
    if (
      items.some(
        ({ data }) => matches(data.relativePath) || ('indexedRelativePath' in data && matches(data.indexedRelativePath))
      )
    ) {
      return true
    }
  }
  return false
}
