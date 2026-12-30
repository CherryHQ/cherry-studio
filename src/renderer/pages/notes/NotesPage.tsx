import { AnimatePresence, motion } from 'motion/react'
import type { Dispatch, FC, RefObject, SetStateAction } from 'react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, type CodeEditorHandles, ConfirmDialog } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import type { RichEditorRef } from '@renderer/components/RichEditor/types'
import { useCache } from '@renderer/data/hooks/useCache'
import { useDirectoryTree } from '@renderer/hooks/useDirectoryTree'
import { useFileEditSession } from '@renderer/hooks/useFileEditSession'
import { useNote } from '@renderer/hooks/useNote'
import { useActiveNode } from '@renderer/hooks/useNotesQuery'
import { useNotesSettings } from '@renderer/hooks/useNotesSettings'
import { useShowWorkspace } from '@renderer/hooks/useShowWorkspace'
import { ipcApi } from '@renderer/ipc'
import type { PreparedFileMutation } from '@renderer/services/fileEdit/FileEditSessionManager'
import type { SearchMatch } from '@renderer/services/NotesSearchService'
import {
  addDir,
  addDirInDirectory,
  addNote,
  addNoteInDirectory,
  delNode,
  findNotesNeedingEncoding,
  HiddenNoteNameError,
  type PendingEncodingNote,
  projectNotesTree,
  renameNode as renameEntry,
  resolveNotesPath,
  sortTree,
  uploadNotes
} from '@renderer/services/NotesService'
import {
  findNode,
  findNodeByPath,
  findParent,
  normalizePathValue,
  reorderTreeNodes,
  updateTreeNode
} from '@renderer/services/NotesTreeService'
import { toast } from '@renderer/services/toast'
import type { NoteRenameResult, NotesSortType, NotesTreeNode } from '@renderer/types/note'
import type { Note } from '@shared/data/types/note'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { createFilePathHandle, type DirectoryTreeOptions } from '@shared/utils/file'
import type { MarkdownNoteFallbackEncodingMap } from '@shared/utils/markdownNotes'

import HeaderNavbar from './HeaderNavbar'
import NoteEncodingDialog, { getDefaultLegacyEncoding } from './NoteEncodingDialog'
import NotesEditor, { NotesEditorLoading } from './NotesEditor'
import NotesSidebar from './NotesSidebar'

const logger = loggerService.withContext('NotesPage')
const SAVE_FAILURE_TOAST_INTERVAL_MS = 5000

const NOTES_TREE_OPTIONS: DirectoryTreeOptions = {
  // Notes ships only `.md` files. Stats fuel `sortType: sort_updated_*` /
  // `sort_created_*`. We deliberately ignore `.gitignore` — the notes root
  // is the user's working directory, not a git-versioned repo.
  extensions: ['.md'],
  respectGitignore: false,
  includeHidden: false,
  withStats: true
}

type NoteMetadataSnapshot = Pick<Note, 'path' | 'isStarred' | 'isExpanded'>

interface PendingEncodingUploadState {
  files: File[]
  targetFolderPath: string
  legacyFiles: PendingEncodingNote[]
}

function mergeNotesTreeState(nodes: NotesTreeNode[], noteByPath: ReadonlyMap<string, Note>): NotesTreeNode[] {
  return nodes.map((node) => {
    const normalizedPath = normalizePathValue(node.externalPath)
    const currentNote = noteByPath.get(normalizedPath)
    const merged: NotesTreeNode = {
      ...node,
      externalPath: normalizedPath,
      isStarred: currentNote?.isStarred ?? false
    }

    if (node.type === 'folder') {
      merged.expanded = currentNote?.isExpanded ?? false
      merged.children = node.children ? mergeNotesTreeState(node.children, noteByPath) : []
    }

    return merged
  })
}

async function rollbackNoteFileMove(fromPath: string, toPath: string, nodeType: NotesTreeNode['type']) {
  if (nodeType === 'folder') {
    await window.api.file.moveDir(fromPath, toPath)
    return
  }
  await window.api.file.move(fromPath, toPath)
}

interface NotesPageActionsDeps {
  activeFilePath: string | undefined
  codeEditorRef: RefObject<CodeEditorHandles | null>
  contentLoadError: Error | undefined
  currentContent: string
  editorRef: RefObject<RichEditorRef | null>
  flushFileDraft: ReturnType<typeof useFileEditSession>['flush']
  isComposing: boolean
  isCreatingNoteRef: RefObject<boolean>
  isRenamingRef: RefObject<boolean>
  noteByPathRef: RefObject<ReadonlyMap<string, Note>>
  notePath: string | undefined
  notesPath: string
  notesTree: NotesTreeNode[]
  onNoteOpened: (() => void) | undefined
  patchNode: ReturnType<typeof useNote>['patchNode']
  pendingMovedPathRef: RefObject<string | undefined>
  pendingScrollRef: RefObject<{ lineNumber: number; lineContent?: string } | null>
  prepareMutation: ReturnType<typeof useFileEditSession>['prepareMutation']
  removePath: ReturnType<typeof useNote>['removePath']
  rewritePath: ReturnType<typeof useNote>['rewritePath']
  selectedFolderId: string | null
  setActiveFilePath: (value: ReturnType<typeof AbsoluteFilePathSchema.parse> | undefined) => void
  setFileDraft: ReturnType<typeof useFileEditSession>['setDraft']
  setNotesTree: Dispatch<SetStateAction<NotesTreeNode[]>>
  setPendingEncodingUpload: Dispatch<SetStateAction<PendingEncodingUploadState | null>>
  setSelectedFolderId: Dispatch<SetStateAction<string | null>>
  t: (key: string, options?: Record<string, unknown>) => string
  treeId: string | null
  updateSortType: ReturnType<typeof useNotesSettings>['updateSortType']
}

