export type DiffFileStatusLetter = 'A' | 'M' | 'D' | 'R'

export interface ParsedDiffHunkRange {
  readonly oldStart: number
  readonly oldCount: number
  readonly newStart: number
  readonly newCount: number
}

export interface ParsedUnifiedFileDiff {
  readonly path: string
  readonly prevPath?: string
  readonly status: DiffFileStatusLetter
  readonly additions: number
  readonly deletions: number
  readonly patch: string
  readonly hunks: readonly ParsedDiffHunkRange[]
  readonly isWhitespaceOnly: boolean
}

export interface DiffFileEntry {
  readonly path: string
  readonly prevPath?: string
  readonly status: DiffFileStatusLetter
  readonly additions: number
  readonly deletions: number
}

export interface DiffTreeDirNode {
  readonly kind: 'dir'
  readonly path: string
  readonly name: string
  readonly children: readonly DiffTreeNode[]
  readonly filePaths: readonly string[]
}

export interface DiffTreeFileNode {
  readonly kind: 'file'
  readonly path: string
  readonly name: string
  readonly entry: DiffFileEntry
}

export type DiffTreeNode = DiffTreeDirNode | DiffTreeFileNode

interface MutableDirNode {
  path: string
  name: string
  dirs: Map<string, MutableDirNode>
  files: DiffTreeFileNode[]
}

function finalizeTreeNode(node: MutableDirNode): DiffTreeNode[] {
  const dirNodes: DiffTreeDirNode[] = [...node.dirs.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((childDir) => {
      let current = childDir
      // Compact single-child directory chains (e.g. src/renderer/components -> single row)
      while (current.files.length === 0 && current.dirs.size === 1) {
        const onlyChild = current.dirs.values().next().value!
        current = {
          path: onlyChild.path,
          name: `${current.name}/${onlyChild.name}`,
          dirs: onlyChild.dirs,
          files: onlyChild.files
        }
      }
      const children = finalizeTreeNode(current)
      const filePaths = collectFilePathsFromNodes(children)
      return {
        kind: 'dir',
        path: current.path,
        name: current.name,
        children,
        filePaths
      }
    })

  const fileNodes = [...node.files].sort((a, b) => a.name.localeCompare(b.name))
  return [...dirNodes, ...fileNodes]
}

function collectFilePathsFromNodes(nodes: readonly DiffTreeNode[]): string[] {
  const result: string[] = []
  for (const node of nodes) {
    if (node.kind === 'file') {
      result.push(node.path)
    } else {
      result.push(...node.filePaths)
    }
  }
  return result
}

/**
 * Builds a directory-compacted tree from changed diff files, sorting directories before files.
 */
export function buildCompactedDiffFileTree(entries: readonly DiffFileEntry[]): readonly DiffTreeNode[] {
  const root: MutableDirNode = {
    path: '',
    name: '',
    dirs: new Map(),
    files: []
  }

  for (const entry of entries) {
    const segments = entry.path.split('/').filter(Boolean)
    if (segments.length === 0) continue
    let current = root
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]
      const nextPath = current.path ? `${current.path}/${seg}` : seg
      let child = current.dirs.get(seg)
      if (!child) {
        child = { path: nextPath, name: seg, dirs: new Map(), files: [] }
        current.dirs.set(seg, child)
      }
      current = child
    }
    const fileName = segments[segments.length - 1]
    current.files.push({
      kind: 'file',
      path: entry.path,
      name: fileName,
      entry
    })
  }

  return finalizeTreeNode(root)
}

/**
 * Collects every directory path present in a compacted tree.
 */
export function collectDirectoryPaths(nodes: readonly DiffTreeNode[]): string[] {
  const paths: string[] = []
  const visit = (list: readonly DiffTreeNode[]) => {
    for (const node of list) {
      if (node.kind === 'dir') {
        paths.push(node.path)
        visit(node.children)
      }
    }
  }
  visit(nodes)
  return paths
}

const TEST_PATH_RE = /(?:^|\/)(?:__tests__|__mocks__|test|tests)\/|\.(?:test|spec|e2e)\.[^.]+$|_test\.[^.]+$/i

