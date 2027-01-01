import { useNavigate, useSearch } from '@tanstack/react-router'
import { Settings2 } from 'lucide-react'
import { useDeferredValue, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea } from '@cherrystudio/ui'
import CollapsibleSearchBar from '@renderer/components/CollapsibleSearchBar'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { SettingsContentBody } from '@renderer/components/SettingsPrimitives'
import { useAgentCatalogPresets } from '@renderer/hooks/useAgentCatalogPresets'
import { buildAssistantCatalogTabs, useAssistantCatalogPresets } from '@renderer/hooks/useAssistantCatalogPresets'
import { useBuiltinMcpCatalog } from '@renderer/hooks/useBuiltinMcpCatalog'
import type { MarketplaceResourceType, MarketplaceSearchParams } from '@renderer/types/marketplace'
import { getMarketplaceResourceType } from '@renderer/utils/extensionsRoute'

import { MarketplaceCategoryFilter, MarketplaceFilterBar } from './MarketplaceComponents'
import { MARKETPLACE_CATEGORY_KEYS, MIN_SKILL_CATEGORY_SIZE, rankMarketplaceCategories } from './marketplaceLabels'
import { MarketplaceMcp } from './MarketplaceMcp'
import { MarketplacePlugins } from './MarketplacePlugins'
import { MarketplaceSkills } from './MarketplaceSkills'
import { buildCherryAssistantEntry, buildMarketplaceTemplates } from './marketplaceTemplateCatalog'
import { MarketplaceTemplates } from './MarketplaceTemplates'
import { SKILL_REGISTRY_SOURCES } from './registrySkills'
import { RegistrySkillsCatalog } from './RegistrySkillsCatalog'
import { SkillSourceMenu } from './SkillSourceMenu'
import { useMarketplace } from './useMarketplace'