function createNotesPageActions(depsRef: { current: NotesPageActionsDeps }) {
  const requestFileTransition = (transition: () => void) => {
    // Keep the editor mounted until the input method has committed its text.
    if (!depsRef.current.isComposing) transition()
  }

  // `useDirectoryTree` owns the FS scan + watcher pipeline now. We keep a
  // helper for `refreshTree` so rollback / recovery branches remain explicit —
  // the actual tree refresh happens automatically via the projection effect.
  const refreshTree = async (): Promise<void> => {
    /* no-op — see comment above */
  }

  const handleMarkdownChange = (newMarkdown: string) => {
    const { activeFilePath, contentLoadError, setFileDraft, t } = depsRef.current
    if (contentLoadError) {
      logger.warn('Ignored note edit because current file content failed to load', { activeFilePath })
      toast.error(t('notes.save_blocked_load_failed'))
      return
    }
    // The session debounces the autosave and captures the path internally, so
    // a file switch mid-flight can never write to the wrong file.
    setFileDraft(newMarkdown)
  }

  const handleRetrySave = async () => {
    try {
      await depsRef.current.flushFileDraft()
    } catch {
      // The session keeps the current draft and error visible.
    }
  }

  // 获取目标文件夹路径（选中文件夹或根目录）
  const getTargetFolderPath = (targetFolderId?: string) => {
    const { notesPath, notesTree, selectedFolderId } = depsRef.current
    const folderId = targetFolderId || selectedFolderId
    if (folderId) {
      const selectedNode = findNode(notesTree, folderId)
      if (selectedNode && selectedNode.type === 'folder') {
        return selectedNode.externalPath
      }
    }
    return notesPath // 默认返回根目录
  }

  const persistMetadataPatch = (node: NotesTreeNode, patch: Parameters<NotesPageActionsDeps['patchNode']>[1]) => {
    const { patchNode, t } = depsRef.current
    void patchNode(node, patch).catch((error) => {
      logger.error('Failed to persist note patch:', error as Error)
      toast.error(t('notes.metadata_update_failed'))
      void refreshTree().catch((refreshError) => {
        logger.error('Failed to refresh notes tree after metadata patch failure:', refreshError as Error)
      })
    })
  }

  const getMetadataSnapshot = (path: string, recursive: boolean): NoteMetadataSnapshot[] => {
    const normalizedPath = normalizePathValue(path)
    const prefix = `${normalizedPath}/`

    return [...depsRef.current.noteByPathRef.current.values()]
      .filter((note) => note.path === normalizedPath || (recursive && note.path.startsWith(prefix)))
      .map((note) => ({
        path: note.path,
        isStarred: note.isStarred,
        isExpanded: note.isExpanded
      }))
  }

  const restoreMetadataSnapshot = async (snapshot: NoteMetadataSnapshot[]) => {
    const { patchNode } = depsRef.current
    await Promise.all(
      snapshot.map((note) =>
        patchNode(
          {
            externalPath: note.path,
            type: note.isExpanded ? 'folder' : 'file'
          },
          {
            isStarred: note.isStarred,
            isExpanded: note.isExpanded
          }
        )
      )
    )
  }

  const syncMetadataAfterFileOperation = async (operation: () => Promise<void>, rollback?: () => Promise<void>) => {
    try {
      await operation()
      return true
    } catch (error) {
      logger.error('Failed to sync note metadata after file operation:', error as Error)
      if (rollback) {
        try {
          await rollback()
        } catch (rollbackError) {
          logger.error('Failed to rollback note file operation after metadata sync failure:', rollbackError as Error)
        }
      }
      toast.error(depsRef.current.t('notes.metadata_sync_failed'))
      await refreshTree()
      return false
    }
  }

  const setFolderExpandedByPath = (folderPath: string, expanded: boolean) => {
    const { notesTree, setNotesTree } = depsRef.current
    const folderNode = findNodeByPath(notesTree, normalizePathValue(folderPath))
    if (folderNode?.type !== 'folder') {
      return
    }

    setNotesTree((prev) => updateTreeNode(prev, folderNode.id, (current) => ({ ...current, expanded })))
    persistMetadataPatch(folderNode, { isExpanded: expanded })
  }

  // 创建文件夹
  const handleCreateFolder = async (name: string, targetFolderId?: string) => {
    const { notesPath, notesTree, selectedFolderId, t } = depsRef.current
    try {
      const folderId = targetFolderId || selectedFolderId
      let targetPath: string

      if (folderId) {
        const selectedNode = findNode(notesTree, folderId)
        if (!selectedNode || selectedNode.type !== 'folder' || !selectedNode.externalPath) {
          throw new Error(`Selected folder is no longer available: ${folderId}`)
        }
        targetPath = selectedNode.externalPath
        await addDirInDirectory(name, targetPath)
      } else {
        if (!notesPath) {
          throw new Error('No folder path selected')
        }
        targetPath = notesPath
        await addDir(name, targetPath)
      }

      setFolderExpandedByPath(targetPath, true)
      await refreshTree()
    } catch (error) {
      logger.error('Failed to create folder:', error as Error)
      toast.error(t('notes.create_folder_failed'))
    }
  }

  const createNote = async (name: string, targetFolderId?: string) => {
    const { isCreatingNoteRef, notesPath, notesTree, selectedFolderId, setActiveFilePath, setSelectedFolderId, t } =
      depsRef.current
    try {
      isCreatingNoteRef.current = true

      const folderId = targetFolderId || selectedFolderId
      let targetPath: string
      let notePath: string

      if (folderId) {
        const selectedNode = findNode(notesTree, folderId)
        if (!selectedNode || selectedNode.type !== 'folder' || !selectedNode.externalPath) {
          throw new Error(`Selected folder is no longer available: ${folderId}`)
        }
        targetPath = selectedNode.externalPath
        ;({ path: notePath } = await addNoteInDirectory(name, '', targetPath))
      } else {
        if (!notesPath) {
          throw new Error('No folder path selected')
        }
        targetPath = notesPath
        ;({ path: notePath } = await addNote(name, '', targetPath))
      }

      setFolderExpandedByPath(targetPath, true)
      setActiveFilePath(AbsoluteFilePathSchema.parse(notePath))
      setSelectedFolderId(null)

      await refreshTree()
      // Success: flag stays true until the watcher reports the new node
      // and the [activeNode] effect above clears it.
    } catch (error) {
      // Write failed → file will never appear → clear the flag now so
      // shouldClearPath isn't permanently suppressed.
      isCreatingNoteRef.current = false
      logger.error('Failed to create note:', error as Error)
      toast.error(t('notes.create_note_failed'))
    }
  }

  // The previous session retains its draft and saves after detachment.
  const handleCreateNote = async (name: string, targetFolderId?: string) => {
    requestFileTransition(() => void createNote(name, targetFolderId))
  }

  const handleCreateUntitledNote = () => {
    void handleCreateNote(depsRef.current.t('notes.untitled_note'))
  }

  const handleToggleExpanded = (nodeId: string) => {
    const { notesTree, setNotesTree } = depsRef.current
    const targetNode = findNode(notesTree, nodeId)
    if (!targetNode || targetNode.type !== 'folder') {
      return
    }

    const nextExpanded = !targetNode.expanded
    setNotesTree((prev) => updateTreeNode(prev, nodeId, (current) => ({ ...current, expanded: nextExpanded })))
    persistMetadataPatch(targetNode, { isExpanded: nextExpanded })
  }

  const handleToggleStar = (nodeId: string) => {
    const { notesTree, setNotesTree } = depsRef.current
    const node = findNode(notesTree, nodeId)
    if (!node) {
      return
    }

    const nextStarred = !node.isStarred
    setNotesTree((prev) => updateTreeNode(prev, nodeId, (current) => ({ ...current, isStarred: nextStarred })))
    persistMetadataPatch(node, { isStarred: nextStarred })
  }

  // 选择节点
  const handleSelectNode = async (node: NotesTreeNode) => {
    const { activeFilePath, notePath, onNoteOpened, setActiveFilePath, setSelectedFolderId } = depsRef.current
    if (node.type === 'file') {
      if (node.externalPath === activeFilePath) {
        if (notePath) onNoteOpened?.()
        return
      }
      // Switching the active path re-reads the file through the session.
      requestFileTransition(() => {
        setActiveFilePath(AbsoluteFilePathSchema.parse(node.externalPath))
        setSelectedFolderId(null)
        if (notePath) onNoteOpened?.()
      })
    } else if (node.type === 'folder') {
      setSelectedFolderId(node.id)
      handleToggleExpanded(node.id)
    }
  }

  // 删除节点
  const handleDeleteNode = async (nodeId: string) => {
    const {
      activeFilePath,
      editorRef,
      notesTree,
      prepareMutation,
      removePath,
      setActiveFilePath,
      setSelectedFolderId,
      t
    } = depsRef.current
    let prepared: PreparedFileMutation | undefined
    try {
      const nodeToDelete = findNode(notesTree, nodeId)
      if (!nodeToDelete) return

      // Persist any pending edit before removing the file so the session's
      // switch-flush can't resurrect a just-deleted path.
      prepared = await prepareMutation()

      const metadataSnapshot = getMetadataSnapshot(nodeToDelete.externalPath, nodeToDelete.type === 'folder')
      await removePath(nodeToDelete.externalPath, nodeToDelete.type === 'folder')

      try {
        await delNode(nodeToDelete)
      } catch (fileError) {
        await restoreMetadataSnapshot(metadataSnapshot)
        throw fileError
      }

      if (nodeToDelete.type === 'folder') {
        setSelectedFolderId((prev) => (prev && findNode([nodeToDelete], prev) ? null : prev))
      }

      await prepared.finish({ displacedPaths: [nodeToDelete.externalPath] })

      const normalizedActivePath = activeFilePath ? normalizePathValue(activeFilePath) : undefined
      const normalizedDeletePath = normalizePathValue(nodeToDelete.externalPath)
      const isActiveNode = normalizedActivePath === normalizedDeletePath
      const isActiveDescendant =
        nodeToDelete.type === 'folder' &&
        normalizedActivePath &&
        normalizedActivePath.startsWith(`${normalizedDeletePath}/`)

      if (isActiveNode || isActiveDescendant) {
        setActiveFilePath(undefined)
        editorRef.current?.clear()
      }

      await refreshTree()
    } catch (error) {
      logger.error('Failed to delete node:', error as Error)
      if (error instanceof Error && error.message) {
        toast.error(t('notes.delete_failed'))
      }
    } finally {
      await prepared?.finish()
    }
  }

  // 重命名节点
  const handleRenameNode = async (nodeId: string, newName: string): Promise<NoteRenameResult> => {
    const {
      activeFilePath,
      isRenamingRef,
      notesTree,
      prepareMutation,
      rewritePath,
      setActiveFilePath,
      setSelectedFolderId,
      t,
      treeId
    } = depsRef.current
    let result: NoteRenameResult = { ok: false, reason: 'failed' }
    let failureReported = false
    let changed = false
    let prepared: PreparedFileMutation | undefined
    try {
      isRenamingRef.current = true

      const node = findNode(notesTree, nodeId)
      if (!node) {
        toast.error(t('notes.rename_failed'))
        failureReported = true
        return result
      }
      if (node.name === newName) {
        return { ok: true, name: node.name }
      }

      const oldPath = node.externalPath
      // Flush pending edits to the current path before it moves so the saved
      // content is carried through the rename (and no stale-path write races).
      prepared = await prepareMutation()
      const renamed = await renameEntry(node, newName)
      if (renamed.path === oldPath) {
        await prepared.finish()
        return { ok: true, name: renamed.name }
      }

      // Tell the tree primitive about the rename so it mutates the
      // existing TreeNode in place (identity preserved for downstream
      // consumers / React keys) and dedups the chokidar unlink+add that
      // follow. Best-effort: if treeId is null (hook still initializing)
      // or the IPC fails, the watcher will catch up via removed+added —
      // just without identity preservation.
      if (treeId) {
        // The name that actually landed on disk — `renameEntry` sanitises it and
        // appends the markdown extension, so `renamed.name` is not the basename.
        const renamedBasename = renamed.path.slice(renamed.path.lastIndexOf('/') + 1)
        await ipcApi
          .request('file.tree.rename', {
            treeId,
            oldPath: AbsoluteFilePathSchema.parse(oldPath),
            newName: renamedBasename
          })
          .catch((err) => logger.warn('Failed to notify tree of rename', err as Error))
      }

      let nextActivePath: string | undefined

      if (node.type === 'file' && activeFilePath === oldPath) {
        nextActivePath = renamed.path
      } else if (node.type === 'folder' && activeFilePath && activeFilePath.startsWith(`${oldPath}/`)) {
        const suffix = activeFilePath.slice(oldPath.length)
        nextActivePath = `${renamed.path}${suffix}`
      }

      const metadataSynced = await syncMetadataAfterFileOperation(
        () => rewritePath(oldPath, renamed.path, node.type === 'folder'),
        () => rollbackNoteFileMove(renamed.path, oldPath, node.type)
      )
      if (!metadataSynced) {
        failureReported = true
        return result
      }

      if (node.type === 'folder') {
        setSelectedFolderId((prev) => (prev && findNode([node], prev) ? null : prev))
      }

      await prepared.finish({ displacedPaths: [oldPath] })

      if (nextActivePath) {
        setActiveFilePath(AbsoluteFilePathSchema.parse(nextActivePath))
      }

      await refreshTree()
      changed = true
      result = { ok: true, name: renamed.name }
    } catch (error) {
      logger.error('Failed to rename node:', error as Error)
      const exists = error instanceof Error && error.message.startsWith('Target name already exists')
      result = { ok: false, reason: exists ? 'exists' : 'failed' }
      if (error instanceof HiddenNoteNameError) toast.error(t('notes.rename_hidden_name'))
      else toast.error(exists ? t('notes.target_name_exists') : t('notes.rename_failed'))
      failureReported = true
    } finally {
      try {
        await prepared?.finish()
      } catch (error) {
        logger.error('Failed to finish note rename:', error as Error)
        if (!failureReported) {
          toast.error(t('notes.rename_failed'))
          result = { ok: false, reason: 'failed' }
        }
      }
      if (!changed || !result.ok) isRenamingRef.current = false
    }
    return result
  }

  const performUploadFiles = async (
    files: File[],
    targetFolderPath: string,
    fallbackEncodings?: MarkdownNoteFallbackEncodingMap
  ) => {
    const { t } = depsRef.current
    try {
      let result: Awaited<ReturnType<typeof uploadNotes>>
      try {
        result = await uploadNotes(files, targetFolderPath, fallbackEncodings)
      } catch (uploadError) {
        logger.error('Upload operation failed:', uploadError as Error)
        throw uploadError
      }

      // Validate result object
      if (!result || typeof result !== 'object') {
        logger.error('Invalid upload result:', { result })
        toast.error(t('notes.upload_failed'))
        return
      }

      // 检查上传结果
      if (result.fileCount === 0) {
        if (result.failedFiles > 0) {
          toast.error(t('notes.upload_all_failed', { failed: result.failedFiles }))
          return
        }
        toast.warning(t('notes.no_valid_files'))
        return
      }

      // 排序并显示上传结果
      setFolderExpandedByPath(targetFolderPath, true)
      await refreshTree()

      if (result.failedFiles > 0) {
        toast.warning(t('notes.upload_partial_failed', { uploaded: result.fileCount, failed: result.failedFiles }))
        return
      }

      toast.success(t('notes.upload_success'))
    } catch (error) {
      logger.error('Failed to handle file upload:', error as Error)
      toast.error(t('notes.upload_failed'))
    }
  }

  // 处理文件上传
  const handleUploadFiles = async (files: File[]) => {
    const { setPendingEncodingUpload, t } = depsRef.current
    try {
      if (!files || files.length === 0) {
        toast.warning(t('notes.no_file_selected'))
        return
      }

      const targetFolderPath = getTargetFolderPath()
      if (!targetFolderPath) {
        throw new Error('No folder path selected')
      }

      // Validate uploadNotes function is available
      if (typeof uploadNotes !== 'function') {
        logger.error('uploadNotes function is not available', { uploadNotes })
        toast.error(t('notes.upload_failed'))
        return
      }

      const legacyFiles = await findNotesNeedingEncoding(files)
      if (legacyFiles.length > 0) {
        setPendingEncodingUpload({ files, targetFolderPath, legacyFiles })
        return
      }

      await performUploadFiles(files, targetFolderPath)
    } catch (error) {
      logger.error('Failed to handle file upload:', error as Error)
      toast.error(t('notes.upload_failed'))
    }
  }

  // 处理节点移动
  const handleMoveNode = async (
    sourceNodeId: string,
    targetNodeId: string,
    position: 'before' | 'after' | 'inside'
  ) => {
    const {
      activeFilePath,
      notesPath,
      notesTree,
      pendingMovedPathRef,
      prepareMutation,
      rewritePath,
      setActiveFilePath,
      setNotesTree,
      setSelectedFolderId,
      t
    } = depsRef.current
    if (!notesPath) {
      return
    }

    let prepared: PreparedFileMutation | undefined
    try {
      const sourceNode = findNode(notesTree, sourceNodeId)
      const targetNode = findNode(notesTree, targetNodeId)

      if (!sourceNode || !targetNode) {
        return
      }

      if (position === 'inside' && targetNode.type !== 'folder') {
        return
      }

      if (sourceNode.children && findNode(sourceNode.children, targetNodeId)) {
        toast.warning(t('notes.move_into_subtree_rejected'))
        return
      }

      const rootPath = normalizePathValue(notesPath)
      const sourceParentNode = findParent(notesTree, sourceNodeId)
      const targetParentNode = position === 'inside' ? targetNode : findParent(notesTree, targetNodeId)

      const sourceParentPath = sourceParentNode ? sourceParentNode.externalPath : rootPath
      const targetParentPath =
        position === 'inside' ? targetNode.externalPath : targetParentNode ? targetParentNode.externalPath : rootPath

      const normalizedSourceParent = normalizePathValue(sourceParentPath)
      const normalizedTargetParent = normalizePathValue(targetParentPath)

      if (normalizedSourceParent === normalizedTargetParent) {
        if (position !== 'inside') {
          setNotesTree((prev) => reorderTreeNodes(prev, sourceNodeId, targetNodeId, position))
        }
        return
      }

      const { safeName } = await window.api.file.checkFileName(
        normalizedTargetParent,
        sourceNode.name,
        sourceNode.type === 'file'
      )

      const destinationPath =
        sourceNode.type === 'file'
          ? `${normalizedTargetParent}/${safeName}.md`
          : `${normalizedTargetParent}/${safeName}`

      if (destinationPath === sourceNode.externalPath) {
        return
      }

      // Flush pending edits before the file moves so saved content is carried
      // through and no stale-path write races the move.
      prepared = await prepareMutation()

      if (sourceNode.type === 'file') {
        await window.api.file.move(sourceNode.externalPath, destinationPath)
      } else {
        await window.api.file.moveDir(sourceNode.externalPath, destinationPath)
      }

      const metadataSynced = await syncMetadataAfterFileOperation(
        () => rewritePath(sourceNode.externalPath, destinationPath, sourceNode.type === 'folder'),
        () => rollbackNoteFileMove(destinationPath, sourceNode.externalPath, sourceNode.type)
      )
      if (!metadataSynced) {
        return
      }
      setFolderExpandedByPath(normalizedTargetParent, true)
      if (sourceNode.type === 'folder') {
        setSelectedFolderId((prev) => (prev && findNode([sourceNode], prev) ? null : prev))
      }

      const normalizedActivePath = activeFilePath ? normalizePathValue(activeFilePath) : undefined
      let nextActivePath: string | undefined
      if (normalizedActivePath) {
        if (normalizedActivePath === sourceNode.externalPath) {
          nextActivePath = destinationPath
        } else if (sourceNode.type === 'folder' && normalizedActivePath.startsWith(`${sourceNode.externalPath}/`)) {
          const suffix = normalizedActivePath.slice(sourceNode.externalPath.length)
          nextActivePath = `${destinationPath}${suffix}`
        }
      }

      await prepared.finish({ displacedPaths: [sourceNode.externalPath] })

      if (nextActivePath) {
        pendingMovedPathRef.current = nextActivePath
        setActiveFilePath(AbsoluteFilePathSchema.parse(nextActivePath))
      }

      await refreshTree()
    } catch (error) {
      logger.error('Failed to move nodes:', error as Error)
      toast.error(t('notes.move_failed'))
    } finally {
      await prepared?.finish()
    }
  }

  // 处理节点排序
  const handleSortNodes = async (newSortType: NotesSortType) => {
    const { noteByPathRef, setNotesTree, updateSortType } = depsRef.current
    updateSortType(newSortType)
    setNotesTree((prev) => mergeNotesTreeState(sortTree(prev, newSortType), noteByPathRef.current))
  }

  const handleExpandPath = (treePath: string) => {
    if (!treePath) {
      return
    }

    const segments = treePath.split('/').filter(Boolean)
    if (segments.length === 0) {
      return
    }

    const { notesTree, setNotesTree } = depsRef.current
    let nextTree = notesTree
    const pathsToAdd: string[] = []

    segments.forEach((_, index) => {
      const currentPath = '/' + segments.slice(0, index + 1).join('/')
      const node = findNodeByPath(nextTree, currentPath)
      if (node && node.type === 'folder' && !node.expanded) {
        pathsToAdd.push(node.externalPath)
        nextTree = updateTreeNode(nextTree, node.id, (current) => ({ ...current, expanded: true }))
      }
    })

    if (pathsToAdd.length > 0) {
      setNotesTree(nextTree)
      pathsToAdd.forEach((path) => {
        const node = findNodeByPath(notesTree, path)
        if (node?.type === 'folder') {
          persistMetadataPatch(node, { isExpanded: true })
        }
      })
    }
  }

  const getCurrentNoteContent = () => {
    const { codeEditorRef, currentContent, editorRef } = depsRef.current
    const sourceContent = codeEditorRef.current?.getContent?.()
    if (sourceContent !== undefined) {
      return sourceContent
    }

    const richContent = editorRef.current?.getMarkdown?.()
    return richContent ?? currentContent
  }

  const handleLocateNoteLine = (noteId: string, { lineNumber, lineContent }: SearchMatch) => {
    const { activeFilePath, codeEditorRef, editorRef, notesTree, pendingScrollRef, setActiveFilePath } = depsRef.current
    const targetNode = findNode(notesTree, noteId)

    if (!targetNode || targetNode.type !== 'file') {
      logger.warn('Target note not found or not a file', { noteId })
      return
    }

    const needsSwitchFile = targetNode.externalPath !== activeFilePath

    if (needsSwitchFile) {
      // switch to target note first then scroll to line (the session re-reads)
      requestFileTransition(() => {
        pendingScrollRef.current = { lineNumber, lineContent }
        setActiveFilePath(AbsoluteFilePathSchema.parse(targetNode.externalPath))
      })
    } else {
      const richEditor = editorRef.current
      const codeEditor = codeEditorRef.current

      try {
        if (codeEditor?.scrollToLine) {
          codeEditor.scrollToLine(lineNumber, { highlight: true })
        } else if (richEditor?.scrollToLine) {
          richEditor.scrollToLine(lineNumber, { highlight: true, lineContent })
        }
      } catch (error) {
        logger.error('Failed to scroll to line:', error as Error)
      }
    }
  }

  return {
    requestFileTransition,
    handleMarkdownChange,
    handleRetrySave,
    handleCreateFolder,
    handleCreateNote,
    handleCreateUntitledNote,
    handleToggleExpanded,
    handleToggleStar,
    handleSelectNode,
    handleDeleteNode,
    handleRenameNode,
    performUploadFiles,
    handleUploadFiles,
    handleMoveNode,
    handleSortNodes,
    handleExpandPath,
    getCurrentNoteContent,
    handleLocateNoteLine
  }
}