export function isTestFilePath(filePath: string): boolean {
  return TEST_PATH_RE.test(filePath)
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder()

function stripDiffSidePrefix(filePath: string, side: 'a/' | 'b/' | 'either' | 'none'): string {
  if (side === 'none') return filePath
  if (side === 'a/' || side === 'either') {
    if (filePath.startsWith('a/')) return filePath.slice(2)
  }
  if (side === 'b/' || side === 'either') {
    if (filePath.startsWith('b/')) return filePath.slice(2)
  }
  return filePath
}

function unescapeGitQuotedPath(quoted: string): string {
  // Remove surrounding quotes and decode C-style escapes + octal UTF-8 byte sequences.
  const inner = quoted.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (ch !== '\\') {
      bytes.push(...TEXT_ENCODER.encode(ch))
      continue
    }
    const next = inner[i + 1]
    if (next === undefined) break
    if (next >= '0' && next <= '7') {
      const octal = inner.slice(i + 1, i + 4)
      if (/^[0-7]{3}$/.test(octal)) {
        bytes.push(Number.parseInt(octal, 8))
        i += 3
        continue
      }
    }
    i += 1
    switch (next) {
      case 'a':
        bytes.push(7)
        break
      case 'b':
        bytes.push(8)
        break
      case 't':
        bytes.push(9)
        break
      case 'n':
        bytes.push(10)
        break
      case 'v':
        bytes.push(11)
        break
      case 'f':
        bytes.push(12)
        break
      case 'r':
        bytes.push(13)
        break
      default:
        bytes.push(...TEXT_ENCODER.encode(next))
        break
    }
  }
  return TEXT_DECODER.decode(new Uint8Array(bytes))
}

function readGitPathToken(raw: string, side: 'a/' | 'b/' | 'either' | 'none'): string {
  if (raw.startsWith('"')) {
    let end = 1
    while (end < raw.length) {
      if (raw[end] === '\\') {
        end += 2
        continue
      }
      if (raw[end] === '"') break
      end += 1
    }
    const unquoted = unescapeGitQuotedPath(raw.slice(0, end + 1))
    return stripDiffSidePrefix(unquoted, side)
  }
  // Git separates timestamps with a tab. Spaces before the tab belong to the path.
  const tabIdx = raw.indexOf('\t')
  const plain = tabIdx >= 0 ? raw.slice(0, tabIdx) : raw
  return stripDiffSidePrefix(plain, side)
}

function parseDiffGitHeader(line: string): { readonly aPath: string; readonly bPath: string } | null {
  if (!line.startsWith('diff --git ')) return null
  const rest = line.slice('diff --git '.length)
  if (rest.startsWith('"')) {
    let firstEnd = 1
    while (firstEnd < rest.length) {
      if (rest[firstEnd] === '\\') firstEnd += 2
      else if (rest[firstEnd] === '"') break
      else firstEnd += 1
    }
    if (firstEnd >= rest.length) return null
    const aPath = readGitPathToken(rest.slice(0, firstEnd + 1), 'a/')
    const bPath = readGitPathToken(rest.slice(firstEnd + 1).trimStart(), 'b/')
    return { aPath, bPath }
  }
  if (rest.startsWith('a/')) {
    const pLen = (rest.length - 5) / 2
    if (Number.isInteger(pLen) && pLen > 0) {
      const p = rest.slice(2, 2 + pLen)
      if (rest === `a/${p} b/${p}`) return { aPath: p, bPath: p }
    }
  }
  const quotedBSplit = rest.indexOf(' "b/')
  if (quotedBSplit > 0) {
    return {
      aPath: stripDiffSidePrefix(rest.slice(0, quotedBSplit), 'a/'),
      bPath: readGitPathToken(rest.slice(quotedBSplit + 1), 'b/')
    }
  }
  const splitIdx = rest.lastIndexOf(' b/')
  if (splitIdx > 0) {
    return {
      aPath: stripDiffSidePrefix(rest.slice(0, splitIdx), 'a/'),
      bPath: stripDiffSidePrefix(rest.slice(splitIdx + 1), 'b/')
    }
  }
  const spaceIdx = rest.indexOf(' ')
  if (spaceIdx <= 0) return null
  return {
    aPath: stripDiffSidePrefix(rest.slice(0, spaceIdx), 'a/'),
    bPath: stripDiffSidePrefix(rest.slice(spaceIdx + 1), 'b/')
  }
}

