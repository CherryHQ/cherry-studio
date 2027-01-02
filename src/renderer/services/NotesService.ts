import { Mutex } from 'async-mutex'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { NotesSortType, NotesTreeNode } from '@renderer/types/note'
import { getFileDirectory } from '@renderer/utils/file'
import { joinPath } from '@renderer/utils/path'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import type { TreeDirRoot, TreeNode } from '@shared/utils/file'
import {
  decodeMarkdownNote,
  isMarkdownNote,
  MarkdownNoteEncodingError,
  type MarkdownNoteFallbackEncodingMap,
  resolveMarkdownImportFolderPaths,
  visibleNoteImportName
} from '@shared/utils/markdownNotes'

const logger = loggerService.withContext('NotesService')

const MARKDOWN_EXT = '.md'
const importWriteLock = new Mutex()
let defaultNotesPathPromise: Promise<string> | null = null

export interface UploadResult {
  uploadedNodes: NotesTreeNode[]
  totalFiles: number
  skippedFiles: number
  failedFiles: number
  fileCount: number
  folderCount: number
}

/**
 * Adapter — project the `DirectoryTreeBuilder` snapshot into the legacy
 * `NotesTreeNode[]` shape that the Notes sidebar / drag-drop / merge logic
 * still consumes.
 *
 * The transformation is purely structural; sorting and `isStarred` /
 * `expanded` decoration happen elsewhere (`sortTree` + `mergeTreeState`
 * inside `NotesPage`).
 */
export function projectNotesTree(root: TreeDirRoot, notesPath: string): NotesTreeNode[] {
  const rootPath = normalizePath(notesPath)
  return Object.values(root.children).map((child) => projectChild(child, rootPath))
}

function projectChild(node: TreeNode, rootPath: string): NotesTreeNode {
  const isFile = node.kind === 'file'
  const externalPath = node.path
  const baseName = node.basename
  const displayName =
    isFile && baseName.toLowerCase().endsWith(MARKDOWN_EXT) ? baseName.slice(0, -MARKDOWN_EXT.length) : baseName

  const relative = relativePath(externalPath, rootPath)
  const treePath = isFile ? `/${stripMarkdownExt(relative)}` : `/${relative}`.replace(/\/+$/, '') || '/'

  const stats = node.stats
  const projected: NotesTreeNode = {
    id: externalPath,
    name: displayName,
    type: isFile ? 'file' : 'folder',
    treePath,
    externalPath,
    createdAt: stats?.birthtime ? new Date(stats.birthtime).toISOString() : '',
    updatedAt: stats?.mtime ? new Date(stats.mtime).toISOString() : ''
  }

  if (!isFile && node.isTreeDir()) {
    projected.children = Object.values(node.children).map((c) => projectChild(c, rootPath))
  }

  return projected
}

function relativePath(absolute: string, rootPath: string): string {
  if (absolute === rootPath) return ''
  if (absolute.startsWith(`${rootPath}/`)) return absolute.slice(rootPath.length + 1)
  return absolute
}

function stripMarkdownExt(p: string): string {
  return p.toLowerCase().endsWith(MARKDOWN_EXT) ? p.slice(0, -MARKDOWN_EXT.length) : p
}

export function sortTree(nodes: NotesTreeNode[], sortType: NotesSortType): NotesTreeNode[] {
  const cloned = nodes.map((node) => ({
    ...node,
    children: node.children ? sortTree(node.children, sortType) : undefined
  }))

  const sorter = getSorter(sortType)

  cloned.sort((a, b) => {
    if (a.type === b.type) {
      return sorter(a, b)
    }
    return a.type === 'folder' ? -1 : 1
  })

  return cloned
}

export async function addDir(name: string, parentPath: string): Promise<{ path: string; name: string }> {
  const resolved = await resolveNotesPath(parentPath)
  return addDirInDirectory(name, resolved.path)
}

export async function addDirInDirectory(name: string, directory: string): Promise<{ path: string; name: string }> {
  const basePath = normalizeDirectoryPath(directory)
  if (!basePath) {
    throw new Error('Target notes directory is required')
  }
  const { safeName } = await window.api.file.checkFileName(basePath, name, false)
  const fullPath = joinPath(basePath, safeName)
  await window.api.file.mkdir(fullPath)
  return { path: fullPath, name: safeName }
}

export async function addNote(
  name: string,
  content: string = '',
  parentPath: string
): Promise<{ path: string; name: string }> {
  const resolved = await resolveNotesPath(parentPath)
  return addNoteInDirectory(name, content, resolved.path)
}

