import fs from 'node:fs/promises'
import path from 'node:path'

import { nextFreeKnowledgeRelativePath } from '@main/utils/knowledge'
import type { DirectoryItemData, FileItemData, KnowledgeItem } from '@shared/data/types/knowledge'
import { knowledgeSupportedFileExts } from '@shared/utils/file'

import { assertSafeKnowledgeRelativePath, copyFileIntoKnowledgeBaseAt } from '../../pathStorage'

const KNOWLEDGE_SUPPORTED_FILE_EXT_SET = new Set<string>(knowledgeSupportedFileExts)
const DEVELOPMENT_DEPENDENCY_DIRECTORY_NAMES = new Set([
  '__pypackages__',
  'bower_components',
  'carthage',
  'jspm_packages',
  'node_modules',
  'pods',
  'vendor',
  'venv'
])

function isDevelopmentDependencyDirectory(name: string): boolean {
  return DEVELOPMENT_DEPENDENCY_DIRECTORY_NAMES.has(name.toLowerCase())
}

/** A scanned filesystem entry under a directory owner — only the fields this module reads. */
interface DirectoryEntryNode {
  type: 'file' | 'folder'
  /** Absolute path of the entry on disk. */
  externalPath: string
  /** POSIX path of the entry relative to the scanned root, prefixed with `/`. */
  treePath: string
  children?: DirectoryEntryNode[]
}

export type ExpandedDirectoryNode =
  | {
      type: 'directory'
      data: Pick<DirectoryItemData, 'source' | 'relativePath'>
      children: ExpandedDirectoryNode[]
    }
  | {
      type: 'file'
      data: Pick<FileItemData, 'source' | 'relativePath'>
    }

async function readDirectoryTree(
  dirPath: string,
  signal: AbortSignal,
  rootPath: string = dirPath
): Promise<DirectoryEntryNode[]> {
  signal.throwIfAborted()
  const entries = await fs.readdir(dirPath, { withFileTypes: true })
  signal.throwIfAborted()
  const nodes: DirectoryEntryNode[] = []

  for (const entry of entries) {
    signal.throwIfAborted()

    if (entry.name.startsWith('.') || (entry.isDirectory() && isDevelopmentDependencyDirectory(entry.name))) {
      continue
    }

    const entryPath = path.join(dirPath, entry.name)
    const relativePath = path.relative(rootPath, entryPath)
    // Fold only the host separator: on POSIX `\` is an ordinary filename character, and
    // folding it split a sibling literally named `docs\extra.md` INTO the `docs` shell, where
    // nested reindex cleanup deleted the stored copy (PR #31408 f9, I2).
    const posixRelative = path.sep === '\\' ? relativePath.replace(/\\/g, '/') : relativePath
    const treePath = `/${posixRelative}`

    if (entry.isDirectory()) {
      nodes.push({
        type: 'folder',
        treePath,
        externalPath: entryPath,
        children: await readDirectoryTree(entryPath, signal, rootPath)
      })
      continue
    }

    if (entry.isFile()) {
      nodes.push({
        type: 'file',
        treePath,
        externalPath: entryPath
      })
    }
  }

  return nodes
}