interface NotesPageProps {
  notePath?: string
  onNoteOpened?: () => void
}

const NotesPage: FC<NotesPageProps> = ({ notePath, onNoteOpened }) => {
  const editorRef = useRef<RichEditorRef>(null)
  const codeEditorRef = useRef<CodeEditorHandles>(null)
  const { t, i18n } = useTranslation()
  const { showWorkspace } = useShowWorkspace()
  const [activeFilePath, setActiveFilePath] = useCache('notes.active_file_path')
  const voiceNoteId = useMemo(() => (activeFilePath ? crypto.randomUUID() : undefined), [activeFilePath])
  const { notesPath, updateNotesPath, sortType, updateSortType } = useNotesSettings()
  const { noteByPath, patchNode, removePath, rewritePath } = useNote(notesPath)

  const [notesTree, setNotesTree] = useState<NotesTreeNode[]>([])
  const [hasProjectedTree, setHasProjectedTree] = useState(false)
  const noteByPathRef = useRef(noteByPath)
  const { activeNode } = useActiveNode(notesTree, activeFilePath)

  const noteFilePath = activeFilePath || activeNode?.externalPath
  const imageBaseDir = noteFilePath?.slice(
    0,
    Math.max(noteFilePath.lastIndexOf('/'), noteFilePath.lastIndexOf('\\')) + 1
  )

  const activeFileHandle = useMemo(
    () => (activeFilePath ? createFilePathHandle(activeFilePath) : undefined),
    [activeFilePath]
  )
  const fileSession = useFileEditSession(activeFileHandle, 'notes')
  const { flush: flushFileDraft, prepareMutation, reload: reloadFileDraft, setDraft: setFileDraft } = fileSession
  // Render from the in-memory draft so a failed save survives normal
  // re-renders and editor-mode changes until retry or explicit discard.
  const currentContent = fileSession.draft
  // `unsupported` (oversize / non-UTF-8 / mixed line endings) must block editing
  // like a load error — otherwise the note renders as an editable blank document
  // and input is silently discarded.
  const contentLoadError = useMemo(() => {
    if (fileSession.status === 'error') return fileSession.error
    if (fileSession.status === 'unsupported') {
      return new Error(`Unsupported note file (${fileSession.unsupportedReason ?? 'unknown'})`)
    }
    return undefined
  }, [fileSession.status, fileSession.error, fileSession.unsupportedReason])

  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null)
  const [showConflict, setShowConflict] = useState(false)
  const [pendingEncodingUpload, setPendingEncodingUpload] = useState<PendingEncodingUploadState | null>(null)
  const [isComposing, setIsComposing] = useState(false)
  const isRenamingRef = useRef(false)
  const pendingMovedPathRef = useRef<string | undefined>(undefined)
  const isCreatingNoteRef = useRef(false)
  const pendingScrollRef = useRef<{ lineNumber: number; lineContent?: string } | null>(null)

  // `useDirectoryTree` owns the FS scan + chokidar watcher behind a single
  // `file.tree.create` route. Whenever the watcher observes add / unlink / rename
  // events, `root` (mutated in place) + `version` (tick) drive the
  // projection effect below to refresh `notesTree`.
  const {
    root: treeRoot,
    version: treeVersion,
    treeId,
    isLoading: isTreeLoading,
    error: treeError
  } = useDirectoryTree(notesPath || undefined, NOTES_TREE_OPTIONS)

  const [depsRef] = useState<{ current: NotesPageActionsDeps }>(() => ({
    current: {
      activeFilePath,
      codeEditorRef,
      contentLoadError,
      currentContent,
      editorRef,
      flushFileDraft,
      isComposing,
      isCreatingNoteRef,
      isRenamingRef,
      noteByPathRef,
      notePath,
      notesPath,
      notesTree,
      onNoteOpened,
      patchNode,
      pendingMovedPathRef,
      pendingScrollRef,
      prepareMutation,
      removePath,
      rewritePath,
      selectedFolderId,
      setActiveFilePath,
      setFileDraft,
      setNotesTree,
      setPendingEncodingUpload,
      setSelectedFolderId,
      t,
      treeId,
      updateSortType
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      activeFilePath,
      codeEditorRef,
      contentLoadError,
      currentContent,
      editorRef,
      flushFileDraft,
      isComposing,
      isCreatingNoteRef,
      isRenamingRef,
      noteByPathRef,
      notePath,
      notesPath,
      notesTree,
      onNoteOpened,
      patchNode,
      pendingMovedPathRef,
      pendingScrollRef,
      prepareMutation,
      removePath,
      rewritePath,
      selectedFolderId,
      setActiveFilePath,
      setFileDraft,
      setNotesTree,
      setPendingEncodingUpload,
      setSelectedFolderId,
      t,
      treeId,
      updateSortType
    }
  }, [
    activeFilePath,
    contentLoadError,
    currentContent,
    depsRef,
    flushFileDraft,
    isComposing,
    notePath,
    notesPath,
    notesTree,
    onNoteOpened,
    patchNode,
    prepareMutation,
    removePath,
    rewritePath,
    selectedFolderId,
    setActiveFilePath,
    setFileDraft,
    t,
    treeId,
    updateSortType
  ])
  const [actions] = useState(() => createNotesPageActions(depsRef))

  // Surface tree-create failures (missing ripgrep, EACCES on the notes
  // folder, deleted root). Without this, the user sees a silently-empty
  // tree with no toast and no log a non-developer would notice.
  useEffect(() => {
    if (!treeError) return
    logger.error('Failed to load notes directory tree', treeError, { notesPath, treeId })
    toast.error(t('notes.tree_load_failed'))
  }, [treeError, notesPath, treeId, t])

  const directoryNotes = useMemo(() => {
    return treeRoot && notesPath ? projectNotesTree(treeRoot, notesPath) : null
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Directory mutations retain root identity and increment version.
  }, [treeRoot, treeVersion, notesPath])

  useEffect(() => {
    if (!directoryNotes) {
      setNotesTree([])
      setHasProjectedTree(false)
      return
    }
    const sorted = sortTree(directoryNotes, sortType)
    setNotesTree(mergeNotesTreeState(sorted, noteByPathRef.current))
    setHasProjectedTree(true)
  }, [directoryNotes, sortType])

  // Re-merge tree state when note metadata changes
  useEffect(() => {
    noteByPathRef.current = noteByPath
    if (notesTree.length > 0) {
      setNotesTree((prev) => mergeNotesTreeState(prev, noteByPath))
    }
  }, [noteByPath, notesTree.length])

  // Derived during render (not via an effect) so each keystroke costs one
  // render instead of two. The keystroke originates from the editor itself, so
  // its content is already up to date when the draft state lands here.
  const tokenCount = useMemo(() => {
    const textContent = editorRef.current?.getContent() || fileSession.draft
    return textContent.replace(/<[^>]*>/g, '').length
  }, [fileSession.draft])

  // Surface an unresolved external-change conflict as the reload dialog; it
  // blocks every later file mutation until resolved. saveError changes reopen it.
  const conflictResolvedRef = useRef(false)
  useEffect(() => {
    if (fileSession.conflict) {
      conflictResolvedRef.current = false
      setShowConflict(true)
    }
  }, [fileSession.conflict, fileSession.saveError])

  // Autosave failures — warn, throttled so a typing burst doesn't stack
  // toasts. A committed-metadata-pending result is distinct: bytes landed and
  // the user must not be asked to repeat the same write.
  const lastSaveFailureToastAtRef = useRef(0)
  useEffect(() => {
    if (!fileSession.saveError) return
    const now = Date.now()
    if (now - lastSaveFailureToastAtRef.current < SAVE_FAILURE_TOAST_INTERVAL_MS) return
    lastSaveFailureToastAtRef.current = now
    if (fileSession.metadataRecoveryPending) {
      toast.warning(t('notes.save_failure.metadata_pending'))
    } else {
      toast.error(t('notes.save_failed'))
    }
  }, [fileSession.metadataRecoveryPending, fileSession.saveError, t])

  useEffect(() => {
    if (contentLoadError) {
      logger.error('Failed to load note content:', contentLoadError)
      toast.error(t('notes.load_failed'))
    }
  }, [contentLoadError, t])

  useEffect(() => {
    async function initialize() {
      if (!notesPath) {
        // 首次启动，获取默认路径
        const info = await ipcApi.request('app.get_info')
        const defaultPath = info.notesPath
        updateNotesPath(defaultPath)
        return
      }

      // 验证路径是否有效（处理跨平台恢复场景）
      try {
        const resolved = await resolveNotesPath(notesPath)
        if (!resolved.isFallback) {
          return
        }
        const defaultPath = resolved.path

        logger.warn('Invalid notes path detected, resetting to default', {
          previousPath: notesPath,
          defaultPath
        })

        // 重置为默认路径
        updateNotesPath(defaultPath)

        // 检查默认路径下是否有笔记文件
        try {
          const entries = await window.api.file.listDirectory(defaultPath, {
            recursive: false,
            includeFiles: true,
            includeDirectories: true
          })
          if (!entries || entries.length === 0) {
            // 默认目录为空，提示用户需要迁移文件
            toast.warning({
              title: t('notes.crossPlatformRestoreWarning', { path: defaultPath }),
              timeout: 10000
            })
          }
        } catch (error) {
          // 目录不存在或读取失败，会由 FileStorage 自动创建
          logger.debug('Default notes directory will be created', { error })
        }
      } catch (error) {
        logger.error('Failed to validate notes path:', error as Error)
      }
    }

    void initialize()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notesPath])

  const shouldRetainMissingDraft =
    hasProjectedTree && !isTreeLoading && Boolean(activeFilePath) && !activeNode && fileSession.isDirty
  const editorNodeId = activeNode?.id ?? (shouldRetainMissingDraft ? activeFilePath : undefined)

  // 处理树同步时的状态管理
  useEffect(() => {
    if (pendingMovedPathRef.current === activeFilePath && (activeNode || fileSession.status === 'error')) {
      pendingMovedPathRef.current = undefined
    }
    // 如果有activeFilePath但找不到对应节点，清空选择
    // 但要排除正在同步树结构、重命名或创建笔记的情况，避免在这些操作中误清空
    const shouldClearPath =
      hasProjectedTree &&
      !isTreeLoading &&
      activeFilePath &&
      !activeNode &&
      !shouldRetainMissingDraft &&
      pendingMovedPathRef.current !== activeFilePath &&
      !isRenamingRef.current &&
      !isCreatingNoteRef.current

    if (shouldClearPath) {
      logger.warn('Clearing activeFilePath - node not found in tree', {
        activeFilePath,
        reason: 'Node not found in current tree'
      })
      actions.requestFileTransition(() => setActiveFilePath(undefined))
    }
  }, [
    actions,
    notesTree,
    hasProjectedTree,
    isTreeLoading,
    activeFilePath,
    activeNode,
    fileSession.status,
    shouldRetainMissingDraft,
    isComposing,
    setActiveFilePath
  ])

  // Clear create/rename suppression once the new node appears in the tree.
  // Replaces a 500ms timer that could race chokidar on slow filesystems
  // (iCloud Drive, NFS, virtualized FS) and silently deselect a fresh note.
  useEffect(() => {
    if (activeNode) {
      isCreatingNoteRef.current = false
      isRenamingRef.current = false
    }
  }, [activeNode])

  // Execute pending scroll after file switch
  useEffect(() => {
    if (!pendingScrollRef.current || !currentContent) return

    const { lineNumber, lineContent } = pendingScrollRef.current
    pendingScrollRef.current = null

    // Wait for DOM to update before scrolling
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const codeEditor = codeEditorRef.current
        const richEditor = editorRef.current

        try {
          if (codeEditor?.scrollToLine) {
            codeEditor.scrollToLine(lineNumber, { highlight: true })
          } else if (richEditor?.scrollToLine) {
            richEditor.scrollToLine(lineNumber, { highlight: true, lineContent })
          }
        } catch (error) {
          logger.error('Failed to execute pending scroll:', error as Error)
        }
      })
    })
  }, [activeFilePath, currentContent])

  useEffect(() => {
    if (!notePath || !hasProjectedTree || isTreeLoading || isComposing) return
    const node = findNodeByPath(notesTree, normalizePathValue(notePath))
    if (node?.type !== 'file') return
    actions.requestFileTransition(() => {
      if (node.externalPath !== activeFilePath) {
        setActiveFilePath(AbsoluteFilePathSchema.parse(node.externalPath))
        setSelectedFolderId(null)
      }
      onNoteOpened?.()
    })
  }, [
    actions,
    notePath,
    hasProjectedTree,
    isTreeLoading,
    isComposing,
    notesTree,
    activeFilePath,
    setActiveFilePath,
    onNoteOpened
  ])

  return (
    <div
      data-ui="notes.view"
      id="notes-page"
      onCompositionStartCapture={() => {
        setIsComposing(true)
      }}
      onCompositionEndCapture={() => {
        setIsComposing(false)
      }}
      className="flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden">
      <div id="content-container" className="flex h-full min-h-0 flex-1 flex-row overflow-hidden">
        <AnimatePresence initial={false}>
          {showWorkspace && (
            <motion.div
              initial={{ width: 0, opacity: 0 }}
              animate={{ width: 'auto', opacity: 1 }}
              exit={{ width: 0, opacity: 0 }}
              transition={{ duration: 0.3, ease: 'easeInOut' }}
              style={{ height: '100%', overflow: 'hidden', flexShrink: 0 }}>
              <NotesSidebar
                notesTree={notesTree}
                searchTree={directoryNotes}
                activeFilePath={activeFilePath}
                sortType={sortType}
                selectedFolderId={selectedFolderId}
                onSelectNode={actions.handleSelectNode}
                onCreateFolder={actions.handleCreateFolder}
                onCreateNote={actions.handleCreateNote}
                onDeleteNode={actions.handleDeleteNode}
                onRenameNode={actions.handleRenameNode}
                onToggleExpanded={actions.handleToggleExpanded}
                onToggleStar={actions.handleToggleStar}
                onMoveNode={actions.handleMoveNode}
                onSortNodes={actions.handleSortNodes}
                onUploadFiles={actions.handleUploadFiles}
                onLocateNoteLine={actions.handleLocateNoteLine}
              />
            </motion.div>
          )}
        </AnimatePresence>
        <div className="relative flex min-h-0 max-w-full min-w-0 flex-1 flex-col justify-between overflow-hidden">
          <HeaderNavbar
            notesTree={notesTree}
            activeFilePath={activeFilePath}
            getCurrentNoteContent={actions.getCurrentNoteContent}
            onToggleStar={actions.handleToggleStar}
            onExpandPath={actions.handleExpandPath}
            onRenameNode={actions.handleRenameNode}
          />
          {fileSession.saveError && (
            <div
              role="alert"
              className="flex shrink-0 items-center gap-2 border-b border-error-border bg-error-subtle px-3 py-2 text-xs text-error-subtle-foreground">
              <span className="min-w-0 flex-1">
                {t(
                  fileSession.metadataRecoveryPending
                    ? 'notes.save_failure.metadata_pending'
                    : 'notes.save_failure.description'
                )}
              </span>
              {!fileSession.metadataRecoveryPending && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={fileSession.isSaving || fileSession.readOnly}
                  onClick={() => void actions.handleRetrySave()}>
                  {t('common.retry')}
                </Button>
              )}
            </div>
          )}
          {shouldRetainMissingDraft && (
            <div
              role="alert"
              className="shrink-0 border-b border-warning-border bg-warning-subtle px-3 py-2 text-xs text-warning-subtle-foreground">
              {t('notes.file_removed_draft')}
            </div>
          )}
          {activeFilePath && fileSession.status === 'loading' ? (
            <NotesEditorLoading label={t('common.loading')} />
          ) : (
            <NotesEditor
              key={`${fileSession.sessionId}:${fileSession.documentEpoch}`}
              readOnly={fileSession.readOnly}
              activeNodeId={editorNodeId}
              imageBaseDir={imageBaseDir}
              voiceNoteId={activeNode?.type === 'file' ? voiceNoteId : undefined}
              currentContent={currentContent}
              contentLoadError={contentLoadError}
              tokenCount={tokenCount}
              onMarkdownChange={actions.handleMarkdownChange}
              editorRef={editorRef}
              codeEditorRef={codeEditorRef}
              onCreateNote={actions.handleCreateUntitledNote}
            />
          )}
        </div>
      </div>
      <ConfirmDialog
        guardDismiss
        open={showConflict}
        onOpenChange={(open) => {
          setShowConflict(open)
          if (open || conflictResolvedRef.current) return
          void fileSession.keepDraft().catch((error) => {
            logger.error('Failed to keep the note draft after an external change', error as Error)
            toast.error(t('notes.save_failed'))
          })
        }}
        title={t('notes.conflict.title')}
        description={t('notes.conflict.description')}
        confirmText={t('notes.conflict.reload')}
        cancelText={t('notes.conflict.keep_draft')}
        destructive
        onConfirm={() => {
          conflictResolvedRef.current = true
          setShowConflict(false)
          void reloadFileDraft().catch((error) => {
            logger.error('Failed to reload note after external change', error as Error)
            toast.error(t('notes.load_failed'))
          })
        }}
      />
      {pendingEncodingUpload && (
        <NoteEncodingDialog
          open
          files={pendingEncodingUpload.legacyFiles}
          defaultEncoding={getDefaultLegacyEncoding(i18n?.language ?? '')}
          onCancel={() => setPendingEncodingUpload(null)}
          onConfirm={(encodings) => {
            const { files, targetFolderPath } = pendingEncodingUpload
            setPendingEncodingUpload(null)
            void actions.performUploadFiles(files, targetFolderPath, encodings)
          }}
        />
      )}
    </div>
  )
}

export default NotesPage
