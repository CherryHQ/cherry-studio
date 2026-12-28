import { Edit3, FilePlus, FileSearch, Folder, FolderOpen, Sparkles, Star, StarOff, UploadIcon } from 'lucide-react'
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'

import { useMultiplePreferences } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import type { MenuAction } from '@renderer/components/command'
import DeleteIcon from '@renderer/components/icons/DeleteIcon'
import { useReadNoteForExport } from '@renderer/hooks/useNote'
import { ipcApi } from '@renderer/ipc'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { NotesTreeNode, RenameNote } from '@renderer/types/note'

const logger = loggerService.withContext('UseNotesMenu')

interface UseNotesMenuProps {
  renamingNodeIds: Set<string>
  onCreateNote: (name: string, targetFolderId?: string) => void
  onCreateFolder: (name: string, targetFolderId?: string) => void
  onRenameNode: RenameNote
  onToggleStar: (nodeId: string) => void
  onDeleteNode: (nodeId: string) => void
  onSelectNode: (node: NotesTreeNode) => void
  handleStartEdit: (node: NotesTreeNode) => void
  handleAutoRename: (node: NotesTreeNode) => void
  activeNode?: NotesTreeNode | null
}

export const useNotesMenu = ({
  renamingNodeIds,
  onCreateNote,
  onCreateFolder,
  onToggleStar,
  onDeleteNode,
  onSelectNode,
  handleStartEdit,
  handleAutoRename,
  activeNode
}: UseNotesMenuProps) => {
  const { t } = useTranslation()
  const readNote = useReadNoteForExport()
  const [exportMenuOptions] = useMultiplePreferences({
    docx: 'data.export.menus.docx',
    image: 'data.export.menus.image',
    joplin: 'data.export.menus.joplin',
    markdown: 'data.export.menus.markdown',
    notion: 'data.export.menus.notion',
    obsidian: 'data.export.menus.obsidian',
    siyuan: 'data.export.menus.siyuan',
    yuque: 'data.export.menus.yuque'
  })

  const handleExportKnowledge = useCallback(
    async (note: NotesTreeNode) => {
      try {
        const { default: SaveToKnowledgePopup } = await import('@renderer/components/SaveToKnowledgePopup')
        const result = await SaveToKnowledgePopup.showForNote(note)

        if (result?.success) {
          toast.success(t('notes.export_success', { count: result.savedCount }))
        }
      } catch (error) {
        toast.error(t('notes.export_failed'))
        logger.error(`Failed to export note to knowledge base: ${error}`)
      }
    },
    [t]
  )

  const handleImageAction = useCallback(
    async (node: NotesTreeNode, platform: 'copyImage' | 'exportImage') => {
      try {
        const exportServicePromise = import('@renderer/services/ExportService')
        let selectionReady = Promise.resolve()

        if (activeNode?.id !== node.id) {
          onSelectNode(node)
          selectionReady = new Promise((resolve) => setTimeout(resolve, 500))
        }

        const [{ exportNote }] = await Promise.all([exportServicePromise, selectionReady])
        await exportNote({ node, platform })
      } catch (error) {
        logger.error(`Failed to ${platform === 'copyImage' ? 'copy' : 'export'} as image:`, error as Error)
        toast.error(t('common.copy_failed'))
      }
    },
    [activeNode, onSelectNode, t]
  )

  const runExport = useCallback(
    async (fn: () => Promise<unknown>) => {
      try {
        await fn()
      } catch (error) {
        logger.error('note export failed', error as Error)
        toast.error(t('notes.export_failed'))
      }
    },
    [t]
  )

  const handleObsidianExport = useCallback(
    async (node: NotesTreeNode) => {
      const [content, { default: ObsidianExportPopup }] = await Promise.all([
        readNote(node.externalPath),
        import('@renderer/components/ObsidianExportPopup')
      ])
      await ObsidianExportPopup.show({ title: node.name, processingMethod: '1', rawContent: content })
    },
    [readNote]
  )

  const handleDeleteNodeWrapper = useCallback(
    async (node: NotesTreeNode) => {
      const confirmText =
        node.type === 'folder'
          ? t('notes.delete_folder_confirm', { name: node.name })
          : t('notes.delete_note_confirm', { name: node.name })

      const confirmed = await popup.confirm({
        title: t('notes.delete'),
        content: confirmText,
        centered: true,
        okButtonProps: { danger: true }
      })
      if (!confirmed) return

      onDeleteNode(node.id)
    },
    [onDeleteNode, t]
  )

  const getMenuItems = useCallback(
    (node: NotesTreeNode): MenuAction[] => {
      const isFolder = node.type === 'folder'
      const items: MenuAction[] = []

      if (!isFolder) {
        items.push({
          type: 'command',
          id: 'notes.auto-rename',
          label: t('notes.auto_rename.label'),
          icon: <Sparkles size={14} />,
          enabled: !renamingNodeIds.has(node.id),
          run: () => handleAutoRename(node)
        })
      }

      if (isFolder) {
        items.push(
          {
            type: 'command',
            id: 'notes.new-note',
            label: t('notes.new_note'),
            icon: <FilePlus size={14} />,
            run: () => onCreateNote(t('notes.untitled_note'), node.id)
          },
          {
            type: 'command',
            id: 'notes.new-folder',
            label: t('notes.new_folder'),
            icon: <Folder size={14} />,
            run: () => onCreateFolder(t('notes.untitled_folder'), node.id)
          },
          { type: 'separator' }
        )
      }

      items.push(
        {
          type: 'command',
          id: 'notes.rename',
          label: t('notes.rename'),
          icon: <Edit3 size={14} />,
          run: () => {
            window.requestAnimationFrame(() => handleStartEdit(node))
          }
        },
        {
          type: 'command',
          id: 'notes.open-outside',
          label: t('notes.open_outside'),
          icon: <FolderOpen size={14} />,
          run: () => void ipcApi.request('system.shell.open_path', node.externalPath)
        }
      )

      if (!isFolder) {
        items.push(
          {
            type: 'command',
            id: 'notes.toggle-star',
            label: node.isStarred ? t('notes.unstar') : t('notes.star'),
            icon: node.isStarred ? <StarOff size={14} /> : <Star size={14} />,
            run: () => onToggleStar(node.id)
          },
          {
            type: 'command',
            id: 'notes.export-knowledge',
            label: t('notes.export_knowledge'),
            icon: <FileSearch size={14} />,
            run: () => void handleExportKnowledge(node)
          }
        )

        const exportChildren: MenuAction[] = []
        const addExport = (
          id: string,
          label: string,
          platform: 'markdown' | 'docx' | 'notion' | 'yuque' | 'joplin' | 'siyuan'
        ) =>
          exportChildren.push({
            type: 'command',
            id,
            label,
            run: () =>
              void runExport(async () => {
                const { exportNote } = await import('@renderer/services/ExportService')
                return exportNote({ node, platform, content: await readNote(node.externalPath) })
              })
          })
        if (exportMenuOptions.image) {
          exportChildren.push(
            {
              type: 'command',
              id: 'notes.export.copy-image',
              label: t('chat.topics.copy.image'),
              run: () => handleImageAction(node, 'copyImage')
            },
            {
              type: 'command',
              id: 'notes.export.image',
              label: t('chat.topics.export.image'),
              run: () => handleImageAction(node, 'exportImage')
            }
          )
        }
        if (exportMenuOptions.markdown) addExport('notes.export.markdown', t('chat.topics.export.md.label'), 'markdown')
        if (exportMenuOptions.docx) addExport('notes.export.docx', t('chat.topics.export.word'), 'docx')
        if (exportMenuOptions.notion) addExport('notes.export.notion', t('chat.topics.export.notion'), 'notion')
        if (exportMenuOptions.yuque) addExport('notes.export.yuque', t('chat.topics.export.yuque'), 'yuque')
        if (exportMenuOptions.obsidian) {
          exportChildren.push({
            type: 'command',
            id: 'notes.export.obsidian',
            label: t('chat.topics.export.obsidian'),
            run: () => void runExport(() => handleObsidianExport(node))
          })
        }
        if (exportMenuOptions.joplin) addExport('notes.export.joplin', t('chat.topics.export.joplin'), 'joplin')
        if (exportMenuOptions.siyuan) addExport('notes.export.siyuan', t('chat.topics.export.siyuan'), 'siyuan')

        if (exportChildren.length > 0) {
          items.push({
            type: 'submenu',
            id: 'notes.export',
            label: t('chat.topics.export.title'),
            icon: <UploadIcon size={14} />,
            children: exportChildren
          })
        }
      }

      items.push(
        { type: 'separator' },
        {
          type: 'command',
          id: 'notes.delete',
          label: t('notes.delete'),
          destructive: true,
          icon: <DeleteIcon size={14} className="lucide-custom" />,
          run: () => handleDeleteNodeWrapper(node)
        }
      )

      return items
    },
    [
      t,
      handleStartEdit,
      onToggleStar,
      handleExportKnowledge,
      handleImageAction,
      handleObsidianExport,
      handleDeleteNodeWrapper,
      renamingNodeIds,
      handleAutoRename,
      exportMenuOptions,
      onCreateNote,
      onCreateFolder,
      readNote,
      runExport
    ]
  )

  return { getMenuItems }
}