async function expandDirectoryNode(
  baseId: string,
  pathPrefix: string,
  node: DirectoryEntryNode,
  signal: AbortSignal,
  onFileCopied: () => void
): Promise<ExpandedDirectoryNode | null> {
  if (node.type === 'file') {
    if (!KNOWLEDGE_SUPPORTED_FILE_EXT_SET.has(path.extname(node.externalPath).toLowerCase())) {
      return null
    }

    // Namespace each file under the owner directory's (deduped) basename and keep
    // its subtree path (from `treePath`, already POSIX) so siblings sharing a
    // basename across subdirectories don't collide and the hierarchy survives.
    // The whole tree resolves under the base material root (raw/) via the helper.
    const subtreePath = node.treePath.replace(/^\/+/, '')
    // Both halves were guarded on their own (`pathPrefix` in expandDirectory,
    // `treePath` by the tree layer), but the join is a new path — assert it here,
    // which is also what brands it for `copyFileIntoKnowledgeBaseAt`.
    const materialPath = `${pathPrefix}/${subtreePath}`
    assertSafeKnowledgeRelativePath(materialPath)
    // Thread the abort signal so a hung single-file copy can be interrupted, and allow
    // overwrite so a retry after a mid-scan abort re-copies over its own leftover files
    // instead of failing on the pre-existing dest (see prepareRoot retry idempotency).
    const relativePath = await copyFileIntoKnowledgeBaseAt(baseId, node.externalPath, materialPath, {
      signal,
      overwrite: true
    })
    signal.throwIfAborted()
    onFileCopied()

    return {
      type: 'file',
      data: {
        source: node.externalPath,
        relativePath
      }
    }
  }

  const children: ExpandedDirectoryNode[] = []

  for (const child of node.children ?? []) {
    const expandedChild = await expandDirectoryNode(baseId, pathPrefix, child, signal, onFileCopied)
    if (expandedChild) {
      children.push(expandedChild)
    }
  }

  if (children.length === 0) {
    return null
  }

  // The scan's file rows already resolve under `pathPrefix/<treePath>`; the directory's own
  // namespace is the same join, and it is what later single-subfolder reindexes reuse as the
  // container prefix (see `chooseDirectoryPathPrefix`), so assert it the same way.
  const nestedNamespace = `${pathPrefix}/${node.treePath.replace(/^\/+/, '')}`
  assertSafeKnowledgeRelativePath(nestedNamespace)

  return {
    type: 'directory',
    data: {
      source: node.externalPath,
      // Record the ancestor-relative namespace on the row itself (PR #31408 f8, I1): it is the
      // material identity the subtree's files live under (`project/docs`). Without it, a later
      // single-subfolder reindex fell through to a fresh top-level name, silently moving every
      // document out from under the citations that resolve them by path.
      relativePath: nestedNamespace
    },
    children
  }
}

/**
 * The deduped top-level `raw/` prefix a directory owner's files will be stored under —
 * its own name (e.g. `raw/docs/...`) instead of the opaque owner UUID, so the on-disk
 * layout mirrors what the user picked. When that name is already taken under raw/,
 * dedupe it with a `_N` suffix (the same strategy file imports use, see
 * reserveImportedFileRelativePath). Pure — no I/O — so the caller can pin it onto the
 * container's `relativePath` BEFORE any byte is copied, making a mid-expansion crash
 * recoverable (the retry reclaims `raw/<pathPrefix>` from the pinned row).
 *
 * Identity reuse (PR #31408 f7, I1): the pinned prefix is the material identity that
 * synthesis-page citations resolve by (`/docs_1/a.md`). A container that already owns a
 * single-segment prefix keeps it whenever no other item occupies that name — re-selecting
 * from the folder basename would silently shift suffixed names down (`docs_1` → `docs`)
 * once a same-titled sibling is deleted, redirecting preserved citations to another
 * document. Fresh selection stays for never-pinned containers and for the corrupt case
 * where another item already owns the pinned name (the caller warns on that rename).
 *
 * Nested containers (PR #31408 f8, I1): a subfolder created by a scan owns an
 * ANCESTOR-RELATIVE namespace (`project/docs`), not a top-level name. Such a pin is
 * reused whenever it still sits directly inside `parentPrefix` — the caller's current
 * pinned parent namespace. That keeps a single-subfolder reindex from moving the whole
 * subtree to a fresh top-level name (the drift that redirected synthesis citations after
 * a restore), while shell cleanup stays scoped to exactly that subtree. A nested pin
 * outside the parent shell (only reachable from corrupt rows) is NOT reused — bytes
 * would land outside the shell the parent's cleanup removes — and falls back to the
 * fresh top-level selection below (the caller warns).
 *
 * Legacy rows (PR #31408 f9, I1): rows written before pinning existed carry no
 * `relativePath` on scan-created subfolders, so the reuse rules above cannot speak for
 * them. When the caller offers a `recoveredPrefix` — the ancestor-relative namespace
 * rebuilt from the nearest pinned ancestor plus the source-relative chain — an unpinned
 * row takes it in preference to a fresh top-level selection (which is the drift that
 * silently redirected approved citations). The candidate must be a contained relative
 * path; the storage schema alone tolerates `../x`, so the segments are checked here.
 */
