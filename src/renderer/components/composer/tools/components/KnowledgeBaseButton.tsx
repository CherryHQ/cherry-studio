import { FileSearch, Settings2 } from 'lucide-react'
import type { FC } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  ComposerPanelSymbol,
  getQuickPanelSearchAliases,
  prepareComposerQuickPanelSearch
} from '@renderer/components/composer/quickPanel'
import type { ComposerToolFooterAction } from '@renderer/components/composer/toolLauncher'
import { KNOWLEDGE_BASE_TOOLBAR_MANIFEST } from '@renderer/components/composer/tools/toolbarManifests'
import type { ToolLauncherApi } from '@renderer/components/composer/tools/types'
import {
  type QuickPanelCallBackOptions,
  type QuickPanelInputAdapter,
  type QuickPanelListItem,
  type QuickPanelOpenOptions,
  type QuickPanelSortFn,
  useQuickPanel
} from '@renderer/components/QuickPanel'
import { useGroups } from '@renderer/hooks/useGroups'
import { useKnowledgeBases } from '@renderer/hooks/useKnowledgeBase'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { buildKnowledgeBasePickerSections } from '@renderer/utils/knowledgeGroup'
import type { KnowledgeBase } from '@shared/data/types/knowledge'

interface Props {
  launcher: ToolLauncherApi
  configuredKnowledgeBaseIds?: readonly string[]
  selectedBases?: KnowledgeBase[]
  onSelect: (bases: KnowledgeBase[]) => void
  disabled?: boolean
  disabledReason?: string
}

const KNOWLEDGE_BASE_IDS_KEY_SEPARATOR = '\u0000'

function getKnowledgeBaseIdsKey(ids: readonly string[] | undefined) {
  return (ids ?? []).join(KNOWLEDGE_BASE_IDS_KEY_SEPARATOR)
}

