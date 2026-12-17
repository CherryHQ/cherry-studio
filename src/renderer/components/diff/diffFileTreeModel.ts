import type { DiffFileSummary } from '@cherrystudio/protocol/ui/diff'
import { isWin } from '@renderer/utils/platform'

export interface BuildDiffFileTreeOptions {
  compactSingleChildDirs?: boolean
  /** Controls relative paths only. Absolute paths follow their own platform syntax. */
  treatBackslashAsSeparator?: boolean
}

export interface DiffTreeDirNode {
  kind: 'dir'
  id: string
  name: string
  path: string
  children: DiffTreeNode[]
  fileCount: number
  additions: number
  deletions: number
}

export interface DiffTreeFileNode {
  kind: 'file'
  id: string
  name: string
  path: string
  file: DiffFileSummary
}

export type DiffTreeNode = DiffTreeDirNode | DiffTreeFileNode

interface MutableTrieDir {
  dirs: Map<string, MutableTrieDir>
  files: Array<{ name: string; file: DiffFileSummary }>
}

export function shouldTreatBackslashAsSeparator(rawPath: string, treatBackslashAsSeparator = isWin): boolean {
  if (rawPath.startsWith('/') && !rawPath.startsWith('//')) return false
  if (/^[A-Za-z]:[/\\]/.test(rawPath) || /^(?:\\\\|\/\/)[^\\/]+[\\/]+[^\\/]+/.test(rawPath)) return true
  return treatBackslashAsSeparator
}

function normalizeSegments(rawPath: string, treatBackslashAsSeparator: boolean): string[] {
  const path = shouldTreatBackslashAsSeparator(rawPath, treatBackslashAsSeparator)
    ? rawPath.replace(/\\/g, '/')
    : rawPath
  const normalized = path.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '')
  if (!normalized) return [rawPath || 'unknown']
  return normalized.split('/').filter(Boolean)
}

function compareNames(a: string, b: string): number {
  const lowerCompare = a.toLowerCase().localeCompare(b.toLowerCase())
  return lowerCompare !== 0 ? lowerCompare : a.localeCompare(b)
}

function compactDirNode(node: DiffTreeDirNode): DiffTreeDirNode {
  let current = node
  while (current.children.length === 1 && current.children[0].kind === 'dir') {
    const child = current.children[0]
    current = {
      ...child,
      name: `${current.name}/${child.name}`,
      id: `dir:${child.path}`
    }
  }
  return {
    ...current,
    children: current.children.map((child) => (child.kind === 'dir' ? compactDirNode(child) : child))
  }
}

function finalizeDirChildren(trie: MutableTrieDir, prefix: string, compact: boolean): DiffTreeNode[] {
  const dirNodes: DiffTreeDirNode[] = [...trie.dirs.entries()]
    .sort(([a], [b]) => compareNames(a, b))
    .map(([name, childTrie]) => {
      const dirPath = prefix ? `${prefix}/${name}` : name
      const children = finalizeDirChildren(childTrie, dirPath, compact)
      let fileCount = 0
      let additions = 0
      let deletions = 0
      for (const child of children) {
        if (child.kind === 'dir') {
          fileCount += child.fileCount
          additions += child.additions
          deletions += child.deletions
        } else {
          fileCount += 1
          additions += child.file.additions
          deletions += child.file.deletions
        }
      }
      const dirNode: DiffTreeDirNode = {
        kind: 'dir',
        id: `dir:${dirPath}`,
        name,
        path: dirPath,
        children,
        fileCount,
        additions,
        deletions
      }
      return compact ? compactDirNode(dirNode) : dirNode
    })

  const fileNodes: DiffTreeFileNode[] = [...trie.files]
    .sort((a, b) => compareNames(a.name, b.name))
    .map(({ name, file }) => ({
      kind: 'file',
      id: `file:${file.path}`,
      name,
      path: file.path,
      file
    }))

  return [...dirNodes, ...fileNodes]
}

export function buildDiffFileTree(
  files: readonly DiffFileSummary[],
  { compactSingleChildDirs: compact = true, treatBackslashAsSeparator = isWin }: BuildDiffFileTreeOptions = {}
): DiffTreeNode[] {
  const root: MutableTrieDir = { dirs: new Map(), files: [] }

  for (const file of files) {
    const segments = normalizeSegments(file.path, treatBackslashAsSeparator)
    let cursor = root
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]
      let next = cursor.dirs.get(seg)
      if (!next) {
        next = { dirs: new Map(), files: [] }
        cursor.dirs.set(seg, next)
      }
      cursor = next
    }
    cursor.files.push({ name: segments[segments.length - 1], file })
  }

  return finalizeDirChildren(root, '', compact)
}

export function filterDiffFiles(files: readonly DiffFileSummary[], query: string): DiffFileSummary[] {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed) return [...files]
  return files.filter(
    (file) => file.path.toLowerCase().includes(trimmed) || (file.previousPath?.toLowerCase().includes(trimmed) ?? false)
  )
}

export function collectDiffTreeDirIds(nodes: readonly DiffTreeNode[]): string[] {
  const ids: string[] = []
  for (const node of nodes) {
    if (node.kind === 'dir') {
      ids.push(node.id, ...collectDiffTreeDirIds(node.children))
    }
  }
  return ids
}
