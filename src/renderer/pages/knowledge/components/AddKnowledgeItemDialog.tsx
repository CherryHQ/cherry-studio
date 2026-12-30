import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { Dialog, DialogContent } from '@cherrystudio/ui'
import { useExitPresence } from '@renderer/hooks/useExitPresence'
import { useAddKnowledgeItems } from '@renderer/hooks/useKnowledgeItems'
import { useReadNoteForExport } from '@renderer/hooks/useNote'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { getFileExtension } from '@renderer/utils/file'
import {
  type KnowledgeFileItemData,
  resolveFileEntryDataFromFile,
  resolveKnowledgeFileBatch,
  resolveKnowledgeFileMetadataEntryData,
  selectKnowledgeFileBatchOutcome
} from '@renderer/utils/knowledgeFileEntry'
import type { KnowledgeAddItemConflict, KnowledgeAddItemInput, KnowledgeItemType } from '@shared/data/types/knowledge'
import { knowledgeSupportedFileExts } from '@shared/utils/file'

import { useKnowledgePage } from '../KnowledgePageProvider'
import { type KnowledgeUrlEntry, parseKnowledgeUrls } from '../utils/parseKnowledgeUrls'
import AddKnowledgeItemDialogFooter from './addKnowledgeItemDialog/AddKnowledgeItemDialogFooter'
import AddKnowledgeItemDialogHeader from './addKnowledgeItemDialog/AddKnowledgeItemDialogHeader'
import AddKnowledgeItemDialogSourceTabs from './addKnowledgeItemDialog/AddKnowledgeItemDialogSourceTabs'
import { DEFAULT_SOURCE_TYPE } from './addKnowledgeItemDialog/constants'
import KnowledgeAddConflictDialog from './addKnowledgeItemDialog/KnowledgeAddConflictDialog'
import type { NoteDraft, NoteItem, NoteSourceMode } from './addKnowledgeItemDialog/types'

type ConflictResolution = 'rename' | 'replace'

interface SubmitContext {
  onOpenChange: (open: boolean) => void
  submitKnowledgeItems: ReturnType<typeof useAddKnowledgeItems>['submit']
}

interface PendingConflictState {
  items: KnowledgeAddItemInput[]
  conflicts: KnowledgeAddItemConflict[]
  invalid?: KnowledgeUrlEntry[]
  submitContext: SubmitContext
}

interface AddKnowledgeItemDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

// `file` and `directory` skip the in-dialog panel entirely: clicking the menu item opens the OS
// picker directly and submits the selection. Only `note` / `url` still render the dialog panel.
const isDirectPickSource = (source: KnowledgeItemType) => source === 'file' || source === 'directory'

const knowledgeSupportedFileExtSet = new Set<string>(knowledgeSupportedFileExts)
// Electron's open-dialog `filters` want bare extensions (no leading dot); the set above keeps the
// dots for the post-pick safety filter.
const knowledgeFilePickerExtensions = knowledgeSupportedFileExts.map((ext) => ext.replace(/^\./, ''))

const isSupportedKnowledgeFile = (fileName: string) => knowledgeSupportedFileExtSet.has(getFileExtension(fileName))

const describeFileMetadata = (file: { origin_name?: string; name?: string }) => file.origin_name || file.name