function splitUnifiedDiffSections(lines: readonly string[]): string[][] {
  if (lines.some((line) => line.startsWith('diff --git '))) {
    const sections: string[][] = []
    let current: string[] | null = null
    for (const line of lines) {
      if (line.startsWith('diff --git ')) {
        if (current) sections.push(current)
        current = [line]
      } else if (current) {
        current.push(line)
      }
    }
    if (current) sections.push(current)
    return sections
  }

  // Fallback for unified diffs without `diff --git` headers: track hunk line counts before splitting on `--- `.
  const sections: string[][] = []
  let current: string[] = []
  let remOld = 0
  let remNew = 0
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (remOld === 0 && remNew === 0 && line.startsWith('--- ') && (lines[i + 1] ?? '').startsWith('+++ ')) {
      if (current.some((l) => l.startsWith('@@ '))) {
        sections.push(current)
        current = []
      }
    }
    current.push(line)
    if (remOld === 0 && remNew === 0) {
      const m = HUNK_HEADER_RE.exec(line)
      if (m) {
        remOld = m[2] !== undefined ? Number.parseInt(m[2], 10) : 1
        remNew = m[4] !== undefined ? Number.parseInt(m[4], 10) : 1
      }
    } else if (line.startsWith('+')) {
      if (remNew > 0) remNew -= 1
    } else if (line.startsWith('-')) {
      if (remOld > 0) remOld -= 1
    } else if (line.startsWith('\\')) {
      // No-newline marker does not consume hunk line counts.
    } else {
      if (remOld > 0) remOld -= 1
      if (remNew > 0) remNew -= 1
    }
  }
  if (current.some((l) => l.startsWith('@@ ') || l.startsWith('+++ '))) {
    sections.push(current)
  }
  return sections
}