export async function addNoteInDirectory(
  name: string,
  content: string,
  directory: string
): Promise<{ path: string; name: string }> {
  const basePath = normalizeDirectoryPath(directory)
  if (!basePath) {
    throw new Error('Target notes directory is required')
  }
  const title = stripMarkdownExt(name) || name
  let { safeName } = await window.api.file.checkFileName(basePath, title, true)
  // Notes hides dotfiles. Check the visible name for collisions before writing it.
  if (safeName.startsWith('.')) {
    safeName = (await window.api.file.checkFileName(basePath, `_${safeName}`, true)).safeName
  }
  const notePath = joinPath(basePath, `${safeName}${MARKDOWN_EXT}`)
  await window.api.file.write(notePath, content)
  return { path: notePath, name: safeName }
}

export interface ResolvedNotesPath {
  path: string // Resolved valid notes path.
  isFallback: boolean // Whether it falls back to the default notes path.
}

async function getDefaultNotesPath(): Promise<string> {
  if (!defaultNotesPathPromise) {
    defaultNotesPathPromise = ipcApi
      .request('app.get_info')
      .then((appInfo) => normalizePath(appInfo.notesPath))
      .catch((error) => {
        defaultNotesPathPromise = null
        throw error
      })
  }

  return defaultNotesPathPromise
}
/**
 * Validate and resolve a notes path, including cross-platform restore scenarios.
 * This extracts NotesPage initialize logic to avoid duplicated path resolution code.
 * @param parentPath
 * @returns {ResolvedNotesPath} Resolved path and whether fallback to the default path occurred.
 */
export async function resolveNotesPath(parentPath: string): Promise<ResolvedNotesPath> {
  const basePath = normalizePath(parentPath || '')
  const defaultNotesPath = await getDefaultNotesPath()

  if (!basePath) {
    return {
      path: defaultNotesPath,
      isFallback: true
    }
  }

  if (basePath === defaultNotesPath) {
    return {
      path: basePath,
      isFallback: false
    }
  }

  try {
    const isValid = await ipcApi.request('file.validate_notes_directory', AbsoluteFilePathSchema.parse(basePath))
    if (isValid) {
      return {
        path: basePath,
        isFallback: false
      }
    }
  } catch (error) {
    logger.warn('Failed to validate notes directory, fallback to default', {
      basePath,
      error: (error as Error).message
    })

    return {
      path: defaultNotesPath,
      isFallback: true
    }
  }

  logger.warn('Invalid notes path, fallback to default', {
    invalidPath: basePath,
    defaultNotesPath
  })

  return {
    path: defaultNotesPath,
    isFallback: true
  }
}

export async function delNode(node: NotesTreeNode): Promise<void> {
  if (node.type === 'folder') {
    await window.api.file.deleteExternalDir(node.externalPath)
  } else {
    await window.api.file.deleteExternalFile(node.externalPath)
  }
}

export class HiddenNoteNameError extends Error {}

export async function renameNode(node: NotesTreeNode, newName: string): Promise<{ path: string; name: string }> {
  const isFile = node.type === 'file'
  const parentDir = normalizePath(getFileDirectory(node.externalPath))
  const title = isFile ? stripMarkdownExt(newName) || newName : newName
  if (isFile && (newName === node.name || joinPath(parentDir, newName) === node.externalPath)) {
    return { path: node.externalPath, name: node.name }
  }
  if (isFile && title === node.name) {
    // A suffix-only case change can name another entry on case-sensitive volumes.
    const requestedPath = AbsoluteFilePathSchema.parse(joinPath(parentDir, newName))
    if (await ipcApi.request('file.has_exact_entry', requestedPath)) {
      throw new Error(`Target name already exists: ${newName}`)
    }
    return { path: node.externalPath, name: node.name }
  }
  const { safeName, exists } = await window.api.file.checkFileName(parentDir, title, isFile)

  if (safeName.startsWith('.')) {
    throw new HiddenNoteNameError(`Notes hides names starting with a dot: ${safeName}`)
  }
  if (exists) {
    throw new Error(`Target name already exists: ${safeName}`)
  }

  if (isFile) {
    await window.api.file.rename(node.externalPath, safeName)
    return { path: `${parentDir}/${safeName}${MARKDOWN_EXT}`, name: safeName }
  }

  await window.api.file.renameDir(node.externalPath, safeName)
  return { path: `${parentDir}/${safeName}`, name: safeName }
}

export interface PendingEncodingNote {
  fileIndex: number
  name: string
  bytes: Uint8Array
}