export function chooseDirectoryPathPrefix(
  owner: KnowledgeItem,
  reservedTopLevelNames: Set<string>,
  parentPrefix?: string,
  recoveredPrefix?: string
): string {
  if (owner.type !== 'directory') {
    throw new Error(`Knowledge item '${owner.id}' must be type 'directory', received '${owner.type}'`)
  }

  // Reuse rule: a single top-level segment, or — for scan-created subfolders — one segment
  // appended to the current parent namespace (shell cleanup deletes `raw/<relativePath>`
  // as one unit either way). A name may not clash with another owner.
  const pinnedPrefix = owner.data.relativePath
  if (typeof pinnedPrefix === 'string' && pinnedPrefix.length > 0) {
    const reusable = !pinnedPrefix.includes('/')
      ? !reservedTopLevelNames.has(pinnedPrefix)
      : isDirectChildNamespace(parentPrefix, pinnedPrefix)
    if (reusable) {
      return pinnedPrefix
    }
  }

  // Recovery rule (f9): only for rows that carry no usable pin — an offered candidate that
  // stays inside the storage contract wins over picking a brand-new top-level name.
  if (recoveredPrefix && isContainedPosixRelativePath(recoveredPrefix)) {
    assertSafeKnowledgeRelativePath(recoveredPrefix)
    return recoveredPrefix
  }

  // The original folder to scan lives in `source` (shared by every item type). `path`
  // was retired in favour of a `relativePath` written back from `pathPrefix`.
  const resolvedPath = path.resolve(owner.data.source)
  const rootName = path.parse(resolvedPath).root.replace(/[:\\/]+/g, '')
  const sourceName = path.basename(resolvedPath) || rootName || 'root'
  const pathPrefix = nextFreeKnowledgeRelativePath(
    sourceName,
    (candidate) => !reservedTopLevelNames.has(candidate),
    false // a directory basename is not a filename — keep any trailing ".ext" intact
  )
  assertSafeKnowledgeRelativePath(pathPrefix)
  return pathPrefix
}

/** Whether `pinned` is exactly one segment below `parentPrefix` (a scan-created subfolder's namespace). */
function isDirectChildNamespace(parentPrefix: string | undefined, pinned: string): boolean {
  if (!parentPrefix) {
    return false
  }
  const remainder = pinned.startsWith(`${parentPrefix}/`) ? pinned.slice(parentPrefix.length + 1) : ''
  return remainder.length > 0 && !remainder.includes('/')
}

/** Whether every segment is a plain name — no `.`, `..`, or empty hop that could escape a shell. */
function isContainedPosixRelativePath(candidate: string): boolean {
  return (
    candidate.length > 0 &&
    !candidate.startsWith('/') &&
    candidate.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
  )
}

/**
 * Scan a directory owner's on-disk tree and durably copy every supported file into
 * `raw/<pathPrefix>/...`. The prefix is chosen and pinned by the caller
 * (`chooseDirectoryPathPrefix`) before this runs, so a mid-expansion crash leaves the
 * container row already pointing at `pathPrefix`; the next attempt's
 * `deletePreviousLeafExpansion` reclaims the whole `raw/<pathPrefix>` shell. This
 * function therefore does not clean up on failure — the retry-level reclaimer does,
 * and it also survives a hard kill this local cleanup could not.
 */
export async function expandDirectoryOwnerToTree(
  owner: KnowledgeItem,
  baseId: string,
  pathPrefix: string,
  signal: AbortSignal,
  onCopyProgress: (percent: number) => void
): Promise<ExpandedDirectoryNode[]> {
  if (owner.type !== 'directory') {
    throw new Error(`Knowledge item '${owner.id}' must be type 'directory', received '${owner.type}'`)
  }

  const resolvedPath = path.resolve(owner.data.source)
  if (isDevelopmentDependencyDirectory(path.basename(resolvedPath))) {
    return []
  }
  const children = await readDirectoryTree(resolvedPath, signal)
  const expandedChildren: ExpandedDirectoryNode[] = []
  const totalFiles = countSupportedFiles(children)
  let copiedFiles = 0
  if (totalFiles > 0) {
    onCopyProgress(0)
  }
  const onFileCopied = () => {
    copiedFiles += 1
    onCopyProgress(Math.round((copiedFiles / totalFiles) * 100))
  }

  for (const child of children) {
    const expandedChild = await expandDirectoryNode(baseId, pathPrefix, child, signal, onFileCopied)
    if (expandedChild) {
      expandedChildren.push(expandedChild)
    }
  }

  return expandedChildren
}

function countSupportedFiles(nodes: DirectoryEntryNode[]): number {
  let count = 0
  for (const node of nodes) {
    if (node.type === 'file') {
      if (KNOWLEDGE_SUPPORTED_FILE_EXT_SET.has(path.extname(node.externalPath).toLowerCase())) {
        count += 1
      }
    } else {
      count += countSupportedFiles(node.children ?? [])
    }
  }
  return count
}