export default function MarketplacePage() {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const extensionsCtx = useOptionalExtensionsContext()
  const searchParams: MarketplaceSearchParams = useSearch({ strict: false })
  const { mcpView, mcpProvider, source: searchSource } = searchParams
  const resourceType = getMarketplaceResourceType(searchParams)
  const normalizedSearchSource =
    searchSource === undefined ? undefined : searchSource === 'curated' ? null : searchSource
  const [localSourceId, setLocalSourceId] = useState<string | null>(normalizedSearchSource ?? null)
  const sourceId = normalizedSearchSource !== undefined ? normalizedSearchSource : localSourceId
  const [queries, setQueries] = useState<Record<Exclude<MarketplaceResourceType, 'plugin'>, string>>({
    skill: '',
    agent: '',
    mcp: ''
  })
  const [templateCategory, setTemplateCategory] = useState('')
  const [skillCategory, setSkillCategory] = useState('')
  const moreMcpSources = mcpView === 'sources' || Boolean(mcpProvider)
  const selectSkillSource = (next: string | null) => {
    setLocalSourceId(next)
    void navigate({
      to: '/app/marketplace',
      search: { type: 'skill', source: next ?? 'curated' },
      replace: true
    })
  }
  const query = resourceType === 'plugin' ? '' : queries[resourceType]
  const deferredQuery = useDeferredValue(query)
  const skillSourceId = resourceType === 'skill' ? sourceId : null
  const registrySource = SKILL_REGISTRY_SOURCES.find((source) => source === skillSourceId) ?? null
  const skills = useMarketplace(registrySource ? null : skillSourceId, !registrySource && resourceType === 'skill')
  const agents = useAgentCatalogPresets({ enabled: resourceType === 'agent' })
  const skillCategories = useMemo(
    () =>
      rankMarketplaceCategories(
        (skills.catalog.data ?? []).map((skill) => skill.domain || 'Other'),
        'Other',
        MIN_SKILL_CATEGORY_SIZE
      ),
    [skills.catalog.data]
  )
  const curatedSkillCategory = !skillSourceId && skillCategories.order.includes(skillCategory) ? skillCategory : ''
  const assistants = useAssistantCatalogPresets({
    enabled: resourceType === 'agent'
  })
  const mcp = useBuiltinMcpCatalog()
  const templates = useMemo(
    () => [buildCherryAssistantEntry(t), ...buildMarketplaceTemplates(agents.items, assistants.presets, i18n.language)],
    [agents.items, assistants.presets, i18n.language, t]
  )
  const categories = useMemo(
    () =>
      buildAssistantCatalogTabs(
        templates.map((item) => ({ id: item.id, name: item.name, group: item.groups })),
        0,
        ''
      )
        .slice(1)
        .map((tab) => tab.id),
    [templates]
  )
  const toolbarActions =
    resourceType === 'plugin' ? null : (
      <div className="ml-auto flex max-w-full min-w-0 items-center justify-end gap-2">
        <CollapsibleSearchBar
          key={resourceType}
          value={query}
          onSearch={(value) => setQueries((current) => ({ ...current, [resourceType]: value }))}
          placeholder={t('marketplace.search_placeholder')}
          label={t('marketplace.search_placeholder')}
          clearLabel={t('common.clear')}
          defaultExpanded={Boolean(query)}
          variant="settings"
          maxWidth="min(20rem, 60cqw)"
        />
      </div>
    )
  const renderCatalog = (type: MarketplaceResourceType) => {
    if (type === 'plugin') return <MarketplacePlugins />
    if (type === 'skill' && registrySource)
      return <RegistrySkillsCatalog source={registrySource} query={deferredQuery} active />
    if (type === 'skill')
      return (
        <MarketplaceSkills
          market={skills}
          query={deferredQuery}
          category={curatedSkillCategory}
          categoryOf={skillCategories.resolve}
          categoryOrder={skillCategories.order}
          active
        />
      )
    if (type === 'mcp')
      return (
        <MarketplaceMcp
          catalog={mcp}
          query={deferredQuery}
          moreSources={moreMcpSources}
          providerKey={mcpProvider}
          onProviderChange={(providerKey) =>
            void navigate({
              to: '/app/marketplace',
              search: { mcpView: 'sources', mcpProvider: providerKey },
              replace: true
            })
          }
          active
        />
      )
    return (
      <MarketplaceTemplates
        items={templates}
        query={deferredQuery}
        active
        loading={agents.isLoading || assistants.isLoading}
        error={agents.error || assistants.error}
        retry={() => {
          agents.retry()
          assistants.retry()
        }}
        category={categories.includes(templateCategory) ? templateCategory : ''}
        categories={categories}
        onCategoryChange={setTemplateCategory}
        toolbarActions={toolbarActions}
      />
    )
  }
  const skillSourceMenu = (
    <SkillSourceMenu
      sourceId={sourceId}
      active
      refreshing={skills.catalog.isValidating}
      onSelect={selectSkillSource}
      onRefresh={() => void skills.catalog.mutate().catch(() => {})}
    />
  )
  return (
    <SettingsContentBody
      width="wide"
      className="min-h-0 flex-1 overflow-hidden"
      innerClassName="flex min-h-0 flex-1 flex-col px-4"
      data-testid="marketplace-page">
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        {resourceType === 'skill' ? (
          <MarketplaceFilterBar actions={toolbarActions}>
            {skillSourceId ? (
              <div className="-ms-2.5 flex min-w-0 items-center">{skillSourceMenu}</div>
            ) : (
              <MarketplaceCategoryFilter
                className="-ms-2.5"
                leading={skillSourceMenu}
                categories={skillCategories.order}
                category={curatedSkillCategory}
                onCategoryChange={setSkillCategory}
                categoryLabel={(domain) =>
                  MARKETPLACE_CATEGORY_KEYS[domain] ? t(MARKETPLACE_CATEGORY_KEYS[domain]) : domain
                }
              />
            )}
          </MarketplaceFilterBar>
        ) : resourceType === 'mcp' ? (
          <MarketplaceFilterBar actions={toolbarActions}>
            <div className="flex min-w-0 flex-1 items-center gap-1">
              {(['curated', 'sources'] as const).map((mcpView) => (
                <Button
                  key={mcpView}
                  size="sm"
                  variant="ghost"
                  className="shrink-0 rounded-full aria-pressed:bg-accent"
                  aria-pressed={mcpView === (moreMcpSources ? 'sources' : 'curated')}
                  onClick={() => void navigate({ to: '/app/marketplace', search: { mcpView }, replace: true })}>
                  {mcpView === 'curated' ? t('marketplace.curated') : t('marketplace.more_sources')}
                </Button>
              ))}
              {!extensionsCtx && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="ml-auto"
                  onClick={() => void navigate({ to: '/app/marketplace/mcp' })}>
                  <Settings2 className="size-4" />
                  {t('marketplace.manage_mcp')}
                </Button>
              )}
            </div>
          </MarketplaceFilterBar>
        ) : null}
        {/* Negative margins with matching padding leave focus halos 3px of room inside the clip. */}
        <div
          key={resourceType + ':' + (skillSourceId ?? '') + ':' + moreMcpSources}
          className="-mt-[3px] -mr-(--extensions-page-scroll-offset) -ml-[3px] flex min-h-0 flex-1 flex-col pt-[3px] pl-[3px] [--extensions-page-scroll-offset:--spacing(4)]">
          {resourceType === 'agent' || (resourceType === 'skill' && !registrySource) ? (
            renderCatalog(resourceType)
          ) : (
            <ScrollArea
              className="extensions-page-scroll -mt-[3px] -ml-[3px] min-h-0 flex-1"
              viewportProps={{ className: '@container' }}
              contentProps={{ className: 'pt-[3px] pr-4 pb-4 pl-[3px]' }}>
              {registrySource && <h2 className="mb-3 text-sm font-medium">{t('settings.skills.title')}</h2>}
              {renderCatalog(resourceType)}
            </ScrollArea>
          )}
        </div>
      </main>
    </SettingsContentBody>
  )
}