const useKnowledgeBaseToolController = ({
  launcher,
  configuredKnowledgeBaseIds,
  selectedBases,
  onSelect,
  disabled,
  disabledReason
}: Props) => {
  const { i18n, t } = useTranslation()
  const language = i18n.resolvedLanguage ?? i18n.language
  const { isVisible: isQuickPanelVisible, symbol: quickPanelSymbol, updateList: updateQuickPanelList } = useQuickPanel()
  const [dataRequested, setDataRequested] = useState(false)
  const panelNeedsData =
    isQuickPanelVisible &&
    (quickPanelSymbol === ComposerPanelSymbol.Root || quickPanelSymbol === ComposerPanelSymbol.KnowledgeBase)
  const knowledgeBasesEnabled = dataRequested || panelNeedsData || (selectedBases?.length ?? 0) > 0
  const { bases: knowledgeBases, isLoading: isKnowledgeBasesLoading } = useKnowledgeBases({
    enabled: knowledgeBasesEnabled
  })
  const { groups, isLoading: isGroupsLoading } = useGroups('knowledge', { enabled: knowledgeBasesEnabled })
  const onSelectRef = useRef(onSelect)
  const selectedBasesRef = useRef<KnowledgeBase[]>(selectedBases ?? [])
  const configuredBasesRef = useRef<KnowledgeBase[]>([])
  const tRef = useRef(t)
  const disposeCloseOnInputAfterSelectionRef = useRef<(() => void) | undefined>(undefined)
  const configuredKnowledgeBaseIdsKey = getKnowledgeBaseIdsKey(configuredKnowledgeBaseIds)

  const configuredBases = useMemo(() => {
    const configuredIds = new Set(
      configuredKnowledgeBaseIdsKey ? configuredKnowledgeBaseIdsKey.split(KNOWLEDGE_BASE_IDS_KEY_SEPARATOR) : []
    )
    if (configuredIds.size === 0) return knowledgeBases
    return knowledgeBases.filter((base) => configuredIds.has(base.id))
  }, [configuredKnowledgeBaseIdsKey, knowledgeBases])
  const ungroupedLabel = t('models.group.ungrouped')
  const pickerSections = useMemo(
    () => buildKnowledgeBasePickerSections(configuredBases, groups, ungroupedLabel),
    [configuredBases, groups, ungroupedLabel]
  )
  const pickerSectionsRef = useRef(pickerSections)
  pickerSectionsRef.current = pickerSections
  const isGroupsLoadingRef = useRef(isGroupsLoading)
  isGroupsLoadingRef.current = isGroupsLoading
  onSelectRef.current = onSelect
  selectedBasesRef.current = selectedBases ?? []
  configuredBasesRef.current = configuredBases
  tRef.current = t

  const isEnabled = (selectedBases?.length ?? 0) > 0
  const isDisabled = disabled || (knowledgeBasesEnabled && !isKnowledgeBasesLoading && configuredBases.length === 0)
  const fallbackDisabledReason = disabled
    ? t('chat.input.knowledge_base_disabled_by_files')
    : t('chat.save.knowledge.empty.no_knowledge_base')
  const resolvedDisabledReason = isDisabled ? (disabledReason ?? fallbackDisabledReason) : undefined
  const selectedBaseIds = useMemo(() => new Set((selectedBases ?? []).map((base) => base.id)), [selectedBases])

  const disposeCloseOnInputAfterSelection = useCallback(() => {
    disposeCloseOnInputAfterSelectionRef.current?.()
    disposeCloseOnInputAfterSelectionRef.current = undefined
  }, [])

  const closeKnowledgeBasePanelOnNextInput = useCallback(
    ({ context, inputAdapter }: Pick<QuickPanelCallBackOptions, 'context' | 'inputAdapter'>) => {
      disposeCloseOnInputAfterSelection()
      if (!inputAdapter?.subscribeInput) return

      const initialText = inputAdapter.getText()
      const initialCursorOffset = inputAdapter.getCursorOffset?.() ?? initialText.length

      disposeCloseOnInputAfterSelectionRef.current = inputAdapter.subscribeInput((event) => {
        if (event?.isComposing) return
        if (event?.cause === 'state-sync') return

        const nextText = inputAdapter.getText()
        const nextCursorOffset = inputAdapter.getCursorOffset?.() ?? nextText.length
        if (nextText === initialText && nextCursorOffset === initialCursorOffset) return

        disposeCloseOnInputAfterSelection()
        context.close('knowledge_base_input_resumed')
      })
    },
    [disposeCloseOnInputAfterSelection]
  )

  const handleToggleGroup = useCallback(
    (
      groupBaseIds: readonly string[],
      selectAll: boolean,
      { context, inputAdapter }: Pick<QuickPanelCallBackOptions, 'context' | 'inputAdapter'>
    ) => {
      const nextSelectedIds = new Set(selectedBasesRef.current.map((base) => base.id))
      for (const id of groupBaseIds) {
        if (selectAll) nextSelectedIds.add(id)
        else nextSelectedIds.delete(id)
      }
      const nextSelectedBases = configuredBasesRef.current.filter((candidate) => nextSelectedIds.has(candidate.id))
      selectedBasesRef.current = nextSelectedBases
      onSelectRef.current(nextSelectedBases)
      inputAdapter?.focus()
      if (context.symbol === ComposerPanelSymbol.KnowledgeBase) {
        closeKnowledgeBasePanelOnNextInput({ context, inputAdapter })
      }
    },
    [closeKnowledgeBasePanelOnNextInput]
  )

  const buildKnowledgeBaseItems = useCallback((): QuickPanelListItem[] => {
    void language
    return pickerSections.flatMap((section) =>
      section.items.map((base) => ({
        id: `knowledge-base:${base.id}`,
        label: base.name,
        description: tRef.current('library.config.knowledge.doc_count', { count: base.itemCount ?? 0 }),
        filterText: [base.name, base.id, section.label].join(' '),
        icon: <FileSearch />,
        suffix: tRef.current('chat.input.knowledge_base_retrieval_label'),
        isSelected: selectedBaseIds.has(base.id),
        action: ({ item, context, inputAdapter }) => {
          handleToggleGroup([base.id], Boolean(item.isSelected), { context, inputAdapter })
        }
      }))
    )
  }, [handleToggleGroup, language, pickerSections, selectedBaseIds])

  const sortKnowledgeBasePanelItems = useCallback<QuickPanelSortFn>(
    (filteredItems, searchText) => {
      if (filteredItems.length === 0) return []
      const query = searchText.toLowerCase()
      // A fuzzy hit in another group must not take focus from a direct member match.
      const directMatches = query
        ? filteredItems.filter(
            (item) =>
              item.filterText?.toLowerCase().includes(query) ||
              (typeof item.description === 'string' && item.description.toLowerCase().includes(query))
          )
        : []
      const matches = directMatches.length ? directMatches : filteredItems
      const itemById = new Map(matches.map((item) => [item.id, item]))
      const selectedIds = new Set(selectedBasesRef.current.map((base) => base.id))
      const exactSections: QuickPanelListItem[] = []
      const otherSections: QuickPanelListItem[] = []
      const isExactLabel = (item: QuickPanelListItem) =>
        Boolean(query) && typeof item.label === 'string' && item.label.toLowerCase() === query

      for (const section of pickerSectionsRef.current) {
        const exactInSection: QuickPanelListItem[] = []
        const restInSection: QuickPanelListItem[] = []
        for (const base of section.items) {
          const id = `knowledge-base:${base.id}`
          const item = itemById.get(id)
          if (item) {
            ;(isExactLabel(item) ? exactInSection : restInSection).push(item)
            itemById.delete(id)
          }
        }
        if (exactInSection.length === 0 && restInSection.length === 0) continue

        // The action still applies to members hidden by the current search.
        const sectionBaseIds = section.items.map((base) => base.id)
        const allSelected = sectionBaseIds.every((id) => selectedIds.has(id))
        const target = exactInSection.length > 0 ? exactSections : otherSections
        target.push(
          {
            id:
              section.groupId === null
                ? 'knowledge-base-group:ungrouped'
                : `knowledge-base-group:id:${section.groupId}`,
            label: section.label,
            icon: null,
            disabled: true,
            sectionHeader: isGroupsLoadingRef.current
              ? {}
              : {
                  actionLabel: allSelected
                    ? tRef.current('chat.topics.manage.deselect_all')
                    : tRef.current('common.select_all'),
                  actionPressed: allSelected,
                  onAction: (options) => handleToggleGroup(sectionBaseIds, !allSelected, options)
                }
          },
          ...exactInSection,
          ...restInSection
        )
      }

      const result = [...exactSections, ...otherSections]
      for (const item of matches) {
        if (!item.id || itemById.has(item.id)) result.push(item)
      }
      return result
    },
    [handleToggleGroup]
  )

  const knowledgeBaseItems = useMemo(() => buildKnowledgeBaseItems(), [buildKnowledgeBaseItems])
  const knowledgeBaseRootSearchItems = useMemo(() => {
    const itemById = new Map(knowledgeBaseItems.map((item) => [item.id, item]))
    return configuredBases.flatMap((base) => {
      const item = itemById.get(`knowledge-base:${base.id}`)
      if (!item) return []
      return {
        ...item,
        filterText: [base.name, base.id].join(' '),
        action: (options: QuickPanelCallBackOptions) =>
          item.action?.({ ...options, item: { ...options.item, isSelected: true } })
      }
    })
  }, [configuredBases, knowledgeBaseItems])
  const manageKnowledgeBaseAction = useMemo<ComposerToolFooterAction>(() => {
    const label = t('chat.input.knowledge_base_manage')
    return {
      id: 'knowledge-base:manage',
      panelSymbol: ComposerPanelSymbol.KnowledgeBase,
      order: 10,
      label,
      ariaLabel: label,
      tooltip: label,
      icon: <Settings2 />,
      action: () => openRoute('/app/knowledge')
    }
  }, [t])

  useEffect(() => {
    void isGroupsLoading
    if (isQuickPanelVisible && quickPanelSymbol === ComposerPanelSymbol.KnowledgeBase) {
      updateQuickPanelList(knowledgeBaseItems)
    }
  }, [isGroupsLoading, isQuickPanelVisible, knowledgeBaseItems, quickPanelSymbol, updateQuickPanelList])

  const openKnowledgeBasePanel = useCallback(
    ({
      inputAdapter,
      parentPanel,
      queryAnchor,
      quickPanel: actionQuickPanel,
      triggerInfo
    }: {
      inputAdapter?: QuickPanelInputAdapter
      parentPanel?: QuickPanelOpenOptions
      queryAnchor?: number
      quickPanel: { open: (options: QuickPanelOpenOptions) => void }
      triggerInfo?: QuickPanelOpenOptions['triggerInfo']
    }) => {
      if (isDisabled) return
      setDataRequested(true)
      disposeCloseOnInputAfterSelection()
      actionQuickPanel.open({
        title: t('chat.input.knowledge_base_retrieve'),
        list: knowledgeBaseItems,
        symbol: ComposerPanelSymbol.KnowledgeBase,
        parentPanel,
        ...prepareComposerQuickPanelSearch({ inputAdapter, queryAnchor, triggerInfo }),
        sortFn: sortKnowledgeBasePanelItems,
        multiple: true,
        onClose: disposeCloseOnInputAfterSelection
      })
    },
    [disposeCloseOnInputAfterSelection, isDisabled, knowledgeBaseItems, sortKnowledgeBasePanelItems, t]
  )

  useEffect(() => {
    return () => {
      disposeCloseOnInputAfterSelection()
    }
  }, [disposeCloseOnInputAfterSelection])

  useEffect(() => {
    const disposeLauncher = launcher.registerLaunchers(
      [
        {
          ...KNOWLEDGE_BASE_TOOLBAR_MANIFEST.toolbar,
          sources: ['popover', 'root-panel'],
          label: t('chat.input.knowledge_base_retrieve'),
          description: resolvedDisabledReason ?? '',
          searchAliases: getQuickPanelSearchAliases(t, 'chat.input.knowledge_base', ['knowledge base']),
          disabledReason: resolvedDisabledReason,
          active: isEnabled,
          showInActiveControls: false,
          disabled: isDisabled,
          rootSearchItems: knowledgeBaseRootSearchItems,
          // action opens the '#' knowledge-base panel, whose symbol differs from the launcher id.
          panelSymbol: ComposerPanelSymbol.KnowledgeBase,
          action: openKnowledgeBasePanel
        }
      ],
      [manageKnowledgeBaseAction]
    )

    return () => {
      disposeLauncher()
    }
  }, [
    isDisabled,
    isEnabled,
    knowledgeBaseRootSearchItems,
    launcher,
    manageKnowledgeBaseAction,
    openKnowledgeBasePanel,
    resolvedDisabledReason,
    t
  ])
}

export const KnowledgeBaseToolRuntime: FC<Props> = (props) => {
  useKnowledgeBaseToolController(props)
  return null
}