interface AddKnowledgeItemDialogActionsDeps {
  activeSource: KnowledgeItemType
  canSubmit: boolean
  directPick: boolean
  isResolvingSubmit: boolean
  noteDraft: NoteDraft
  noteMode: NoteSourceMode
  onOpenChange: (open: boolean) => void
  parsedUrls: ReturnType<typeof parseKnowledgeUrls>
  pendingAddDirectoryPaths: ReturnType<typeof useKnowledgePage>['pendingAddDirectoryPaths']
  pendingAddFiles: ReturnType<typeof useKnowledgePage>['pendingAddFiles']
  pendingConflict: PendingConflictState | null
  readNote: ReturnType<typeof useReadNoteForExport>
  selectedNotes: NoteItem[]
  sessionRef: RefObject<number>
  setIsResolvingSubmit: Dispatch<SetStateAction<boolean>>
  setNoteDraft: Dispatch<SetStateAction<NoteDraft>>
  setNoteMode: Dispatch<SetStateAction<NoteSourceMode>>
  setPendingConflict: Dispatch<SetStateAction<PendingConflictState | null>>
  setPendingResolution: Dispatch<SetStateAction<ConflictResolution | null>>
  setSelectedNotes: Dispatch<SetStateAction<NoteItem[]>>
  setSubmitErrorMessage: Dispatch<SetStateAction<string>>
  setUrlAcceptedCount: Dispatch<SetStateAction<number | null>>
  setUrlValue: Dispatch<SetStateAction<string>>
  submitKnowledgeItems: ReturnType<typeof useAddKnowledgeItems>['submit']
  t: (key: string, options?: Record<string, unknown>) => string
}

