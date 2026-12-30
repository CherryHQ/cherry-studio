import {
  createContext,
  type Dispatch,
  type PropsWithChildren,
  type RefObject,
  type SetStateAction,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import {
  useCreateKnowledgeBase,
  useDeleteKnowledgeBase,
  useKnowledgeBases,
  useRestoreKnowledgeBase,
  useUpdateKnowledgeBase
} from '@renderer/hooks/useKnowledgeBase'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import type { KnowledgeBaseListItem } from '@shared/data/api/schemas/knowledges'
import type { Group } from '@shared/data/types/group'
import type { KnowledgeBase, KnowledgeItemType } from '@shared/data/types/knowledge'
import type { AbsoluteFilePath } from '@shared/types/file'

import {
  useCreateKnowledgeGroup,
  useDeleteKnowledgeGroup,
  useKnowledgeGroups,
  useUpdateKnowledgeGroup
} from './hooks/useKnowledgeGroups'
import type { KnowledgeRestoreBaseInitialValues } from './panels/ragConfig/RagConfigPanel'
import type { KnowledgeFilePreviewTarget, KnowledgeTabKey } from './types'

type EditableKnowledgeGroup = Pick<Group, 'id' | 'name'>
type EditableKnowledgeBase = Pick<KnowledgeBase, 'id' | 'name'>
type CreateKnowledgeBase = ReturnType<typeof useCreateKnowledgeBase>['createBase']
type RestoreKnowledgeBase = ReturnType<typeof useRestoreKnowledgeBase>['restoreBase']

interface KnowledgePageContextValue {
  bases: KnowledgeBaseListItem[]
  groups: Group[]
  isLoading: boolean
  selectedBase: KnowledgeBase | undefined
  selectedBaseId: string
  selectedItemId: string | null
  /** Which detail view the selected item opens into: its original content or its indexed chunks. */
  selectedItemView: 'content' | 'chunks'
  filePreview: KnowledgeFilePreviewTarget | null
  baseNavigationVersion: number
  activeTab: KnowledgeTabKey
  contentRef: RefObject<HTMLDivElement | null>
  editingBase: EditableKnowledgeBase | null
  editingGroup: EditableKnowledgeGroup | null
  restoringBase: KnowledgeBase | null
  restoreBaseInitialValues: KnowledgeRestoreBaseInitialValues | undefined
  pendingAddId: number | undefined
  pendingAddSource: KnowledgeItemType | undefined
  pendingAddFiles: File[] | undefined
  pendingAddDirectoryPaths: AbsoluteFilePath[] | undefined
  isRagConfigDrawerOpen: boolean
  isRecallTestDrawerOpen: boolean
  isCreateBaseDialogOpen: boolean
  isCreateGroupDialogOpen: boolean
  createBaseInitialGroupId: string | undefined
  isCreatingBase: boolean
  isCreatingGroup: boolean
  isUpdatingBase: boolean
  isUpdatingGroup: boolean
  isRestoringBase: boolean
  createBase: CreateKnowledgeBase
  restoreBase: RestoreKnowledgeBase
  selectBase: (baseId: string) => void
  setActiveTab: (tab: KnowledgeTabKey) => void
  openItemChunks: (itemId: string) => void
  openItemContent: (itemId: string) => void
  closeItemChunks: () => void
  openFilePreview: (target: KnowledgeFilePreviewTarget) => void
  closeFilePreview: () => void
  openAddSourceDialog: (source?: KnowledgeItemType, files?: File[], directoryPaths?: AbsoluteFilePath[]) => void
  openRagConfigDrawer: () => void
  openRecallTestDrawer: () => void
  handleRagConfigDrawerOpenChange: (open: boolean) => void
  handleRecallTestDrawerOpenChange: (open: boolean) => void
  openCreateBaseDialog: (groupId?: string) => void
  openCreateGroupDialog: (baseIdToMove?: string) => void
  openRenameBaseDialog: (base: EditableKnowledgeBase) => void
  openRenameGroupDialog: (group: EditableKnowledgeGroup) => void
  openRestoreBaseDialog: (base: KnowledgeBase, initialValues?: KnowledgeRestoreBaseInitialValues) => void
  handleAddSourceDialogOpenChange: (open: boolean) => void
  handleCreateBaseDialogOpenChange: (open: boolean) => void
  handleCreateGroupDialogOpenChange: (open: boolean) => void
  handleRenameBaseDialogOpenChange: (open: boolean) => void
  handleRenameGroupDialogOpenChange: (open: boolean) => void
  handleRestoreBaseDialogOpenChange: (open: boolean) => void
  handleCreateBaseCreated: (createdBase: { id: string }) => void
  handleRestoreBaseRestored: (restoredBase: { id: string }) => void
  submitCreateGroup: (name: string) => Promise<void>
  submitRenameBase: (name: string) => Promise<void>
  submitRenameGroup: (name: string) => Promise<void>
  moveBase: (baseId: string, groupId: string | null) => Promise<void>
  deleteBase: (baseId: string) => Promise<void>
  deleteGroup: (groupId: string) => Promise<void>
}

const KnowledgePageContext = createContext<KnowledgePageContextValue | null>(null)

interface KnowledgePageProviderProps extends PropsWithChildren {
  baseId?: string
  onBaseIdChange: (baseId?: string) => void
}

interface PendingKnowledgeAdd {
  id: number
  baseId: string
  source?: KnowledgeItemType
  files?: File[]
  directoryPaths?: AbsoluteFilePath[]
}

interface KnowledgePageActionsDeps {
  bases: KnowledgeBaseListItem[]
  createGroup: ReturnType<typeof useCreateKnowledgeGroup>['createGroup']
  deleteBase: ReturnType<typeof useDeleteKnowledgeBase>['deleteBase']
  deleteGroup: ReturnType<typeof useDeleteKnowledgeGroup>['deleteGroup']
  editingBase: EditableKnowledgeBase | null
  editingGroup: EditableKnowledgeGroup | null
  onBaseIdChange: (baseId?: string) => void
  pendingGroupMoveBaseId: string | null
  pendingSelectedBaseListRef: RefObject<KnowledgeBase[] | null>
  previewNavigationVersionRef: RefObject<number>
  selectedBaseId: string
  setActiveTab: Dispatch<SetStateAction<KnowledgeTabKey>>
  setBaseNavigationVersion: Dispatch<SetStateAction<number>>
  setCreateBaseInitialGroupId: Dispatch<SetStateAction<string | undefined>>
  setEditingBase: Dispatch<SetStateAction<EditableKnowledgeBase | null>>
  setEditingGroup: Dispatch<SetStateAction<EditableKnowledgeGroup | null>>
  setFilePreview: Dispatch<SetStateAction<KnowledgeFilePreviewTarget | null>>
  setIsCreateBaseDialogOpen: Dispatch<SetStateAction<boolean>>
  setIsCreateGroupDialogOpen: Dispatch<SetStateAction<boolean>>
  setIsRagConfigDrawerOpen: Dispatch<SetStateAction<boolean>>
  setIsRecallTestDrawerOpen: Dispatch<SetStateAction<boolean>>
  setPendingAdd: Dispatch<SetStateAction<PendingKnowledgeAdd | undefined>>
  setPendingGroupMoveBaseId: Dispatch<SetStateAction<string | null>>
  setPendingSelectedBaseId: Dispatch<SetStateAction<string | null>>
  setPreviewNavigationVersion: Dispatch<SetStateAction<number>>
  setRestoreBaseInitialValues: Dispatch<SetStateAction<KnowledgeRestoreBaseInitialValues | undefined>>
  setRestoringBase: Dispatch<SetStateAction<KnowledgeBase | null>>
  setSelectedItemId: Dispatch<SetStateAction<string | null>>
  setSelectedItemView: Dispatch<SetStateAction<'content' | 'chunks'>>
  t: (key: string) => string
  updateBase: ReturnType<typeof useUpdateKnowledgeBase>['updateBase']
  updateGroup: ReturnType<typeof useUpdateKnowledgeGroup>['updateGroup']
}

function createKnowledgePageActions(depsRef: { current: KnowledgePageActionsDeps }) {
  let nextAddId = 0

  const resetFilePreview = () => {
    const { previewNavigationVersionRef, setFilePreview, setPreviewNavigationVersion } = depsRef.current
    const nextVersion = previewNavigationVersionRef.current + 1
    previewNavigationVersionRef.current = nextVersion
    setPreviewNavigationVersion(nextVersion)
    setFilePreview(null)
  }

  const resetBaseNavigation = () => {
    resetFilePreview()
    depsRef.current.setBaseNavigationVersion((version) => version + 1)
  }

  const selectBase = (baseId: string) => {
    const { bases, onBaseIdChange, pendingSelectedBaseListRef, setPendingSelectedBaseId, setSelectedItemId } =
      depsRef.current
    resetBaseNavigation()

    if (bases.some((base) => base.id === baseId)) {
      setPendingSelectedBaseId(null)
      pendingSelectedBaseListRef.current = null
    } else {
      setPendingSelectedBaseId(baseId)
      pendingSelectedBaseListRef.current = bases
    }

    onBaseIdChange(baseId)
    setSelectedItemId(null)
  }

  const handleSetActiveTab = (tab: KnowledgeTabKey) => {
    depsRef.current.setActiveTab(tab)
    depsRef.current.setSelectedItemId(null)
  }

  const openItemChunks = (itemId: string) => {
    depsRef.current.setSelectedItemView('chunks')
    depsRef.current.setSelectedItemId(itemId)
  }

  const openItemContent = (itemId: string) => {
    depsRef.current.setSelectedItemView('content')
    depsRef.current.setSelectedItemId(itemId)
  }

  const closeItemChunks = () => {
    depsRef.current.setSelectedItemId(null)
  }

  const openCreateBaseDialog = (groupId?: string) => {
    depsRef.current.setCreateBaseInitialGroupId(groupId)
    depsRef.current.setIsCreateBaseDialogOpen(true)
  }

  const openAddSourceDialog = (source?: KnowledgeItemType, files?: File[], directoryPaths?: AbsoluteFilePath[]) => {
    depsRef.current.setPendingAdd({
      id: ++nextAddId,
      baseId: depsRef.current.selectedBaseId,
      source,
      files: files?.length ? files : undefined,
      directoryPaths: directoryPaths?.length ? directoryPaths : undefined
    })
  }

  const openRagConfigDrawer = () => {
    depsRef.current.setIsRagConfigDrawerOpen(true)
  }

  const openRecallTestDrawer = () => {
    depsRef.current.setIsRecallTestDrawerOpen(true)
  }

  const handleRagConfigDrawerOpenChange = (open: boolean) => {
    depsRef.current.setIsRagConfigDrawerOpen(open)
  }

  const handleRecallTestDrawerOpenChange = (open: boolean) => {
    depsRef.current.setIsRecallTestDrawerOpen(open)
  }

  const openCreateGroupDialog = (baseIdToMove?: string) => {
    depsRef.current.setPendingGroupMoveBaseId(baseIdToMove ?? null)
    depsRef.current.setIsCreateGroupDialogOpen(true)
  }

  const openRenameBaseDialog = (base: EditableKnowledgeBase) => {
    depsRef.current.setEditingBase(base)
  }

  const openRenameGroupDialog = (group: EditableKnowledgeGroup) => {
    depsRef.current.setEditingGroup(group)
  }

  const openRestoreBaseDialog = (base: KnowledgeBase, initialValues?: KnowledgeRestoreBaseInitialValues) => {
    depsRef.current.setRestoringBase(base)
    depsRef.current.setRestoreBaseInitialValues(initialValues)
  }

  const handleCreateBaseDialogOpenChange = (open: boolean) => {
    depsRef.current.setIsCreateBaseDialogOpen(open)
    if (!open) {
      depsRef.current.setCreateBaseInitialGroupId(undefined)
    }
  }

  const handleCreateGroupDialogOpenChange = (open: boolean) => {
    depsRef.current.setIsCreateGroupDialogOpen(open)
    if (!open) {
      depsRef.current.setPendingGroupMoveBaseId(null)
    }
  }

  const handleRenameBaseDialogOpenChange = (open: boolean) => {
    if (!open) {
      depsRef.current.setEditingBase(null)
    }
  }

  const handleRenameGroupDialogOpenChange = (open: boolean) => {
    if (!open) {
      depsRef.current.setEditingGroup(null)
    }
  }

  const handleRestoreBaseDialogOpenChange = (open: boolean) => {
    if (!open) {
      depsRef.current.setRestoringBase(null)
      depsRef.current.setRestoreBaseInitialValues(undefined)
    }
  }

  const handleCreateBaseCreated = (createdBase: { id: string }) => {
    selectBase(createdBase.id)
  }

  const handleRestoreBaseRestored = (restoredBase: { id: string }) => {
    depsRef.current.setRestoringBase(null)
    depsRef.current.setRestoreBaseInitialValues(undefined)
    selectBase(restoredBase.id)
  }

  const moveBase = async (baseId: string, groupId: string | null) => {
    const { t, updateBase } = depsRef.current
    try {
      await updateBase(baseId, { groupId })
    } catch (error) {
      toast.error(formatErrorMessageWithPrefix(error, t('knowledge.error.failed_to_move')))
    }
  }

  const submitCreateGroup = async (name: string) => {
    const { createGroup, pendingGroupMoveBaseId, setIsCreateGroupDialogOpen, setPendingGroupMoveBaseId } =
      depsRef.current
    const group = await createGroup(name)
    const baseIdToMove = pendingGroupMoveBaseId
    setIsCreateGroupDialogOpen(false)
    setPendingGroupMoveBaseId(null)

    // Opened from a base's context menu: the new group adopts that base right
    // away. moveBase surfaces its own failure toast and never rejects, so a
    // failed move can't resurrect the already-closed dialog.
    if (baseIdToMove) {
      await moveBase(baseIdToMove, group.id)
    }
  }

  const submitRenameBase = async (name: string) => {
    const { editingBase, setEditingBase, updateBase } = depsRef.current
    if (!editingBase) {
      return
    }

    if (name === editingBase.name.trim()) {
      setEditingBase(null)
      return
    }

    await updateBase(editingBase.id, { name })
    setEditingBase(null)
  }

  const submitRenameGroup = async (name: string) => {
    const { editingGroup, setEditingGroup, updateGroup } = depsRef.current
    if (!editingGroup) {
      return
    }

    if (name === editingGroup.name.trim()) {
      setEditingGroup(null)
      return
    }

    await updateGroup(editingGroup.id, { name })
    setEditingGroup(null)
  }

  const handleDeleteBase = async (baseId: string) => {
    const { deleteBase, t } = depsRef.current
    try {
      await deleteBase(baseId)
    } catch (error) {
      toast.error(formatErrorMessageWithPrefix(error, t('knowledge.error.failed_to_delete')))
    }
  }

  const handleDeleteGroup = async (groupId: string) => {
    const { deleteGroup, t } = depsRef.current
    try {
      await deleteGroup(groupId)
    } catch (error) {
      toast.error(formatErrorMessageWithPrefix(error, t('knowledge.groups.error.failed_to_delete')))
    }
  }

  return {
    resetFilePreview,
    resetBaseNavigation,
    selectBase,
    handleSetActiveTab,
    openItemChunks,
    openItemContent,
    closeItemChunks,
    openCreateBaseDialog,
    openAddSourceDialog,
    openRagConfigDrawer,
    openRecallTestDrawer,
    handleRagConfigDrawerOpenChange,
    handleRecallTestDrawerOpenChange,
    openCreateGroupDialog,
    openRenameBaseDialog,
    openRenameGroupDialog,
    openRestoreBaseDialog,
    handleCreateBaseDialogOpenChange,
    handleCreateGroupDialogOpenChange,
    handleRenameBaseDialogOpenChange,
    handleRenameGroupDialogOpenChange,
    handleRestoreBaseDialogOpenChange,
    handleCreateBaseCreated,
    handleRestoreBaseRestored,
    moveBase,
    submitCreateGroup,
    submitRenameBase,
    submitRenameGroup,
    handleDeleteBase,
    handleDeleteGroup
  }
}

export const KnowledgePageProvider = ({ children, baseId, onBaseIdChange }: KnowledgePageProviderProps) => {
  const { t } = useTranslation()
  const { bases, isLoading, error: basesError } = useKnowledgeBases()
  const { groups } = useKnowledgeGroups()
  const { createGroup, isCreating: isCreatingGroup } = useCreateKnowledgeGroup()
  const { createBase, isCreating: isCreatingBase } = useCreateKnowledgeBase()
  const { restoreBase, isRestoring: isRestoringBase } = useRestoreKnowledgeBase()
  const { updateBase, isUpdating: isUpdatingBase } = useUpdateKnowledgeBase()
  const { updateGroup, isUpdating: isUpdatingGroup } = useUpdateKnowledgeGroup()
  const { deleteBase } = useDeleteKnowledgeBase()
  const { deleteGroup } = useDeleteKnowledgeGroup()
  const selectedBaseId = baseId ?? ''
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null)
  const [selectedItemView, setSelectedItemView] = useState<'content' | 'chunks'>('content')
  const [filePreview, setFilePreview] = useState<KnowledgeFilePreviewTarget | null>(null)
  const [previewNavigationVersion, setPreviewNavigationVersion] = useState(0)
  const [baseNavigationVersion, setBaseNavigationVersion] = useState(0)
  const previewNavigationVersionRef = useRef(0)
  const [pendingSelectedBaseId, setPendingSelectedBaseId] = useState<string | null>(null)
  const pendingSelectedBaseListRef = useRef<KnowledgeBase[] | null>(null)
  const [activeTab, setActiveTab] = useState<KnowledgeTabKey>('data')
  const [editingBase, setEditingBase] = useState<EditableKnowledgeBase | null>(null)
  const [editingGroup, setEditingGroup] = useState<EditableKnowledgeGroup | null>(null)
  const [restoringBase, setRestoringBase] = useState<KnowledgeBase | null>(null)
  const [restoreBaseInitialValues, setRestoreBaseInitialValues] = useState<
    KnowledgeRestoreBaseInitialValues | undefined
  >()
  const [pendingAdd, setPendingAdd] = useState<PendingKnowledgeAdd>()
  const [isRagConfigDrawerOpen, setIsRagConfigDrawerOpen] = useState(false)
  const [isRecallTestDrawerOpen, setIsRecallTestDrawerOpen] = useState(false)
  const [isCreateBaseDialogOpen, setIsCreateBaseDialogOpen] = useState(false)
  const [createBaseInitialGroupId, setCreateBaseInitialGroupId] = useState<string | undefined>()
  const [isCreateGroupDialogOpen, setIsCreateGroupDialogOpen] = useState(false)
  // Set when the create-group dialog is opened from a base's context menu: the
  // freshly created group immediately adopts that base (create-and-move in one go).
  const [pendingGroupMoveBaseId, setPendingGroupMoveBaseId] = useState<string | null>(null)
  const contentRef = useRef<HTMLDivElement>(null)

  const selectedBase = useMemo(() => {
    return bases.find((base) => base.id === selectedBaseId)
  }, [bases, selectedBaseId])

  const [depsRef] = useState<{ current: KnowledgePageActionsDeps }>(() => ({
    current: {
      bases,
      createGroup,
      deleteBase,
      deleteGroup,
      editingBase,
      editingGroup,
      onBaseIdChange,
      pendingGroupMoveBaseId,
      pendingSelectedBaseListRef,
      previewNavigationVersionRef,
      selectedBaseId,
      setActiveTab,
      setBaseNavigationVersion,
      setCreateBaseInitialGroupId,
      setEditingBase,
      setEditingGroup,
      setFilePreview,
      setIsCreateBaseDialogOpen,
      setIsCreateGroupDialogOpen,
      setIsRagConfigDrawerOpen,
      setIsRecallTestDrawerOpen,
      setPendingAdd,
      setPendingGroupMoveBaseId,
      setPendingSelectedBaseId,
      setPreviewNavigationVersion,
      setRestoreBaseInitialValues,
      setRestoringBase,
      setSelectedItemId,
      setSelectedItemView,
      t,
      updateBase,
      updateGroup
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      bases,
      createGroup,
      deleteBase,
      deleteGroup,
      editingBase,
      editingGroup,
      onBaseIdChange,
      pendingGroupMoveBaseId,
      pendingSelectedBaseListRef,
      previewNavigationVersionRef,
      selectedBaseId,
      setActiveTab,
      setBaseNavigationVersion,
      setCreateBaseInitialGroupId,
      setEditingBase,
      setEditingGroup,
      setFilePreview,
      setIsCreateBaseDialogOpen,
      setIsCreateGroupDialogOpen,
      setIsRagConfigDrawerOpen,
      setIsRecallTestDrawerOpen,
      setPendingAdd,
      setPendingGroupMoveBaseId,
      setPendingSelectedBaseId,
      setPreviewNavigationVersion,
      setRestoreBaseInitialValues,
      setRestoringBase,
      setSelectedItemId,
      setSelectedItemView,
      t,
      updateBase,
      updateGroup
    }
  }, [
    bases,
    createGroup,
    deleteBase,
    deleteGroup,
    depsRef,
    editingBase,
    editingGroup,
    onBaseIdChange,
    pendingGroupMoveBaseId,
    selectedBaseId,
    t,
    updateBase,
    updateGroup
  ])
  const [actions] = useState(() => createKnowledgePageActions(depsRef))

  // Captures the render's previewNavigationVersion so a stale async preview open can't overwrite a newer navigation.
  const openFilePreview = useCallback(
    (target: KnowledgeFilePreviewTarget) => {
      if (previewNavigationVersionRef.current !== previewNavigationVersion) return
      setFilePreview(target)
    },
    [previewNavigationVersion]
  )

  // Captures the render's pendingAdd so a previous dialog finishing can't close a newly opened one.
  const handleAddSourceDialogOpenChange = useCallback(
    (open: boolean) => {
      if (!open) setPendingAdd((current) => (current === pendingAdd ? undefined : current))
    },
    [pendingAdd]
  )

  useEffect(() => {
    if (isLoading || basesError) return

    if (pendingSelectedBaseId) {
      if (bases.some((base) => base.id === pendingSelectedBaseId)) {
        setPendingSelectedBaseId(null)
        pendingSelectedBaseListRef.current = null
        return
      }

      if (bases.length === 0 || bases === pendingSelectedBaseListRef.current) {
        return
      }

      setPendingSelectedBaseId(null)
      pendingSelectedBaseListRef.current = null
    }

    if (bases.length === 0) {
      if (selectedBaseId) {
        actions.resetBaseNavigation()
        onBaseIdChange()
      }
      setSelectedItemId(null)
      return
    }

    const hasSelectedBase = bases.some((base) => base.id === selectedBaseId)
    if (!selectedBaseId || !hasSelectedBase) {
      actions.resetBaseNavigation()
      setSelectedItemId(null)
      onBaseIdChange(bases[0].id)
    }
  }, [actions, bases, basesError, isLoading, onBaseIdChange, pendingSelectedBaseId, selectedBaseId])

  useEffect(() => {
    actions.resetBaseNavigation()
    setSelectedItemId(null)
    setPendingAdd((current) => (current?.baseId === selectedBaseId ? current : undefined))
  }, [actions, selectedBaseId])

  useEffect(() => {
    const unsubscribe = EventEmitter.on(EVENT_NAMES.GLOBAL_SEARCH_SELECT_KNOWLEDGE_BASE, (baseId) => {
      if (typeof baseId !== 'string') return
      actions.selectBase(baseId)
    })

    return () => {
      unsubscribe()
    }
  }, [actions])

  const value = useMemo<KnowledgePageContextValue>(
    () => ({
      bases,
      groups,
      isLoading,
      selectedBase,
      selectedBaseId,
      selectedItemId,
      selectedItemView,
      filePreview,
      baseNavigationVersion,
      activeTab,
      contentRef,
      editingBase,
      editingGroup,
      restoringBase,
      restoreBaseInitialValues,
      pendingAddId: pendingAdd?.baseId === selectedBaseId ? pendingAdd.id : undefined,
      pendingAddSource: pendingAdd?.source,
      pendingAddFiles: pendingAdd?.files,
      pendingAddDirectoryPaths: pendingAdd?.directoryPaths,
      isRagConfigDrawerOpen,
      isRecallTestDrawerOpen,
      isCreateBaseDialogOpen,
      isCreateGroupDialogOpen,
      createBaseInitialGroupId,
      isCreatingBase,
      isCreatingGroup,
      isUpdatingBase,
      isUpdatingGroup,
      isRestoringBase,
      createBase,
      restoreBase,
      selectBase: actions.selectBase,
      setActiveTab: actions.handleSetActiveTab,
      openItemChunks: actions.openItemChunks,
      openItemContent: actions.openItemContent,
      closeItemChunks: actions.closeItemChunks,
      openFilePreview,
      closeFilePreview: actions.resetFilePreview,
      openAddSourceDialog: actions.openAddSourceDialog,
      openRagConfigDrawer: actions.openRagConfigDrawer,
      openRecallTestDrawer: actions.openRecallTestDrawer,
      handleRagConfigDrawerOpenChange: actions.handleRagConfigDrawerOpenChange,
      handleRecallTestDrawerOpenChange: actions.handleRecallTestDrawerOpenChange,
      openCreateBaseDialog: actions.openCreateBaseDialog,
      openCreateGroupDialog: actions.openCreateGroupDialog,
      openRenameBaseDialog: actions.openRenameBaseDialog,
      openRenameGroupDialog: actions.openRenameGroupDialog,
      openRestoreBaseDialog: actions.openRestoreBaseDialog,
      handleAddSourceDialogOpenChange,
      handleCreateBaseDialogOpenChange: actions.handleCreateBaseDialogOpenChange,
      handleCreateGroupDialogOpenChange: actions.handleCreateGroupDialogOpenChange,
      handleRenameBaseDialogOpenChange: actions.handleRenameBaseDialogOpenChange,
      handleRenameGroupDialogOpenChange: actions.handleRenameGroupDialogOpenChange,
      handleRestoreBaseDialogOpenChange: actions.handleRestoreBaseDialogOpenChange,
      handleCreateBaseCreated: actions.handleCreateBaseCreated,
      handleRestoreBaseRestored: actions.handleRestoreBaseRestored,
      submitCreateGroup: actions.submitCreateGroup,
      submitRenameBase: actions.submitRenameBase,
      submitRenameGroup: actions.submitRenameGroup,
      moveBase: actions.moveBase,
      deleteBase: actions.handleDeleteBase,
      deleteGroup: actions.handleDeleteGroup
    }),
    [
      actions,
      activeTab,
      baseNavigationVersion,
      bases,
      createBase,
      createBaseInitialGroupId,
      editingBase,
      editingGroup,
      filePreview,
      groups,
      handleAddSourceDialogOpenChange,
      isCreateBaseDialogOpen,
      isCreateGroupDialogOpen,
      isCreatingBase,
      isCreatingGroup,
      isLoading,
      isRagConfigDrawerOpen,
      isRecallTestDrawerOpen,
      isRestoringBase,
      isUpdatingBase,
      isUpdatingGroup,
      openFilePreview,
      pendingAdd,
      restoreBase,
      restoreBaseInitialValues,
      restoringBase,
      selectedBase,
      selectedBaseId,
      selectedItemId,
      selectedItemView
    ]
  )

  return <KnowledgePageContext value={value}>{children}</KnowledgePageContext>
}

export const useKnowledgePage = () => {
  const context = use(KnowledgePageContext)

  if (!context) {
    throw new Error('useKnowledgePage must be used within KnowledgePageProvider')
  }

  return context
}