function parseSectionFileDiff(sectionLines: readonly string[]): ParsedUnifiedFileDiff | null {
  let headerPaths: { readonly aPath: string; readonly bPath: string } | null = null
  let newFileMode = false
  let deletedFileMode = false
  let renameFrom: string | undefined
  let renameTo: string | undefined
  let minusPath: string | null | undefined
  let plusPath: string | null | undefined

  const hunks: ParsedDiffHunkRange[] = []
  let additions = 0
  let deletions = 0
  let sawChange = false
  let whitespaceOnly = true
  let pendingDeleted: string[] = []
  let pendingAdded: string[] = []
  let remOld = 0
  let remNew = 0

  const flushChangeBlock = () => {
    if (pendingDeleted.length === 0 && pendingAdded.length === 0) return
    sawChange = true
    if (whitespaceOnly) {
      const normDel = pendingDeleted.join('\n').replace(/\s+/g, '')
      const normAdd = pendingAdded.join('\n').replace(/\s+/g, '')
      if (normDel !== normAdd) whitespaceOnly = false
    }
    pendingDeleted = []
    pendingAdded = []
  }

  for (const line of sectionLines) {
    if (remOld > 0 || remNew > 0) {
      if (line.startsWith('-')) {
        deletions += 1
        pendingDeleted.push(line.slice(1))
        if (remOld > 0) remOld -= 1
        continue
      }
      if (line.startsWith('+')) {
        additions += 1
        pendingAdded.push(line.slice(1))
        if (remNew > 0) remNew -= 1
        continue
      }
      if (line.startsWith('\\')) {
        continue
      }
      if (line.startsWith(' ') || line === '') {
        flushChangeBlock()
        if (remOld > 0) remOld -= 1
        if (remNew > 0) remNew -= 1
        continue
      }
      flushChangeBlock()
      remOld = 0
      remNew = 0
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line)
    if (hunkMatch) {
      flushChangeBlock()
      const oldStart = Number.parseInt(hunkMatch[1], 10)
      const oldCount = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1
      const newStart = Number.parseInt(hunkMatch[3], 10)
      const newCount = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1
      hunks.push({ oldStart, oldCount, newStart, newCount })
      remOld = oldCount
      remNew = newCount
      continue
    }

    if (line.startsWith('diff --git ')) {
      headerPaths = parseDiffGitHeader(line)
    } else if (line.startsWith('new file mode ')) {
      newFileMode = true
    } else if (line.startsWith('deleted file mode ')) {
      deletedFileMode = true
    } else if (line.startsWith('rename from ')) {
      renameFrom = readGitPathToken(line.slice('rename from '.length), 'none')
    } else if (line.startsWith('rename to ')) {
      renameTo = readGitPathToken(line.slice('rename to '.length), 'none')
    } else if (line.startsWith('copy from ')) {
      renameFrom = readGitPathToken(line.slice('copy from '.length), 'none')
    } else if (line.startsWith('copy to ')) {
      renameTo = readGitPathToken(line.slice('copy to '.length), 'none')
    } else if (line.startsWith('--- ')) {
      const from = readGitPathToken(line.slice(4), 'a/')
      minusPath = from === '/dev/null' ? null : from
    } else if (line.startsWith('+++ ')) {
      const to = readGitPathToken(line.slice(4), 'b/')
      plusPath = to === '/dev/null' ? null : to
    }
  }
  flushChangeBlock()

  let status: DiffFileStatusLetter = 'M'
  if (newFileMode || minusPath === null) status = 'A'
  else if (deletedFileMode || plusPath === null) status = 'D'
  else if (
    (renameFrom && renameTo) ||
    (typeof minusPath === 'string' && typeof plusPath === 'string' && minusPath !== plusPath) ||
    (minusPath === undefined &&
      plusPath === undefined &&
      Boolean(headerPaths && headerPaths.aPath && headerPaths.bPath && headerPaths.aPath !== headerPaths.bPath))
  ) {
    status = 'R'
  }

  const filePath =
    status === 'D'
      ? (minusPath ?? headerPaths?.aPath ?? renameFrom ?? plusPath ?? headerPaths?.bPath ?? '')
      : (renameTo ?? plusPath ?? headerPaths?.bPath ?? minusPath ?? renameFrom ?? headerPaths?.aPath ?? '')
  if (!filePath) return null

  const prevPath = status === 'R' ? (renameFrom ?? minusPath ?? headerPaths?.aPath) : undefined

  return {
    path: filePath,
    ...(prevPath && prevPath !== filePath ? { prevPath } : undefined),
    status,
    additions,
    deletions,
    patch: sectionLines.join('\n'),
    hunks,
    isWhitespaceOnly: status !== 'A' && status !== 'D' && hunks.length > 0 && sawChange && whitespaceOnly
  }
}

/**
 * Splits a multi-file unified patch into per-file patches, stats, and hunk ranges.
 */
export function parseUnifiedDiffFiles(rawDiff: string): readonly ParsedUnifiedFileDiff[] {
  const normalized = rawDiff.replace(/\r\n/g, '\n')
  if (!normalized.trim()) return []
  const sections = splitUnifiedDiffSections(normalized.split('\n'))
  const files: ParsedUnifiedFileDiff[] = []
  for (const section of sections) {
    const parsed = parseSectionFileDiff(section)
    if (parsed) files.push(parsed)
  }
  return files
}

/**
 * Checks whether a line number falls inside any hunk of the diff on the requested side.
 */
export function isLineInFileDiff(
  fileDiff: Pick<ParsedUnifiedFileDiff, 'hunks'>,
  line: number,
  side: 'additions' | 'deletions' = 'additions'
): boolean {
  if (!Number.isInteger(line) || line <= 0) return false
  for (const hunk of fileDiff.hunks) {
    const start = side === 'deletions' ? hunk.oldStart : hunk.newStart
    const count = side === 'deletions' ? hunk.oldCount : hunk.newCount
    if (line >= start && line < start + Math.max(1, count)) {
      return true
    }
  }
  return false
}

export function formatCompactDiffPath(filePath: string): { readonly dir: string; readonly fileName: string } {
  const idx = filePath.lastIndexOf('/')
  if (idx < 0) return { dir: '', fileName: filePath }
  return {
    dir: filePath.slice(0, idx + 1),
    fileName: filePath.slice(idx + 1)
  }
}