export async function findNotesNeedingEncoding(files: File[]): Promise<PendingEncodingNote[]> {
  const pending: PendingEncodingNote[] = []
  for (const [fileIndex, file] of files.entries()) {
    if (!isMarkdownNote(file.name) || typeof file.arrayBuffer !== 'function') continue
    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(await file.arrayBuffer())
    } catch (error) {
      // Let the uploader report unreadable files individually instead of aborting the batch.
      logger.warn('Failed to pre-scan Markdown note encoding:', error as Error)
      continue
    }
    try {
      decodeMarkdownNote(bytes)
    } catch (error) {
      if (error instanceof MarkdownNoteEncodingError) {
        pending.push({ fileIndex, name: file.webkitRelativePath || file.name, bytes })
      }
    }
  }
  return pending
}

export async function uploadNotes(
  files: File[],
  targetPath: string,
  fallbackEncodings?: MarkdownNoteFallbackEncodingMap
): Promise<UploadResult> {
  const basePath = normalizePath(targetPath)
  const totalFiles = files.length

  if (files.length === 0) {
    return {
      uploadedNodes: [],
      totalFiles: 0,
      skippedFiles: 0,
      failedFiles: 0,
      fileCount: 0,
      folderCount: 0
    }
  }

  try {
    // Get file paths from File objects
    // For browser File objects from drag-and-drop, we need to use FileReader to save temporarily
    // However, for directory uploads, the files already have paths
    const filePaths: string[] = []

    for (const file of files) {
      // @ts-ignore - webkitRelativePath exists on File objects from directory uploads
      if (file.path) {
        // @ts-ignore - Electron File objects have .path property
        filePaths.push(file.path)
      } else {
        // For browser File API, we'd need to use FileReader and create temp files
        // For now, fall back to the old method for these cases
        logger.warn('File without path detected, using fallback method')
        return uploadNotesLegacy(files, targetPath, fallbackEncodings)
      }
    }

    // Note: the legacy `pauseFileWatcher`/`resumeFileWatcher` IPCs used to
    // wrap this call to coalesce N watcher pings into one refresh — they're
    // gone with the FileStorage chokidar singleton. The new per-tree
    // chokidar instance still fires N `add` events; the renderer's
    // projection effect debounces them implicitly via React batching.
    const result = await window.api.file.batchUploadMarkdown(filePaths, basePath, fallbackEncodings)

    return {
      uploadedNodes: [],
      totalFiles,
      skippedFiles: result.skippedFiles,
      failedFiles: result.failedFiles,
      fileCount: result.fileCount,
      folderCount: result.folderCount
    }
  } catch (error) {
    logger.error('Batch upload failed:', error as Error)
    throw error
  }
}

/**
 * Legacy upload method using Renderer process
 * Kept as fallback for browser File API files without paths
 */
async function uploadNotesLegacy(
  files: File[],
  targetPath: string,
  fallbackEncodings?: MarkdownNoteFallbackEncodingMap
): Promise<UploadResult> {
  const basePath = normalizePath(targetPath)
  const markdownEntries: Array<{ file: File; sourceIndex: number }> = []
  for (const [sourceIndex, file] of files.entries()) {
    if (isMarkdownNote(file.name)) {
      markdownEntries.push({ file, sourceIndex })
    }
  }
  const skippedFiles = files.length - markdownEntries.length

  if (markdownEntries.length === 0) {
    return {
      uploadedNodes: [],
      totalFiles: files.length,
      skippedFiles,
      failedFiles: 0,
      fileCount: 0,
      folderCount: 0
    }
  }

  const resolvedFolderLists = await resolveMarkdownImportFolderPaths(
    markdownEntries.map(({ file }) => rawImportFolderParts(file)),
    {
      listTargetNames: (parentSegments) => {
        const parent = parentSegments.reduce(joinPath, basePath)
        return ipcApi.request('file.list_note_import_entries', AbsoluteFilePathSchema.parse(parent))
      }
    }
  )
  const folders = collectFolders(resolvedFolderLists, basePath)
  const { createdFolders, failedFolders } = await createFolders(folders)

  let fileCount = 0
  let failedFiles = 0
  const BATCH_SIZE = 5 // Process 5 files concurrently to balance performance and responsiveness

  const readyEntries: Array<{ file: File; sourceIndex: number; dir: string; name: string }> = []
  for (let i = 0; i < markdownEntries.length; i++) {
    const { file, sourceIndex } = markdownEntries[i]
    const segments = resolvedFolderLists[i]
    if (!segments) {
      failedFiles += 1
      continue
    }
    const target = resolveFileTarget(file, basePath, segments)
    if (hasFailedAncestorPath(target.dir, failedFolders)) {
      failedFiles += 1
      logger.error('Skipping uploaded file because target folder creation failed:', {
        file: file.webkitRelativePath || file.name,
        targetDir: target.dir
      })
    } else {
      readyEntries.push({ file, sourceIndex, ...target })
    }
  }

  // Process files in batches to avoid blocking the UI thread
  for (let i = 0; i < readyEntries.length; i += BATCH_SIZE) {
    const batch = readyEntries.slice(i, i + BATCH_SIZE)

    // Process current batch in parallel
    const results = await Promise.allSettled(
      batch.map(async ({ file, sourceIndex, dir, name }) => {
        const content = decodeMarkdownNote(new Uint8Array(await file.arrayBuffer()), fallbackEncodings?.[sourceIndex])
        // Two accepted extensions can map to the same note. Let the next name check see this write.
        await importWriteLock.runExclusive(async () => {
          const { safeName } = await window.api.file.checkFileName(dir, name, true)
          await window.api.file.write(`${dir}/${safeName}${MARKDOWN_EXT}`, content)
        })
      })
    )

    // Count successful uploads
    results.forEach((result) => {
      if (result.status === 'fulfilled') {
        fileCount += 1
      } else {
        failedFiles += 1
        logger.error('Failed to write uploaded file:', result.reason)
      }
    })

    // Yield to the event loop between batches to keep UI responsive
    if (i + BATCH_SIZE < readyEntries.length) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }

  return {
    uploadedNodes: [],
    totalFiles: files.length,
    skippedFiles,
    failedFiles,
    fileCount,
    folderCount: createdFolders.size
  }
}