function createAddKnowledgeItemDialogActions(depsRef: { current: AddKnowledgeItemDialogActionsDeps }) {
  const handleOpenChange = (nextOpen: boolean) => {
    depsRef.current.onOpenChange(nextOpen)
  }

  const handleNoteToggle = (note: NoteItem) => {
    const { setSelectedNotes, setSubmitErrorMessage } = depsRef.current
    setSubmitErrorMessage('')
    setSelectedNotes((currentNotes) =>
      currentNotes.some((selected) => selected.externalPath === note.externalPath)
        ? currentNotes.filter((selected) => selected.externalPath !== note.externalPath)
        : [...currentNotes, note]
    )
  }

  const handleNoteSelectionChange = (notes: NoteItem[]) => {
    const { setSelectedNotes, setSubmitErrorMessage } = depsRef.current
    setSubmitErrorMessage('')
    setSelectedNotes(notes)
  }

  const handleNoteModeChange = (mode: NoteSourceMode) => {
    const { setNoteMode, setSubmitErrorMessage } = depsRef.current
    setSubmitErrorMessage('')
    setNoteMode(mode)
  }

  // Title and content update independently so neither handler closes over the draft;
  // see the note on NoteCreateContent's props.
  const handleNoteDraftTitleChange = (title: string) => {
    const { setNoteDraft, setSubmitErrorMessage } = depsRef.current
    setSubmitErrorMessage('')
    setNoteDraft((current) => ({ ...current, title }))
  }

  const handleNoteDraftContentChange = (content: string) => {
    const { setNoteDraft, setSubmitErrorMessage } = depsRef.current
    setSubmitErrorMessage('')
    setNoteDraft((current) => ({ ...current, content }))
  }

  const buildPanelSubmitItems = async (): Promise<KnowledgeAddItemInput[]> => {
    const { activeSource, noteDraft, noteMode, parsedUrls, readNote, selectedNotes } = depsRef.current
    if (activeSource === 'url') {
      return parsedUrls.valid.map(({ value }) => ({ type: 'url' as const, data: { source: value, url: value } }))
    }

    if (activeSource === 'note') {
      if (noteMode === 'create') {
        return [{ type: 'note' as const, data: { source: noteDraft.title.trim(), content: noteDraft.content } }]
      }

      return Promise.all(
        selectedNotes.map(async (note) => {
          // Name the note in the failure so a read error (e.g. it was moved or
          // deleted while the dialog was open) points at the specific source.
          const content = await readNote(note.externalPath).catch((cause) => {
            throw new Error(`${note.name}: ${cause instanceof Error ? cause.message : String(cause)}`)
          })
          return { type: 'note' as const, data: { source: note.name, content } }
        })
      )
    }

    return []
  }

  const submitWithStrategy = async (
    items: KnowledgeAddItemInput[],
    conflictStrategy: 'detect' | ConflictResolution,
    submitContext: SubmitContext,
    invalid?: KnowledgeUrlEntry[],
    session?: number
  ) => {
    const { sessionRef, setPendingConflict, setUrlAcceptedCount, setUrlValue } = depsRef.current
    const result = await submitContext.submitKnowledgeItems(items, conflictStrategy)
    if (session !== undefined && session !== sessionRef.current) {
      return
    }
    if (result.status === 'conflicts') {
      setPendingConflict({ items, invalid, conflicts: result.conflicts, submitContext })
      return
    }
    if (invalid?.length) {
      setPendingConflict(null)
      setUrlValue(invalid.map(({ value }) => value).join('\n'))
      setUrlAcceptedCount(items.length)
      return
    }
    submitContext.onOpenChange(false)
  }

  const handleSubmit = () => {
    const {
      activeSource,
      canSubmit,
      isResolvingSubmit,
      onOpenChange,
      parsedUrls,
      pendingConflict,
      sessionRef,
      setIsResolvingSubmit,
      setSubmitErrorMessage,
      setUrlAcceptedCount,
      submitKnowledgeItems,
      t
    } = depsRef.current
    if (!canSubmit || isResolvingSubmit || pendingConflict) {
      return
    }

    const submitContext: SubmitContext = { onOpenChange, submitKnowledgeItems }
    const session = activeSource === 'url' ? sessionRef.current : undefined
    setSubmitErrorMessage('')
    setIsResolvingSubmit(true)

    const invalid = activeSource === 'url' ? parsedUrls.invalid : undefined
    setUrlAcceptedCount(null)
    void buildPanelSubmitItems()
      .then((items) => submitWithStrategy(items, 'detect', submitContext, invalid, session))
      .catch((error) => {
        if (session !== undefined && session !== sessionRef.current) {
          return
        }
        setSubmitErrorMessage(formatErrorMessageWithPrefix(error, t('knowledge.data_source.add_dialog.submit.error')))
      })
      .finally(() => {
        if (session === undefined || session === sessionRef.current) {
          setIsResolvingSubmit(false)
        }
      })
  }

  const collectResolvedFileInputs = async <T,>(
    files: T[],
    resolveItem: (item: T) => Promise<KnowledgeFileItemData>,
    describeItem: (item: T) => string | undefined,
    t: AddKnowledgeItemDialogActionsDeps['t']
  ): Promise<KnowledgeAddItemInput[]> => {
    const fileBatch = await resolveKnowledgeFileBatch(files, resolveItem, describeItem)
    const fileOutcome = selectKnowledgeFileBatchOutcome(fileBatch)
    if (fileOutcome.fatal !== undefined) {
      throw fileOutcome.fatal
    }
    if (fileOutcome.skipped.length > 0) {
      toast.warning(t('chat.save.knowledge.error.file_partial_failed', { count: fileOutcome.skipped.length }))
    }
    return fileOutcome.resolved.map((data) => ({ type: 'file' as const, data }))
  }

  // Collect file inputs from the OS picker (or page-level pending files, if any) and submit.
  // Returns null when the user cancels the picker so the caller can close the flow.
  const collectFileInputs = async (
    pendingAddFiles: AddKnowledgeItemDialogActionsDeps['pendingAddFiles'],
    t: AddKnowledgeItemDialogActionsDeps['t']
  ): Promise<KnowledgeAddItemInput[] | null> => {
    if (pendingAddFiles?.length) {
      const supportedFiles = pendingAddFiles.filter((file) => isSupportedKnowledgeFile(file.name))
      const skippedCount = pendingAddFiles.length - supportedFiles.length
      if (skippedCount > 0) {
        toast.warning(t('knowledge.data_source.add_dialog.unsupported_files_skipped', { count: skippedCount }))
      }
      return collectResolvedFileInputs(supportedFiles, resolveFileEntryDataFromFile, (file) => file.name, t)
    }

    const selected = await window.api.file.select({
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Knowledge', extensions: knowledgeFilePickerExtensions }]
    })

    if (!selected) {
      return null
    }

    const supportedFiles = selected.filter((file) => isSupportedKnowledgeFile(file.origin_name || file.name))
    const skippedCount = selected.length - supportedFiles.length
    if (skippedCount > 0) {
      toast.warning(t('knowledge.data_source.add_dialog.unsupported_files_skipped', { count: skippedCount }))
    }
    return collectResolvedFileInputs(supportedFiles, resolveKnowledgeFileMetadataEntryData, describeFileMetadata, t)
  }

  const collectDirectoryInputs = async (): Promise<KnowledgeAddItemInput[] | null> => {
    const directoryPath = await ipcApi.request('file.select_folder', {})

    if (!directoryPath) {
      return null
    }

    return [{ type: 'directory' as const, data: { source: directoryPath } }]
  }

  const runDirectPick = async () => {
    const {
      activeSource,
      onOpenChange,
      pendingAddDirectoryPaths,
      pendingAddFiles,
      setIsResolvingSubmit,
      submitKnowledgeItems,
      t
    } = depsRef.current
    const submitContext: SubmitContext = { onOpenChange, submitKnowledgeItems }
    setIsResolvingSubmit(true)
    try {
      let items: KnowledgeAddItemInput[] | null
      if (pendingAddDirectoryPaths?.length) {
        const fileInputs = pendingAddFiles?.length ? await collectFileInputs(pendingAddFiles, t) : []
        items = [
          ...(fileInputs ?? []),
          ...pendingAddDirectoryPaths.map((source) => ({ type: 'directory' as const, data: { source } }))
        ]
      } else {
        items = activeSource === 'file' ? await collectFileInputs(pendingAddFiles, t) : await collectDirectoryInputs()
      }
      // Picker cancelled or nothing selectable — close the (panel-less) flow.
      if (!items || items.length === 0) {
        onOpenChange(false)
        return
      }
      await submitWithStrategy(items, 'detect', submitContext)
    } catch (error) {
      toast.error(formatErrorMessageWithPrefix(error, t('knowledge.data_source.add_dialog.submit.error')))
      onOpenChange(false)
    } finally {
      setIsResolvingSubmit(false)
    }
  }

  const handleConflictResolve = (resolution: ConflictResolution) => {
    const {
      activeSource,
      directPick,
      pendingConflict,
      sessionRef,
      setPendingConflict,
      setPendingResolution,
      setSubmitErrorMessage,
      t
    } = depsRef.current
    if (!pendingConflict) {
      return
    }

    const { submitContext } = pendingConflict
    const session = activeSource === 'url' ? sessionRef.current : undefined
    setPendingResolution(resolution)
    void submitWithStrategy(pendingConflict.items, resolution, submitContext, pendingConflict.invalid, session)
      .catch((error) => {
        if (session !== undefined && session !== sessionRef.current) {
          return
        }
        setPendingConflict(null)
        const message = formatErrorMessageWithPrefix(error, t('knowledge.data_source.add_dialog.submit.error'))
        // Direct-pick sources have no panel to fall back to, so report inline (toast) and close.
        if (directPick) {
          toast.error(message)
          submitContext.onOpenChange(false)
        } else {
          setSubmitErrorMessage(message)
        }
      })
      .finally(() => {
        if (session === undefined || session === sessionRef.current) {
          setPendingResolution(null)
        }
      })
  }

  const handleConflictCancel = () => {
    const { directPick, setPendingConflict } = depsRef.current
    setPendingConflict(null)
    // No panel exists behind a direct-pick conflict, so cancelling ends the whole flow.
    if (directPick) {
      handleOpenChange(false)
    }
  }

  return {
    handleOpenChange,
    handleNoteToggle,
    handleNoteSelectionChange,
    handleNoteModeChange,
    handleNoteDraftTitleChange,
    handleNoteDraftContentChange,
    handleSubmit,
    runDirectPick,
    handleConflictResolve,
    handleConflictCancel
  }
}

