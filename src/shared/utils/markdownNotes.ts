import { FILE_NAME_MAX_LENGTH, foldPathSegment } from '@shared/utils/file'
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
  /** List existing file and folder names once per parent with transformed children. */
  listTargetNames?: (parentSegments: readonly string[]) => Promise<string[]>
}

interface FolderPlanNode {
  resolvedSegments: string[] | null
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
 * A null result marks a source path whose transformed ancestor could not be planned.
 */
export async function resolveMarkdownImportFolderPaths(
  folderSegmentLists: readonly (readonly string[])[],
  options: ResolveMarkdownImportFolderPathsOptions = {}
): Promise<(string[] | null)[]> {
  const maxSegmentBytes = options.maxSegmentBytes ?? FILE_NAME_MAX_LENGTH
  const root: FolderPlanNode = { resolvedSegments: null, children: new Map() }

  for (const segments of folderSegmentLists) {
    let current = root
    for (const rawSegment of segments) {
      let next = current.children.get(rawSegment)
      if (!next) {
        next = { resolvedSegments: null, children: new Map() }
        current.children.set(rawSegment, next)
      }
      current = next
    }
  }

  const queue: Array<[FolderPlanNode, string[]]> = [[root, []]]
  while (queue.length > 0) {
    const [node, parentSegments] = queue.shift()!
    node.resolvedSegments = parentSegments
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

    const reserved = new Set<string>()
    for (const [rawSegment, child] of unchanged) {
      reserved.add(foldPathSegment(rawSegment))
      queue.push([child, [...parentSegments, rawSegment]])
    }

    if (transformed.length === 0) continue
    if (options.listTargetNames) {
      let existing: string[]
      try {
        existing = await options.listTargetNames(parentSegments)
      } catch {
        // Unchanged siblings are already queued. Leave transformed subtrees unresolved to avoid guessing a free name.
        continue
      }
      for (const name of existing) reserved.add(foldPathSegment(name))
    }

    transformed.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    for (const [, child, baseName] of transformed) {
      let counter = 0
      let chosen = baseName
      while (true) {
        const suffix = counter === 0 ? '' : String(counter)
        const candidate = appendSegmentSuffix(baseName, suffix, maxSegmentBytes)
        const key = foldPathSegment(candidate)
        if (!reserved.has(key)) {
          chosen = candidate
          reserved.add(key)
          break
        }
        counter += 1
      }
      queue.push([child, [...parentSegments, chosen]])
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