function getSorter(sortType: NotesSortType): (a: NotesTreeNode, b: NotesTreeNode) => number {
  switch (sortType) {
    case 'sort_a2z':
      return (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'accent' })
    case 'sort_z2a':
      return (a, b) => b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: 'accent' })
    case 'sort_updated_desc':
      return (a, b) => getTime(b.updatedAt) - getTime(a.updatedAt)
    case 'sort_updated_asc':
      return (a, b) => getTime(a.updatedAt) - getTime(b.updatedAt)
    case 'sort_created_desc':
      return (a, b) => getTime(b.createdAt) - getTime(a.createdAt)
    case 'sort_created_asc':
      return (a, b) => getTime(a.createdAt) - getTime(b.createdAt)
    default:
      return (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'accent' })
  }
}

function getTime(value?: string): number {
  return value ? new Date(value).getTime() : 0
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/')
}

function normalizeDirectoryPath(value: string): string {
  if (!value.trim()) {
    return ''
  }
  const normalized = normalizePath(value)
  if (/^\/+$/.test(normalized)) {
    return '/'
  }
  if (/^[A-Za-z]:\/+$/.test(normalized)) {
    return `${normalized.slice(0, 2)}/`
  }
  return normalized.replace(/\/+$/, '')
}

function rawImportFolderParts(file: File): string[] {
  return (file.webkitRelativePath || '').split('/').slice(0, -1).filter(Boolean)
}

function collectFolders(resolvedFolderLists: readonly (readonly string[] | null)[], basePath: string): Set<string> {
  const folders = new Set<string>()

  for (const segments of resolvedFolderLists) {
    if (!segments) continue
    let current = basePath
    for (const part of segments) {
      current = `${current}/${part}`
      folders.add(current)
    }
  }

  return folders
}

function hasFailedAncestorPath(dir: string, failedFolders: ReadonlySet<string>): boolean {
  for (const failed of failedFolders) {
    if (dir === failed || dir.startsWith(`${failed}/`)) return true
  }
  return false
}

async function createFolders(
  folders: Set<string>
): Promise<{ createdFolders: Set<string>; failedFolders: Set<string> }> {
  const ordered = Array.from(folders).sort((a, b) => a.length - b.length)
  const createdFolders = new Set<string>()
  const failedFolders = new Set<string>()

  for (const folder of ordered) {
    if (hasFailedAncestorPath(folder, failedFolders)) {
      failedFolders.add(folder)
      continue
    }
    try {
      await window.api.file.mkdir(folder)
      createdFolders.add(folder)
    } catch (error) {
      failedFolders.add(folder)
      logger.error('Failed to create folder while uploading notes', error as Error, { folder })
    }
  }

  return { createdFolders, failedFolders }
}

function resolveFileTarget(
  file: File,
  basePath: string,
  folderSegments: readonly string[]
): { dir: string; name: string } {
  const dir = [basePath, ...folderSegments].join('/')
  return { dir, name: visibleNoteImportName(file.name.slice(0, file.name.lastIndexOf('.'))) }
}