const AddKnowledgeItemDialog = ({ open, onOpenChange }: AddKnowledgeItemDialogProps) => {
  const { t } = useTranslation()
  const readNote = useReadNoteForExport()
  const { selectedBaseId, pendingAddSource, pendingAddFiles, pendingAddDirectoryPaths } = useKnowledgePage()
  const source = useExitPresence(open ? (pendingAddSource ?? DEFAULT_SOURCE_TYPE) : null)
  const activeSource = source.value ?? DEFAULT_SOURCE_TYPE
  const directPick = isDirectPickSource(activeSource)

  const [noteMode, setNoteMode] = useState<NoteSourceMode>('import')
  const [selectedNotes, setSelectedNotes] = useState<NoteItem[]>([])
  const [noteDraft, setNoteDraft] = useState<NoteDraft>({ title: '', content: '' })
  const [urlValue, setUrlValue] = useState('')
  const parsedUrls = useMemo(() => parseKnowledgeUrls(urlValue), [urlValue])
  const [urlAcceptedCount, setUrlAcceptedCount] = useState<number | null>(null)
  const [submitErrorMessage, setSubmitErrorMessage] = useState('')
  const [isResolvingSubmit, setIsResolvingSubmit] = useState(false)
  const [pendingConflict, setPendingConflict] = useState<PendingConflictState | null>(null)
  const conflict = useExitPresence(open ? pendingConflict : null)
  const [pendingResolution, setPendingResolution] = useState<ConflictResolution | null>(null)
  const { submit: submitKnowledgeItems, isSubmitting: isSubmittingItems } = useAddKnowledgeItems(selectedBaseId)
  const sessionRef = useRef(0)

  useEffect(() => {
    sessionRef.current += 1
    if (open && pendingAddSource === 'url') {
      setIsResolvingSubmit(false)
    }
  }, [open, pendingAddSource])

  const isSubmitting = isResolvingSubmit || isSubmittingItems

  const canSubmit = useMemo(() => {
    if (!selectedBaseId || isSubmitting) {
      return false
    }

    switch (activeSource) {
      case 'url':
        return parsedUrls.valid.length > 0
      case 'note':
        // A drafted note needs both halves: the title becomes the item's `source`
        // (schema-required, non-empty) and empty content indexes to nothing.
        return noteMode === 'create'
          ? noteDraft.title.trim().length > 0 && noteDraft.content.trim().length > 0
          : selectedNotes.length > 0
      default:
        return false
    }
  }, [
    activeSource,
    noteDraft.content,
    noteDraft.title,
    noteMode,
    selectedBaseId,
    selectedNotes.length,
    parsedUrls.valid.length,
    isSubmitting
  ])

  const [depsRef] = useState<{ current: AddKnowledgeItemDialogActionsDeps }>(() => ({
    current: {
      activeSource,
      canSubmit,
      directPick,
      isResolvingSubmit,
      noteDraft,
      noteMode,
      onOpenChange,
      parsedUrls,
      pendingAddDirectoryPaths,
      pendingAddFiles,
      pendingConflict,
      readNote,
      selectedNotes,
      sessionRef,
      setIsResolvingSubmit,
      setNoteDraft,
      setNoteMode,
      setPendingConflict,
      setPendingResolution,
      setSelectedNotes,
      setSubmitErrorMessage,
      setUrlAcceptedCount,
      setUrlValue,
      submitKnowledgeItems,
      t
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      activeSource,
      canSubmit,
      directPick,
      isResolvingSubmit,
      noteDraft,
      noteMode,
      onOpenChange,
      parsedUrls,
      pendingAddDirectoryPaths,
      pendingAddFiles,
      pendingConflict,
      readNote,
      selectedNotes,
      sessionRef,
      setIsResolvingSubmit,
      setNoteDraft,
      setNoteMode,
      setPendingConflict,
      setPendingResolution,
      setSelectedNotes,
      setSubmitErrorMessage,
      setUrlAcceptedCount,
      setUrlValue,
      submitKnowledgeItems,
      t
    }
  }, [
    activeSource,
    canSubmit,
    depsRef,
    directPick,
    isResolvingSubmit,
    noteDraft,
    noteMode,
    onOpenChange,
    parsedUrls,
    pendingAddDirectoryPaths,
    pendingAddFiles,
    pendingConflict,
    readNote,
    selectedNotes,
    submitKnowledgeItems,
    t
  ])
  const [actions] = useState(() => createAddKnowledgeItemDialogActions(depsRef))

  // For file/directory sources the menu click should feel like "open the OS picker": fire it once
  // on mount, then submit. A ref guards against the effect running twice (StrictMode / re-renders).
  const directPickStartedRef = useRef(false)
  useEffect(() => {
    setUrlAcceptedCount(null)
    if (!open) {
      setPendingConflict(null)
      directPickStartedRef.current = false
      return
    }
    setNoteMode('import')
    setSelectedNotes([])
    setNoteDraft({ title: '', content: '' })
    setUrlValue('')
    setSubmitErrorMessage('')
    setPendingConflict(null)
    setPendingResolution(null)
  }, [open])

  useEffect(() => {
    if (!open || !directPick || directPickStartedRef.current) {
      return
    }
    directPickStartedRef.current = true
    void actions.runDirectPick()
  }, [actions, directPick, open])

  return (
    <>
      {directPick ? null : (
        <Dialog open={open} onOpenChange={actions.handleOpenChange}>
          <DialogContent closeOnOverlayClick={false} size="lg" className="flex max-h-[70vh] flex-col overflow-hidden">
            <AddKnowledgeItemDialogHeader title={t('knowledge.data_source.add_dialog.title')} />
            {/* The cancelled 3px top and left padding keeps control halos inside the body's overflow clip. */}
            <div className="-mt-[3px] -ml-[3px] flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden pt-[3px] pr-1 pl-[3px]">
              {activeSource === 'url' && urlAcceptedCount !== null ? (
                <p role="status" className="mb-2 shrink-0 text-xs text-muted-foreground">
                  {t('knowledge.data_source.add_dialog.url.partial_success', {
                    accepted: urlAcceptedCount,
                    invalid: parsedUrls.invalid.length
                  })}
                </p>
              ) : null}
              <AddKnowledgeItemDialogSourceTabs
                activeSource={activeSource}
                noteMode={noteMode}
                selectedNotes={selectedNotes}
                noteDraft={noteDraft}
                urlValue={urlValue}
                urlValid={parsedUrls.valid}
                urlErrors={parsedUrls.invalid}
                disabled={isSubmitting || pendingConflict !== null}
                onNoteModeChange={actions.handleNoteModeChange}
                onNoteToggle={actions.handleNoteToggle}
                onNoteSelectionChange={actions.handleNoteSelectionChange}
                onNoteDraftTitleChange={actions.handleNoteDraftTitleChange}
                onNoteDraftContentChange={actions.handleNoteDraftContentChange}
                onUrlValueChange={(value) => {
                  setSubmitErrorMessage('')
                  setUrlAcceptedCount(null)
                  setUrlValue(value)
                }}
              />
            </div>
            <AddKnowledgeItemDialogFooter
              activeSource={activeSource}
              canSubmit={canSubmit}
              errorMessage={submitErrorMessage}
              isSubmitting={isSubmitting}
              validUrlCount={parsedUrls.valid.length}
              // A draft submits exactly one note, and picks made before switching modes
              // are not part of it — report nothing so the footer stays quiet.
              selectedNoteCount={noteMode === 'create' ? 0 : selectedNotes.length}
              onSubmit={actions.handleSubmit}
            />
          </DialogContent>
        </Dialog>
      )}
      <KnowledgeAddConflictDialog
        open={open && pendingConflict !== null}
        conflicts={conflict.value?.conflicts ?? []}
        pendingResolution={pendingResolution}
        onResolve={actions.handleConflictResolve}
        onCancel={actions.handleConflictCancel}
      />
    </>
  )
}

export default AddKnowledgeItemDialog
