import { AnimatePresence, motion } from 'motion/react'
import type { FC } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, type CodeEditorHandles, ConfirmDialog } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import {
  pickNotesTargetDirectory,
  startNotesDirectoryMigration
} from '@renderer/components/notes/notesDirectoryMigration'
import type { RichEditorRef } from '@renderer/components/RichEditor/types'
import { useCache } from '@renderer/data/hooks/useCache'
import { preferenceService } from '@renderer/data/PreferenceService'
import { useDirectoryTree } from '@renderer/hooks/useDirectoryTree'
import { useFileEditSession } from '@renderer/hooks/useFileEditSession'
import { useNote } from '@renderer/hooks/useNote'
import { useActiveNode } from '@renderer/hooks/useNotesQuery'
import { useNotesSettings } from '@renderer/hooks/useNotesSettings'
import { useShowWorkspace } from '@renderer/hooks/useShowWorkspace'
import { ipcApi } from '@renderer/ipc'
import type { PreparedFileMutation } from '@renderer/services/fileEdit/FileEditSessionManager'
import { consumeNotesDirectoryRootTransition } from '@renderer/services/notesDirectoryRootTransition'
import { blockNotesActionsDuringMigration } from '@renderer/services/notesMigrationGuard'
import type { SearchMatch } from '@renderer/services/NotesSearchService'
import {
  addDir,
  addNote,
  delNode,
  HiddenNoteNameError,
  projectNotesTree,
  renameNode as renameEntry,
  type ResolvedNotesPath,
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
import { fileErrorCodes } from '@shared/ipc/errors/file'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { createFilePathHandle, type DirectoryTreeOptions } from '@shared/utils/file'

import HeaderNavbar from './HeaderNavbar'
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

interface NotesPageProps {
  notePath?: string
  onNoteOpened?: () => void
}

const NotesPage: FC<NotesPageProps> = ({ notePath, onNoteOpened }) => {
  const editorRef = useRef<RichEditorRef>(null)
  const codeEditorRef = useRef<CodeEditorHandles>(null)
  const { t } = useTranslation()
  const { showWorkspace } = useShowWorkspace()
  const [activeFilePath, setActiveFilePath] = useCache('notes.active_file_path')
  // The notes root the active selection belongs to, remembered alongside the
  // selection (per-window memory, same tier as the selection itself) while it
  // resolves under the live root. Pairwise-valid migration chains can contain
  // overlapping roots (A -> B -> A/nested -> C), so the owning root cannot be
  // recovered from the path alone - remember it with the selection instead of
  // inferring it later.
  const [activeFileRoot, setActiveFileRoot] = useCache('notes.active_file_root')
  const voiceNoteId = useMemo(() => (activeFilePath ? crypto.randomUUID() : undefined), [activeFilePath])
  const { notesPath: configuredNotesPath, updateNotesPath, sortType, updateSortType } = useNotesSettings()
  const notesPathLoaded = preferenceService.isCached('feature.notes.path')
  const [resolution, setResolution] = useState<(ResolvedNotesPath & { configuredPath: string }) | null>(null)
  const currentResolution = resolution?.configuredPath === configuredNotesPath ? resolution : null
  const notesPath = currentResolution?.path
  const { noteByPath, patchNode, removePath, rewritePath } = useNote(notesPath ?? '')
  const [dismissedNotesPath, setDismissedNotesPath] = useState<string>()
  const [isChoosingNotesDirectory, setIsChoosingNotesDirectory] = useState(false)

  const [notesTree, setNotesTree] = useState<NotesTreeNode[]>([])
  const [projectedNotesPath, setProjectedNotesPath] = useState<string>()
  const hasProjectedTree = Boolean(notesPath && projectedNotesPath === notesPath)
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

  // Surface tree-create failures (missing ripgrep, EACCES on the notes
  // folder, deleted root). Without this, the user sees a silently-empty
  // tree with no toast and no log a non-developer would notice.
  useEffect(() => {
    if (!treeError) return
    logger.error('Failed to load notes directory tree', treeError, { notesPath, treeId })
    toast.error(t('notes.tree_load_failed'))
  }, [treeError, notesPath, treeId, t])

  const requestFileTransition = useCallback(
    (transition: () => void) => {
      // Keep the editor mounted until the input method has committed its text.
      if (!isComposing) transition()
    },
    [isComposing]
  )

  const mergeTreeState = useCallback((nodes: NotesTreeNode[]): NotesTreeNode[] => {
    return nodes.map((node) => {
      const normalizedPath = normalizePathValue(node.externalPath)
      const currentNote = noteByPathRef.current.get(normalizedPath)
      const merged: NotesTreeNode = {
        ...node,
        externalPath: normalizedPath,
        isStarred: currentNote?.isStarred ?? false
      }

      if (node.type === 'folder') {
        merged.expanded = currentNote?.isExpanded ?? false
        merged.children = node.children ? mergeTreeState(node.children) : []
      }

      return merged
    })
  }, [])

  // Notes-root transitions (migration / fallback): remembered until the new
  // tree is projected so the active selection can follow the moved library.
  // The chain ends at the live root, so a selection parked on any earlier root
  // still maps even after several consecutive migrations.
  const notesRootTransitionRef = useRef<string[] | null>(null)
  const lastSeenNotesPathRef = useRef<string | undefined>(undefined)

  const directoryNotes = useMemo(() => {
    return treeRoot && notesPath ? projectNotesTree(treeRoot, notesPath) : null
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Directory mutations retain root identity and increment version.
  }, [treeRoot, treeVersion, notesPath])

  useEffect(() => {
    if (!directoryNotes || !notesPath) {
      setNotesTree([])
      setProjectedNotesPath(undefined)
      return
    }
    if (lastSeenNotesPathRef.current !== notesPath || !notesRootTransitionRef.current) {
      notesRootTransitionRef.current = consumeNotesDirectoryRootTransition(notesPath)
      lastSeenNotesPathRef.current = notesPath
    }
    const sorted = sortTree(directoryNotes, sortType)
    setNotesTree(mergeTreeState(sorted))
    setProjectedNotesPath(notesPath)
  }, [directoryNotes, notesPath, sortType, mergeTreeState])

  // Re-merge tree state when note metadata changes
  useEffect(() => {
    noteByPathRef.current = noteByPath
    if (notesTree.length > 0) {
      setNotesTree((prev) => mergeTreeState(prev))
    }
  }, [mergeTreeState, noteByPath, notesTree.length])

  // Derived during render (not via an effect) so each keystroke costs one
  // render instead of two. The keystroke originates from the editor itself, so
  // its content is already up to date when the draft state lands here.
  const tokenCount = useMemo(() => {
    const textContent = editorRef.current?.getContent() || fileSession.draft
    return textContent.replace(/<[^>]*>/g, '').length
  }, [fileSession.draft])

  // `useDirectoryTree` owns the FS scan + watcher pipeline now. We keep a
  // hook-stable identity for `refreshTree` so all the rollback paths /
  // optimistic-update recovery branches below can hold it in their
  // dependency arrays unchanged — the actual tree refresh happens
  // automatically via the projection effect every time the watcher
  // observes a mutation.
  const refreshTree = useCallback(async (): Promise<void> => {
    /* no-op — see comment above */
  }, [])

  const handleMarkdownChange = useCallback(
    (newMarkdown: string) => {
      if (contentLoadError) {
        logger.warn('Ignored note edit because current file content failed to load', { activeFilePath })
        toast.error(t('notes.save_blocked_load_failed'))
        return
      }
      // The session debounces the autosave and captures the path internally, so
      // a file switch mid-flight can never write to the wrong file.
      setFileDraft(newMarkdown)
    },
    [activeFilePath, contentLoadError, setFileDraft, t]
  )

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

  const handleRetrySave = useCallback(async () => {
    try {
      await flushFileDraft()
    } catch {
      // The session keeps the current draft and error visible.
    }
  }, [flushFileDraft])

  const isRetiredRootSaveError =
    fileSession.saveError instanceof IpcError && fileSession.saveError.code === fileErrorCodes.EDIT_RETIRED_ROOT
  const isRootUnresolvedSaveError =
    fileSession.saveError instanceof IpcError && fileSession.saveError.code === fileErrorCodes.EDIT_ROOT_UNRESOLVED

  // The retired root never accepts this draft again: export is the honest,
  // user-directed recovery. Discarding only after a completed export keeps the
  // draft (and the banner) when the dialog is cancelled or the write fails,
  // and a failed discard never reports the completed export as failed.
  const handleSaveDraftCopy = useCallback(async () => {
    const fileName = activeFilePath?.split(/[\\/]/).pop() ?? 'note.md'
    let savedPath: string | null
    try {
      savedPath = await window.api.file.save(fileName, fileSession.draft)
    } catch (error) {
      logger.error('Failed to export note draft copy:', error as Error)
      toast.error(t('notes.save_failed'))
      return
    }
    if (!savedPath) return
    try {
      await fileSession.discard()
    } catch (error) {
      // The copy exists; the stale session stays visible for a manual close.
      logger.error('Draft copy exported but the session could not be discarded:', error as Error)
    }
  }, [activeFilePath, fileSession, t])

  useEffect(() => {
    if (contentLoadError) {
      logger.error('Failed to load note content:', contentLoadError)
      toast.error(t('notes.load_failed'))
    }
  }, [contentLoadError, t])

  useEffect(() => {
    if (!notesPathLoaded && !configuredNotesPath) return

    let cancelled = false
    async function initialize() {
      try {
        const resolved = await resolveNotesPath(configuredNotesPath)
        if (cancelled) return
        if (!configuredNotesPath) {
          const latestPath = await preferenceService.getAuthoritative('feature.notes.path')
          if (cancelled || latestPath !== '' || preferenceService.getCachedValue('feature.notes.path') !== '') {
            return
          }
          setResolution({ ...resolved, configuredPath: configuredNotesPath })
          await updateNotesPath(resolved.path)
          return
        }
        setResolution({ ...resolved, configuredPath: configuredNotesPath })
      } catch (error) {
        logger.error('Failed to initialize notes path', error as Error)
      }
    }

    void initialize()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- The settings hook recreates its setter on render.
  }, [configuredNotesPath, notesPathLoaded])

  const showNotesDirectoryNotice =
    Boolean(configuredNotesPath) && currentResolution?.isFallback && dismissedNotesPath !== configuredNotesPath

  async function handleMigrateNotesDirectory() {
    if (blockNotesActionsDuringMigration(t)) return
    setIsChoosingNotesDirectory(true)
    try {
      await startNotesDirectoryMigration({
        t,
        sourcePath: configuredNotesPath,
        configuredNotesPath,
        onSuccess: updateNotesPath
      })
    } finally {
      setIsChoosingNotesDirectory(false)
    }
  }

  async function handleReselectNotesDirectory() {
    if (blockNotesActionsDuringMigration(t)) return
    setIsChoosingNotesDirectory(true)
    try {
      const selected = await pickNotesTargetDirectory(t)
      if (!selected) return

      const resolved = await resolveNotesPath(selected)
      const latestPath = await preferenceService.getAuthoritative('feature.notes.path')
      if (
        latestPath !== configuredNotesPath ||
        preferenceService.getCachedValue('feature.notes.path') !== configuredNotesPath ||
        blockNotesActionsDuringMigration(t)
      ) {
        return
      }
      if (resolved.isFallback && normalizePathValue(selected) !== notesPath) {
        toast.error(t('notes.settings.data.invalid_directory'))
        return
      }
      try {
        await preferenceService.set('feature.notes.path', resolved.path, { optimistic: false })
      } catch (error) {
        toast.error(t('notes.settings.save_failed'))
        throw error
      }
    } catch (error) {
      logger.error('Failed to reselect notes directory', error as Error)
    } finally {
      setIsChoosingNotesDirectory(false)
    }
  }

  const shouldRetainMissingDraft =
    hasProjectedTree && !isTreeLoading && Boolean(activeFilePath) && !activeNode && fileSession.isDirty
  const editorNodeId = activeNode?.id ?? (shouldRetainMissingDraft ? activeFilePath : undefined)

  // Keep the selection's owning root current: a selection that resolves in
  // the projected tree belongs to the live root. During tree lag (no active
  // node) the stamp intentionally does not advance, so a pending transition
  // remap still sees the generation the selection was made in.
  useEffect(() => {
    if (!activeFilePath) {
      if (activeFileRoot !== undefined) setActiveFileRoot(undefined)
      return
    }
    if (activeNode && hasProjectedTree && notesPath) {
      // The old tree still resolves the selection during a transition render,
      // so require the selection to actually sit under the live root before
      // stamping - otherwise the owner would advance to a generation the
      // selection was never made in.
      const root = normalizePathValue(notesPath)
      if (normalizePathValue(activeFilePath).startsWith(`${root}/`) && activeFileRoot !== root) {
        // normalizePathValue returns a plain string; the cache setter takes
        // the branded AbsoluteFilePath, same parse as the selection remap.
        setActiveFileRoot(AbsoluteFilePathSchema.parse(root))
      }
    }
  }, [activeFilePath, activeFileRoot, activeNode, hasProjectedTree, notesPath, setActiveFileRoot])

  // 处理树同步时的状态管理
  useEffect(() => {
    if (pendingMovedPathRef.current === activeFilePath && (activeNode || fileSession.status === 'error')) {
      pendingMovedPathRef.current = undefined
    }
    // 如果有activeFilePath但找不到对应节点，清空选择
    // 但要排除正在同步树结构、重命名或创建笔记的情况，避免在这些操作中误清空
    const pendingMove = pendingMovedPathRef.current === activeFilePath
    const shouldResolveMissingPath =
      hasProjectedTree &&
      !isTreeLoading &&
      activeFilePath &&
      !activeNode &&
      !shouldRetainMissingDraft &&
      !isRenamingRef.current &&
      !isCreatingNoteRef.current
    // A pending in-library move normally suppresses clearing until the tree
    // projects the new path. A verified root transition may supersede that
    // guard, but only to follow the selection: it never clears during a move.
    const shouldClearPath = shouldResolveMissingPath && !pendingMove

    if (shouldResolveMissingPath) {
      // A notes-root change may have moved the selected note to the same
      // relative location in the new directory — follow it instead of clearing.
      const chain = notesRootTransitionRef.current
      const activePath = activeFilePath ? normalizePathValue(activeFilePath) : ''
      const liveRoot = chain?.at(-1)
      // Resolve the selection's owning root without guessing: prefer the root
      // recorded with the selection; accept a single unambiguous containing
      // chain root; with zero (unrelated path, e.g. a reset to the default
      // root) or several (overlapping historical roots and no recorded owner)
      // matches, fall through to clearing rather than risk opening a
      // different note that happens to exist at the guessed target.
      const recordedRoot = activeFileRoot ? normalizePathValue(activeFileRoot) : undefined
      const containing = chain?.filter((root) => activePath.startsWith(`${root}/`)) ?? []
      const sourceRoot =
        recordedRoot && chain?.includes(recordedRoot) && activePath.startsWith(`${recordedRoot}/`)
          ? recordedRoot
          : containing.length === 1
            ? containing[0]
            : undefined
      const mappedPath = sourceRoot && liveRoot ? `${liveRoot}${activePath.slice(sourceRoot.length)}` : undefined
      if (mappedPath && findNodeByPath(notesTree, mappedPath)?.type === 'file') {
        notesRootTransitionRef.current = null
        pendingMovedPathRef.current = undefined
        requestFileTransition(() => setActiveFilePath(AbsoluteFilePathSchema.parse(mappedPath)))
        return
      }
      if (!shouldClearPath) return
      logger.warn('Clearing activeFilePath - node not found in tree', {
        activeFilePath,
        reason: 'Node not found in current tree'
      })
      requestFileTransition(() => setActiveFilePath(undefined))
    }
  }, [
    notesTree,
    hasProjectedTree,
    isTreeLoading,
    activeFilePath,
    activeFileRoot,
    activeNode,
    fileSession.status,
    shouldRetainMissingDraft,
    requestFileTransition,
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

  // 获取目标文件夹路径（选中文件夹或根目录）
  const getTargetFolderPath = useCallback(
    (targetFolderId?: string) => {
      if (!notesPath) return undefined
      const folderId = targetFolderId || selectedFolderId
      if (folderId && hasProjectedTree) {
        const selectedNode = findNode(notesTree, folderId)
        if (selectedNode && selectedNode.type === 'folder') {
          return selectedNode.externalPath
        }
      }
      return notesPath // 默认返回根目录
    },
    [selectedFolderId, notesTree, notesPath, hasProjectedTree]
  )

  const persistMetadataPatch = useCallback(
    (node: NotesTreeNode, patch: Parameters<typeof patchNode>[1]) => {
      void patchNode(node, patch).catch((error) => {
        logger.error('Failed to persist note patch:', error as Error)
        toast.error(t('notes.metadata_update_failed'))
        void refreshTree().catch((refreshError) => {
          logger.error('Failed to refresh notes tree after metadata patch failure:', refreshError as Error)
        })
      })
    },
    [patchNode, refreshTree, t]
  )

  const getMetadataSnapshot = useCallback((path: string, recursive: boolean): NoteMetadataSnapshot[] => {
    const normalizedPath = normalizePathValue(path)
    const prefix = `${normalizedPath}/`

    return [...noteByPathRef.current.values()]
      .filter((note) => note.path === normalizedPath || (recursive && note.path.startsWith(prefix)))
      .map((note) => ({
        path: note.path,
        isStarred: note.isStarred,
        isExpanded: note.isExpanded
      }))
  }, [])

  const restoreMetadataSnapshot = useCallback(
    async (snapshot: NoteMetadataSnapshot[]) => {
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
    },
    [patchNode]
  )

  const rollbackFileMove = useCallback(async (fromPath: string, toPath: string, nodeType: NotesTreeNode['type']) => {
    if (nodeType === 'folder') {
      await window.api.file.moveDir(fromPath, toPath)
      return
    }
    await window.api.file.move(fromPath, toPath)
  }, [])

  const syncMetadataAfterFileOperation = useCallback(
    async (operation: () => Promise<void>, rollback?: () => Promise<void>) => {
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
        toast.error(t('notes.metadata_sync_failed'))
        await refreshTree()
        return false
      }
    },
    [refreshTree, t]
  )

  const setFolderExpandedByPath = useCallback(
    (folderPath: string, expanded: boolean) => {
      const folderNode = findNodeByPath(notesTree, normalizePathValue(folderPath))
      if (folderNode?.type !== 'folder') {
        return
      }

      setNotesTree((prev) => updateTreeNode(prev, folderNode.id, (current) => ({ ...current, expanded })))
      persistMetadataPatch(folderNode, { isExpanded: expanded })
    },
    [notesTree, persistMetadataPatch]
  )

  // 创建文件夹
  const handleCreateFolder = useCallback(
    async (name: string, targetFolderId?: string) => {
      if (blockNotesActionsDuringMigration(t)) {
        return
      }
      try {
        const targetPath = getTargetFolderPath(targetFolderId)
        if (!targetPath) {
          throw new Error('No folder path selected')
        }
        await addDir(name, targetPath)
        setFolderExpandedByPath(targetPath, true)
        await refreshTree()
      } catch (error) {
        logger.error('Failed to create folder:', error as Error)
        toast.error(t('notes.create_folder_failed'))
      }
    },
    [getTargetFolderPath, refreshTree, setFolderExpandedByPath, t]
  )

  const createNote = useCallback(
    async (name: string, targetFolderId?: string) => {
      if (blockNotesActionsDuringMigration(t)) {
        return
      }
      try {
        isCreatingNoteRef.current = true

        const targetPath = getTargetFolderPath(targetFolderId)
        if (!targetPath) {
          throw new Error('No folder path selected')
        }
        const { path: notePath } = await addNote(name, '', targetPath)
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
    },
    [getTargetFolderPath, refreshTree, setActiveFilePath, setFolderExpandedByPath, t]
  )

  // The previous session retains its draft and saves after detachment.
  const handleCreateNote = useCallback(
    async (name: string, targetFolderId?: string) => {
      requestFileTransition(() => void createNote(name, targetFolderId))
    },
    [createNote, requestFileTransition]
  )

  const handleCreateUntitledNote = useCallback(() => {
    void handleCreateNote(t('notes.untitled_note'))
  }, [handleCreateNote, t])

  const handleToggleExpanded = useCallback(
    (nodeId: string) => {
      const targetNode = findNode(notesTree, nodeId)
      if (!targetNode || targetNode.type !== 'folder') {
        return
      }

      const nextExpanded = !targetNode.expanded
      setNotesTree((prev) => updateTreeNode(prev, nodeId, (current) => ({ ...current, expanded: nextExpanded })))
      persistMetadataPatch(targetNode, { isExpanded: nextExpanded })
    },
    [notesTree, persistMetadataPatch]
  )

  const handleToggleStar = useCallback(
    (nodeId: string) => {
      const node = findNode(notesTree, nodeId)
      if (!node) {
        return
      }

      const nextStarred = !node.isStarred
      setNotesTree((prev) => updateTreeNode(prev, nodeId, (current) => ({ ...current, isStarred: nextStarred })))
      persistMetadataPatch(node, { isStarred: nextStarred })
    },
    [notesTree, persistMetadataPatch]
  )

  // 选择节点
  const handleSelectNode = useCallback(
    async (node: NotesTreeNode) => {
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
    },
    [activeFilePath, handleToggleExpanded, requestFileTransition, setActiveFilePath, notePath, onNoteOpened]
  )

  useEffect(() => {
    if (!notePath || !hasProjectedTree || isTreeLoading || isComposing) return
    const node = findNodeByPath(notesTree, normalizePathValue(notePath))
    if (node?.type !== 'file') return
    requestFileTransition(() => {
      if (node.externalPath !== activeFilePath) {
        setActiveFilePath(AbsoluteFilePathSchema.parse(node.externalPath))
        setSelectedFolderId(null)
      }
      onNoteOpened?.()
    })
  }, [
    notePath,
    hasProjectedTree,
    isTreeLoading,
    isComposing,
    notesTree,
    activeFilePath,
    requestFileTransition,
    setActiveFilePath,
    onNoteOpened
  ])

  // 删除节点
  const handleDeleteNode = useCallback(
    async (nodeId: string) => {
      if (blockNotesActionsDuringMigration(t)) {
        return
      }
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
    },
    [
      activeFilePath,
      prepareMutation,
      getMetadataSnapshot,
      notesTree,
      refreshTree,
      removePath,
      restoreMetadataSnapshot,
      setActiveFilePath,
      t
    ]
  )

  // 重命名节点
  const handleRenameNode = useCallback(
    async (nodeId: string, newName: string): Promise<NoteRenameResult> => {
      if (blockNotesActionsDuringMigration(t)) {
        return { ok: false, reason: 'failed' }
      }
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
          () => rollbackFileMove(renamed.path, oldPath, node.type)
        )
        if (!metadataSynced) {
          failureReported = true
          return result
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
    },
    [
      activeFilePath,
      prepareMutation,
      notesTree,
      refreshTree,
      rewritePath,
      rollbackFileMove,
      setActiveFilePath,
      syncMetadataAfterFileOperation,
      t,
      treeId
    ]
  )

  // 处理文件上传
  const handleUploadFiles = useCallback(
    async (files: File[]) => {
      if (blockNotesActionsDuringMigration(t)) {
        return
      }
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

        let result: Awaited<ReturnType<typeof uploadNotes>>
        try {
          result = await uploadNotes(files, targetFolderPath)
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
    },
    [getTargetFolderPath, refreshTree, setFolderExpandedByPath, t]
  )

  // 处理节点移动
  const handleMoveNode = useCallback(
    async (sourceNodeId: string, targetNodeId: string, position: 'before' | 'after' | 'inside') => {
      if (!notesPath) {
        return
      }
      if (blockNotesActionsDuringMigration(t)) {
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

        const rootPath = normalizePathValue(notesPath)
        const sourceParentNode = findParent(notesTree, sourceNodeId)
        const targetParentNode = position === 'inside' ? targetNode : findParent(notesTree, targetNodeId)

        const sourceParentPath = sourceParentNode ? sourceParentNode.externalPath : rootPath
        const targetParentPath =
          position === 'inside' ? targetNode.externalPath : targetParentNode ? targetParentNode.externalPath : rootPath

        const normalizedSourceParent = normalizePathValue(sourceParentPath)
        const normalizedTargetParent = normalizePathValue(targetParentPath)

        const isManualReorder = position !== 'inside' && normalizedSourceParent === normalizedTargetParent

        if (isManualReorder) {
          // For manual reordering within the same parent, we can optimize by only updating the affected parent
          setNotesTree((prev) =>
            reorderTreeNodes(prev, sourceNodeId, targetNodeId, position === 'before' ? 'before' : 'after')
          )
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
          () => rollbackFileMove(destinationPath, sourceNode.externalPath, sourceNode.type)
        )
        if (!metadataSynced) {
          return
        }
        setFolderExpandedByPath(normalizedTargetParent, true)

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
    },
    [
      activeFilePath,
      prepareMutation,
      notesPath,
      notesTree,
      refreshTree,
      rewritePath,
      rollbackFileMove,
      setActiveFilePath,
      setFolderExpandedByPath,
      syncMetadataAfterFileOperation,
      t
    ]
  )

  // 处理节点排序
  const handleSortNodes = useCallback(
    async (newSortType: NotesSortType) => {
      updateSortType(newSortType)
      setNotesTree((prev) => mergeTreeState(sortTree(prev, newSortType)))
    },
    [mergeTreeState, updateSortType]
  )

  const handleExpandPath = useCallback(
    (treePath: string) => {
      if (!treePath) {
        return
      }

      const segments = treePath.split('/').filter(Boolean)
      if (segments.length === 0) {
        return
      }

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
    },
    [notesTree, persistMetadataPatch]
  )

  const getCurrentNoteContent = useCallback(() => {
    const sourceContent = codeEditorRef.current?.getContent?.()
    if (sourceContent !== undefined) {
      return sourceContent
    }

    const richContent = editorRef.current?.getMarkdown?.()
    return richContent ?? currentContent
  }, [currentContent])

  const handleLocateNoteLine = useCallback(
    (noteId: string, { lineNumber, lineContent }: SearchMatch) => {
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
    },
    [activeFilePath, notesTree, requestFileTransition, setActiveFilePath]
  )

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
              animate={{ width: 250, opacity: 1 }}
              exit={{ width: 0, opacity: 0 }}
              transition={{ duration: 0.3, ease: 'easeInOut' }}
              style={{ height: '100%', overflow: 'hidden', flexShrink: 0 }}>
              <NotesSidebar
                notesTree={notesTree}
                searchTree={directoryNotes}
                activeFilePath={activeFilePath}
                sortType={sortType}
                selectedFolderId={selectedFolderId}
                onSelectNode={handleSelectNode}
                onCreateFolder={handleCreateFolder}
                onCreateNote={handleCreateNote}
                onDeleteNode={handleDeleteNode}
                onRenameNode={handleRenameNode}
                onToggleExpanded={handleToggleExpanded}
                onToggleStar={handleToggleStar}
                onMoveNode={handleMoveNode}
                onSortNodes={handleSortNodes}
                onUploadFiles={handleUploadFiles}
                onLocateNoteLine={handleLocateNoteLine}
              />
            </motion.div>
          )}
        </AnimatePresence>
        <div className="relative flex min-h-0 max-w-full min-w-0 flex-1 flex-col justify-between overflow-hidden">
          <HeaderNavbar
            notesTree={notesTree}
            activeFilePath={activeFilePath}
            getCurrentNoteContent={getCurrentNoteContent}
            onToggleStar={handleToggleStar}
            onExpandPath={handleExpandPath}
            onRenameNode={handleRenameNode}
          />
          {showNotesDirectoryNotice && (
            <div
              role="alert"
              className="border-warning-border bg-warning-subtle text-warning-subtle-foreground flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2 text-xs">
              <div className="min-w-0 flex-1 basis-40 break-all">
                <p>{t('notes.directory_unavailable_fallback', { path: notesPath })}</p>
                <p>
                  {t('settings.data.notes_relocation.confirm.from')} {configuredNotesPath}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isChoosingNotesDirectory}
                onClick={handleMigrateNotesDirectory}>
                {t('settings.data.notes_relocation.migrate')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isChoosingNotesDirectory}
                onClick={handleReselectNotesDirectory}>
                {t('settings.data.notes_relocation.select_title')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isChoosingNotesDirectory}
                onClick={() => setDismissedNotesPath(configuredNotesPath)}>
                {t('notes.directory_unavailable_keep')}
              </Button>
            </div>
          )}
          {fileSession.saveError && (
            <div
              role="alert"
              className="bg-error-subtle text-error-subtle-foreground flex shrink-0 items-center gap-2 border-b border-error-border px-3 py-2 text-xs">
              <span className="min-w-0 flex-1">
                {t(
                  fileSession.metadataRecoveryPending
                    ? 'notes.save_failure.metadata_pending'
                    : fileSession.saveError instanceof IpcError &&
                        fileSession.saveError.code === fileErrorCodes.EDIT_MIGRATION_BLOCKED
                      ? 'settings.data.notes_relocation.error.migration_in_progress'
                      : isRetiredRootSaveError
                        ? 'notes.save_failure.retired_root'
                        : isRootUnresolvedSaveError
                          ? 'notes.save_failure.root_unresolved'
                          : 'notes.save_failure.description'
                )}
              </span>
              {!fileSession.metadataRecoveryPending && (
                <>
                  {(isRetiredRootSaveError || isRootUnresolvedSaveError) && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={fileSession.isSaving}
                      onClick={() => void handleSaveDraftCopy()}>
                      {t('notes.save_copy')}
                    </Button>
                  )}
                  {!isRetiredRootSaveError && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={fileSession.isSaving || fileSession.readOnly}
                      onClick={() => void handleRetrySave()}>
                      {t('common.retry')}
                    </Button>
                  )}
                </>
              )}
            </div>
          )}
          {shouldRetainMissingDraft && (
            <div
              role="alert"
              className="border-warning-border bg-warning-subtle text-warning-subtle-foreground shrink-0 border-b px-3 py-2 text-xs">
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
              onMarkdownChange={handleMarkdownChange}
              editorRef={editorRef}
              codeEditorRef={codeEditorRef}
              onCreateNote={handleCreateUntitledNote}
            />
          )}
        </div>
      </div>
      <ConfirmDialog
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
    </div>
  )
}

export default NotesPage
