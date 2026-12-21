import { NotebookPen, Settings2 } from 'lucide-react'
import { useCallback, useEffect, useEffectEvent, useMemo, useState } from 'react'

import { ComposerPanelSymbol, prepareComposerQuickPanelSearch } from '@renderer/components/composer/quickPanel'
import type { ComposerToolFooterAction, ComposerToolLauncher } from '@renderer/components/composer/toolLauncher'
import { defineTool, type ToolRenderContext, TopicType } from '@renderer/components/composer/tools/types'
import { useComposerToolPanel } from '@renderer/components/composer/tools/useComposerToolPanel'
import type { QuickPanelListItem } from '@renderer/components/QuickPanel'
import { useDirectoryTree } from '@renderer/hooks/useDirectoryTree'
import { useNotesSettings } from '@renderer/hooks/useNotesSettings'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { projectNotesTree, resolveNotesPath } from '@renderer/services/NotesService'
import { flattenTreeToFiles } from '@renderer/services/NotesTreeService'

import { NOTES_TREE_OPTIONS, noteToComposerAttachment } from './noteReference'

export const NOTE_REFERENCE_LAUNCHER_ID = 'note-reference'

type NoteReferenceToolContext = ToolRenderContext<readonly ['files'], readonly ['setFiles']>

export const NoteReferenceComposerRuntime = ({ context }: { context: NoteReferenceToolContext }) => {
  const { actions, launcher, state, t } = context
  const { isOpen, isRootOpen, updateList } = useComposerToolPanel(ComposerPanelSymbol.Notes)
  const { notesPath } = useNotesSettings()
  const request = useMemo(() => (isOpen || isRootOpen ? { notesPath } : undefined), [isOpen, isRootOpen, notesPath])
  const [resolution, setResolution] = useState<{ request: NonNullable<typeof request>; path?: string; error?: Error }>()
  // Keep the directory mirror alive, but only publish files verified for this opening.
  const current = resolution?.request.notesPath === notesPath ? resolution : undefined
  const isCheckingPath = !request || current?.request !== request
  const resolvedNotesPath = current?.path
  const pathError = current?.error
  const { root, isLoading, error, version, refresh } = useDirectoryTree(resolvedNotesPath, NOTES_TREE_OPTIONS)
  const selectedFilePaths = useMemo<Set<string | undefined>>(
    () => new Set(state.files.map((file) => file.path)),
    [state.files]
  )

  const noteFiles = useMemo(() => {
    // The directory mirror mutates root in place; reading version keeps this projection synced.
    void version
    if (!root || !resolvedNotesPath) return []
    return flattenTreeToFiles(projectNotesTree(root, resolvedNotesPath))
  }, [resolvedNotesPath, root, version])
  const manageNotesAction = useMemo<ComposerToolFooterAction>(() => {
    const label = t('chat.input.note_reference.manage')
    return {
      id: 'note-reference:manage',
      panelSymbol: ComposerPanelSymbol.Notes,
      order: 10,
      label,
      ariaLabel: label,
      tooltip: label,
      icon: <Settings2 />,
      action: () => openRoute('/app/notes')
    }
  }, [t])

  const loadingItems = useMemo<QuickPanelListItem[]>(
    () => [
      {
        id: 'note-reference:loading',
        label: t('chat.input.note_reference.loading'),
        icon: <NotebookPen />,
        disabled: true
      }
    ],
    [t]
  )
  const panelItems = useMemo<QuickPanelListItem[]>(() => {
    if (isCheckingPath || isLoading) return loadingItems

    if (pathError || error) {
      return [
        {
          id: 'note-reference:error',
          label: t('chat.input.note_reference.load_failed'),
          icon: <NotebookPen />,
          disabled: true
        }
      ]
    }

    if (noteFiles.length === 0) {
      return [
        {
          id: 'note-reference:empty',
          label: t('chat.input.note_reference.empty'),
          icon: <NotebookPen />,
          disabled: true
        }
      ]
    }

    return noteFiles.map((note) => {
      const isSelected = selectedFilePaths.has(note.externalPath)

      return {
        id: `note-reference:${note.externalPath}`,
        label: note.name,
        description: note.treePath,
        filterText: `${note.name} ${note.treePath}`,
        icon: <NotebookPen />,
        suffix: t('chat.input.note_reference.title'),
        isSelected,
        disabled: isSelected,
        action: () => {
          actions.setFiles?.((files) => {
            if (files.some((file) => file.path === note.externalPath)) return files
            return [...files, noteToComposerAttachment(note)]
          })
        }
      }
    })
  }, [actions, error, isCheckingPath, isLoading, loadingItems, noteFiles, pathError, selectedFilePaths, t])

  useEffect(() => {
    if (isOpen) updateList(panelItems)
  }, [isOpen, panelItems, updateList])

  const retryFailedTree = useEffectEvent((path: string) => {
    if (error && path === resolvedNotesPath) {
      // The directory session publishes refresh errors to the same error row.
      void refresh().catch(() => {})
    }
  })

  useEffect(() => {
    if (!request) return
    // The configured directory may recover between opening the root and selecting Notes.
    // Recheck on each entry without disposing a healthy mirror for the same path.
    let isCancelled = false
    void resolveNotesPath(request.notesPath)
      .then(({ path }) => {
        if (isCancelled) return
        retryFailedTree(path)
        setResolution({ request, path })
      })
      .catch((cause) => {
        if (!isCancelled) setResolution({ request, error: cause instanceof Error ? cause : new Error(String(cause)) })
      })
    return () => {
      isCancelled = true
    }
  }, [request])

  const openNoteReferencePanel = useCallback<NonNullable<ComposerToolLauncher['action']>>(
    ({ inputAdapter, parentPanel, queryAnchor, quickPanel, triggerInfo }) => {
      quickPanel.open({
        title: t('chat.input.note_reference.title'),
        list: loadingItems,
        symbol: ComposerPanelSymbol.Notes,
        parentPanel,
        ...prepareComposerQuickPanelSearch({ inputAdapter, queryAnchor, triggerInfo })
      })
    },
    [loadingItems, t]
  )

  useEffect(() => {
    return launcher.registerLaunchers(
      [
        {
          id: NOTE_REFERENCE_LAUNCHER_ID,
          kind: 'panel',
          sources: ['root-panel'],
          order: 60,
          label: t('chat.input.note_reference.title'),
          description: t('chat.input.note_reference.description'),
          icon: <NotebookPen />,
          panelSymbol: ComposerPanelSymbol.Notes,
          rootSearchItems: panelItems,
          action: openNoteReferencePanel
        }
      ],
      [manageNotesAction]
    )
  }, [launcher, manageNotesAction, openNoteReferencePanel, panelItems, t])

  return null
}

const noteReferenceTool = defineTool({
  key: NOTE_REFERENCE_LAUNCHER_ID,
  label: (t) => t('chat.input.note_reference.title'),
  visibleInScopes: [TopicType.Chat, TopicType.Session],
  dependencies: {
    state: ['files'] as const,
    actions: ['setFiles'] as const
  },
  composer: {
    runtime: ({ context }) => <NoteReferenceComposerRuntime context={context} />
  }
})

export default noteReferenceTool
