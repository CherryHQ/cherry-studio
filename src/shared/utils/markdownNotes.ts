import { FILE_NAME_MAX_LENGTH } from '@shared/utils/file'
import { clampSurrogateBoundary } from '@shared/utils/text'

export const markdownNoteExtensions = ['.md', '.markdown']

export const markdownNoteLegacyEncodings = [
  'gb18030',
  'big5',
  'shift_jis',
  'euc-jp',
  'euc-kr',
  'windows-1252',
  'windows-1251',
  'windows-1250'
] as const

export type MarkdownNoteLegacyEncoding = (typeof markdownNoteLegacyEncodings)[number]

export type MarkdownNoteFallbackEncodingMap = Partial<Record<number, MarkdownNoteLegacyEncoding>>

export class MarkdownNoteEncodingError extends Error {
  constructor(message = 'Markdown note requires an explicit legacy encoding') {
    super(message)
    this.name = 'MarkdownNoteEncodingError'
  }
}

export function isMarkdownNote(filename: string): boolean {
  const lowerName = filename.toLowerCase()
  return markdownNoteExtensions.some((extension) => lowerName.endsWith(extension))
}

/** Notes hides a whole subtree if any imported path component starts with a dot. */
export function visibleNoteImportName(name: string): string {
  return name.startsWith('.') ? `_${name}` : name
}

const utf8Encoder = new TextEncoder()

function clampUtf8Segment(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  let end = Math.min(value.length, maxBytes)
  end = clampSurrogateBoundary(value, end)
  let slice = value.slice(0, end)
  while (slice.length > 0 && utf8Encoder.encode(slice).length > maxBytes) {
    end = clampSurrogateBoundary(value, end - 1)
    slice = value.slice(0, end)
  }
  return slice
}

function clampNoteImportSegment(name: string, maxBytes: number): string {
  const visible = visibleNoteImportName(name)
  if (visible.length <= maxBytes && utf8Encoder.encode(visible).length <= maxBytes) {
    return visible
  }
  const clamped = clampUtf8Segment(visible, maxBytes).replace(/[\s.]+$/, '')
  return clamped || '_'
}

function appendSegmentSuffix(baseName: string, suffix: string, maxBytes: number): string {
  if (!suffix) return baseName
  const suffixBytes = utf8Encoder.encode(suffix).length
  const stemBudget = Math.max(0, maxBytes - suffixBytes)
  const rawStem =
    baseName.length <= stemBudget && utf8Encoder.encode(baseName).length <= stemBudget
      ? baseName
      : clampUtf8Segment(baseName, stemBudget).replace(/[\s.]+$/, '')
  return `${rawStem || '_'}${suffix}`
}

export interface ResolveMarkdownImportFolderPathsOptions {
  /** Maximum UTF-8 byte / UTF-16 code unit length for each resolved directory segment. */
  maxSegmentBytes?: number
  /**
   * Optional predicate indicating that a renamed target directory already exists on disk.
   * Only consulted for transformed segments (e.g. `.NET` -> `_.NET`) so unchanged folders
   * keep merging into existing directories with the same name.
   */
  isTargetOccupied?: (parentSegments: readonly string[], candidate: string) => boolean
}

interface FolderPlanNode {
  resolvedSegments: string[]
  children: Map<string, FolderPlanNode>
}

/**
 * Resolve source directory segment lists for a Markdown folder import into visible,
 * length-safe, collision-free target directory segment lists.
 *
 * Unchanged sibling names (e.g. `_.NET`, `Other`) retain their exact names first, and
 * transformed sibling names (e.g. `.NET` -> `_.NET`, or 255-byte dot-prefixed folders
 * clamped to fit within `maxSegmentBytes`) are deterministically deduplicated so distinct
 * source directories are never merged into one target directory.
 */
export function resolveMarkdownImportFolderPaths(
  folderSegmentLists: readonly (readonly string[])[],
  options: ResolveMarkdownImportFolderPathsOptions = {}
): string[][] {
  const maxSegmentBytes = options.maxSegmentBytes ?? FILE_NAME_MAX_LENGTH
  const isTargetOccupied = options.isTargetOccupied
  const root: FolderPlanNode = { resolvedSegments: [], children: new Map() }

  for (const segments of folderSegmentLists) {
    let current = root
    for (const rawSegment of segments) {
      let next = current.children.get(rawSegment)
      if (!next) {
        next = { resolvedSegments: [], children: new Map() }
        current.children.set(rawSegment, next)
      }
      current = next
    }
  }

  const queue: FolderPlanNode[] = [root]
  while (queue.length > 0) {
    const node = queue.shift()!
    const unchanged: Array<[string, FolderPlanNode]> = []
    const transformed: Array<[string, FolderPlanNode, string]> = []

    for (const [rawSegment, child] of node.children.entries()) {
      const clamped = clampNoteImportSegment(rawSegment, maxSegmentBytes)
      if (!rawSegment.startsWith('.') && clamped === rawSegment) {
        unchanged.push([rawSegment, child])
      } else {
        transformed.push([rawSegment, child, clamped])
      }
    }

    const reservedLower = new Set<string>()
    for (const [rawSegment, child] of unchanged) {
      child.resolvedSegments = [...node.resolvedSegments, rawSegment]
      reservedLower.add(rawSegment.toLowerCase())
      queue.push(child)
    }

    transformed.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    for (const [, child, baseName] of transformed) {
      let counter = 0
      let chosen = baseName
      while (true) {
        const suffix = counter === 0 ? '' : String(counter)
        const candidate = appendSegmentSuffix(baseName, suffix, maxSegmentBytes)
        const key = candidate.toLowerCase()
        if (!reservedLower.has(key) && !isTargetOccupied?.(node.resolvedSegments, candidate)) {
          chosen = candidate
          reservedLower.add(key)
          break
        }
        counter += 1
      }
      child.resolvedSegments = [...node.resolvedSegments, chosen]
      queue.push(child)
    }
  }

  return folderSegmentLists.map((segments) => {
    let current = root
    for (const rawSegment of segments) {
      current = current.children.get(rawSegment)!
    }
    return current.resolvedSegments
  })
}

export function isMarkdownNoteLegacyEncoding(encoding: string): encoding is MarkdownNoteLegacyEncoding {
  return (markdownNoteLegacyEncodings as readonly string[]).includes(encoding)
}

/**
 * Decode UTF-8 and BOM-marked UTF-16 losslessly; require an explicit user-selected
 * legacy encoding before committing non-Unicode bytes.
 */
export function decodeMarkdownNote(bytes: Uint8Array, fallbackEncoding?: MarkdownNoteLegacyEncoding): string {
  let bomEncoding: 'utf-16le' | 'utf-16be' | null = null
  if (bytes[0] === 0xff && bytes[1] === 0xfe) bomEncoding = 'utf-16le'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) bomEncoding = 'utf-16be'

  let content: string
  if (bomEncoding) {
    content = new TextDecoder(bomEncoding, { fatal: true }).decode(bytes)
  } else {
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      if (bytes.includes(0)) throw new Error('Unexpected NUL in Markdown note')
      if (!fallbackEncoding) throw new MarkdownNoteEncodingError()
      if (!isMarkdownNoteLegacyEncoding(fallbackEncoding)) {
        throw new MarkdownNoteEncodingError(`Unsupported Markdown note encoding: ${fallbackEncoding}`)
      }
      content = new TextDecoder(fallbackEncoding, { fatal: true }).decode(bytes)
    }
  }

  if (content.includes('\0')) throw new Error('Unexpected NUL in Markdown note')
  return content
}
