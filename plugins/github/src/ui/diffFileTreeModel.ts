import type { FileDiffMetadata } from '@pierre/diffs'

export type DiffFileStatusLetter = 'A' | 'M' | 'D' | 'R'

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

export function mapFileDiffStatus(type: FileDiffMetadata['type']): DiffFileStatusLetter {
  if (type === 'new') return 'A'
  if (type === 'deleted') return 'D'
  if (type === 'rename-pure' || type === 'rename-changed') return 'R'
  return 'M'
}

export function getFileDiffStats(fileDiff: FileDiffMetadata): {
  readonly additions: number
  readonly deletions: number
} {
  let additions = 0
  let deletions = 0
  for (const hunk of fileDiff.hunks) {
    additions += hunk.additionLines
    deletions += hunk.deletionLines
  }
  return { additions, deletions }
}

/**
 * Returns true if every changed block in the parsed diff modifies whitespace only.
 */
export function isWhitespaceOnlyFileDiff(fileDiff: FileDiffMetadata): boolean {
  if (fileDiff.type === 'new' || fileDiff.type === 'deleted') return false
  if (fileDiff.hunks.length === 0) return false
  let sawChange = false
  for (const hunk of fileDiff.hunks) {
    for (const seg of hunk.hunkContent) {
      if (seg.type !== 'change') continue
      sawChange = true
      const deleted = fileDiff.deletionLines
        .slice(seg.deletionLineIndex, seg.deletionLineIndex + seg.deletions)
        .join('\n')
        .replace(/\s+/g, '')
      const added = fileDiff.additionLines
        .slice(seg.additionLineIndex, seg.additionLineIndex + seg.additions)
        .join('\n')
        .replace(/\s+/g, '')
      if (deleted !== added) return false
    }
  }
  return sawChange
}

/**
 * Checks whether a new-side line number falls inside any hunk of the diff.
 */
export function isLineInFileDiff(
  fileDiff: FileDiffMetadata,
  line: number,
  side: 'additions' | 'deletions' = 'additions'
): boolean {
  if (!Number.isInteger(line) || line <= 0) return false
  for (const hunk of fileDiff.hunks) {
    const start = side === 'deletions' ? hunk.deletionStart : hunk.additionStart
    const count = side === 'deletions' ? hunk.deletionCount : hunk.additionCount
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
