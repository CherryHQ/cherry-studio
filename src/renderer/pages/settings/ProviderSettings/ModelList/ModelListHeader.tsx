import { ChevronsDownUp, ChevronsUpDown, FileText, Filter, Search, X } from 'lucide-react'
import type React from 'react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import { ProviderBillingButton } from '../BillingSettings/ProviderBillingButton'
import { modelListClasses } from '../primitives/ProviderSettingsPrimitives'
import type { ModelListCapabilityCounts, ModelListFilter } from './modelListDerivedState'
import { ModelTypeFilterTabs } from './ModelTypeFilterTabs'

export interface ModelListHeaderProps {
  providerId: string
  hasNoModels: boolean
  searchText: string
  setSearchText: (text: string) => void
  freeOnly: boolean
  setFreeOnly: (value: boolean) => void
  freeModelCount: number
  selectedFilter: ModelListFilter
  setSelectedFilter: (filter: ModelListFilter) => void
  typeCounts: ModelListCapabilityCounts
  totalFailedModelCount: number
  failedModelCount: number
  groupsExpanded: boolean
  onToggleGroupsExpanded: () => void
  docsWebsite?: string
  modelsWebsite?: string
  actions?: React.ReactNode
}

const ModelListHeader: React.FC<ModelListHeaderProps> = ({
  providerId,
  hasNoModels,
  searchText,
  setSearchText,
  freeOnly,
  setFreeOnly,
  freeModelCount,
  selectedFilter,
  setSelectedFilter,
  typeCounts,
  totalFailedModelCount,
  failedModelCount,
  groupsExpanded,
  onToggleGroupsExpanded,
  docsWebsite,
  modelsWebsite,
  actions
}) => {
  const { t } = useTranslation()
  const docsLink = modelsWebsite || docsWebsite
  const [searchOpen, setSearchOpen] = useState(false)
  const [filterOpen, setFilterOpen] = useState(false)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const isSearchExpanded = searchOpen || Boolean(searchText)
  const isFilterActive = selectedFilter !== 'all' || freeOnly
  const GroupExpansionIcon = groupsExpanded ? ChevronsDownUp : ChevronsUpDown

  useEffect(() => {
    if (isSearchExpanded) {
      searchInputRef.current?.focus()
    }
  }, [isSearchExpanded])

  return (
    <>
      <div className={modelListClasses.headerInlineRow}>
        <div className={modelListClasses.sectionTitleLine}>
          <h2 id="setting-provider-model-list" className={modelListClasses.sectionTitle}>
            {t('settings.models.list_title')}
          </h2>
          {docsLink ? (
            <div className={modelListClasses.titleHelpRow}>
              <Tooltip content={t('settings.models.docs')}>
                <a
                  target="_blank"
                  rel="noreferrer"
                  href={docsLink}
                  aria-label={t('settings.models.docs')}
                  className={modelListClasses.searchIconButton}>
                  <FileText className={modelListClasses.toolbarHeaderIcon} aria-hidden />
                </a>
              </Tooltip>
            </div>
          ) : null}
          <Tooltip content={t(groupsExpanded ? 'settings.models.collapse_all' : 'settings.models.expand_all')}>
            <button
              type="button"
              className={modelListClasses.groupToggleIconButton}
              aria-label={t(groupsExpanded ? 'settings.models.collapse_all' : 'settings.models.expand_all')}
              disabled={hasNoModels}
              onClick={onToggleGroupsExpanded}>
              <GroupExpansionIcon className={modelListClasses.toolbarHeaderIcon} />
            </button>
          </Tooltip>
          {isSearchExpanded ? (
            <div className={modelListClasses.searchCompactWrap}>
              <Search className={modelListClasses.searchIcon} />
              <input
                ref={searchInputRef}
                type="text"
                value={searchText}
                placeholder={t('models.search.placeholder')}
                onChange={(event) => setSearchText(event.target.value)}
                onFocus={() => setSearchOpen(true)}
                onBlur={() => {
                  if (!searchText) {
                    setSearchOpen(false)
                  }
                }}
                className={modelListClasses.searchInput}
              />
              {searchText ? (
                <button
                  type="button"
                  onClick={() => {
                    setSearchText('')
                    setSearchOpen(false)
                  }}
                  className={modelListClasses.searchClear}
                  aria-label={t('common.clear')}>
                  <X size={9} />
                </button>
              ) : null}
            </div>
          ) : (
            <Tooltip content={t('common.search')}>
              <button
                type="button"
                className={modelListClasses.searchIconButton}
                aria-label={t('common.search')}
                onClick={() => setSearchOpen(true)}>
                <Search className={modelListClasses.toolbarHeaderIcon} />
              </button>
            </Tooltip>
          )}
          <Tooltip content={t('settings.models.filter.label')}>
            <button
              type="button"
              className={cn(
                modelListClasses.searchIconButton,
                (filterOpen || isFilterActive) && 'bg-accent/40 text-accent-foreground'
              )}
              aria-label={t('settings.models.filter.label')}
              aria-pressed={filterOpen}
              disabled={hasNoModels}
              onClick={() => setFilterOpen((open) => !open)}>
              <Filter className={modelListClasses.toolbarHeaderIcon} />
            </button>
          </Tooltip>
          <ProviderBillingButton providerId={providerId} disabled={hasNoModels} />
        </div>
        <div className={modelListClasses.headerInlineActions}>
          <div className={modelListClasses.titleActions}>{actions}</div>
        </div>
      </div>
      {filterOpen ? (
        <div className="flex min-w-0 items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant={freeOnly ? 'default' : 'outline'}
            aria-pressed={freeOnly}
            onClick={() => setFreeOnly(!freeOnly)}>
            {t('settings.models.filter.free')} <span aria-hidden>{freeModelCount}</span>
          </Button>
          <ModelTypeFilterTabs
            className="min-w-0 flex-1"
            value={selectedFilter}
            onValueChange={(next) => setSelectedFilter(next as ModelListFilter)}
            counts={typeCounts}
            extraTabs={
              totalFailedModelCount > 0 || selectedFilter === 'failed'
                ? [
                    {
                      value: 'failed',
                      label: t('settings.models.check.filter_failed'),
                      count: failedModelCount
                    }
                  ]
                : []
            }
          />
        </div>
      ) : null}
    </>
  )
}

export default ModelListHeader
