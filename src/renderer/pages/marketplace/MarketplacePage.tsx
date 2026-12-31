import { useNavigate, useSearch } from '@tanstack/react-router'
import { ChevronLeft, Compass } from 'lucide-react'
import { useDeferredValue, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, DropdownMenuItem, DropdownMenuSeparator, ScrollArea, SegmentedControl } from '@cherrystudio/ui'
import { ExtensionsAddMenu } from '@renderer/components/extensions/ExtensionsAddMenu'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { ExtensionsPageHeader } from '@renderer/components/extensions/ExtensionsPageHeader'
import { ResourceCatalogSearchInput } from '@renderer/components/resourceCatalog/ResourceCatalogSearchInput'
import { SettingsContentBody } from '@renderer/components/SettingsPrimitives'
import { useAgentCatalogPresets } from '@renderer/hooks/useAgentCatalogPresets'
import { buildAssistantCatalogTabs, useAssistantCatalogPresets } from '@renderer/hooks/useAssistantCatalogPresets'
import type { MarketplaceResourceType, MarketplaceView } from '@renderer/types/marketplace'

import { CreateAgentButton } from './CreateAgentButton'
import { MarketplaceCategoryFilter, MarketplaceFilterBar } from './MarketplaceComponents'
import { MARKETPLACE_CATEGORY_KEYS, MIN_SKILL_CATEGORY_SIZE, rankMarketplaceCategories } from './marketplaceLabels'
import { MarketplaceMcpSources } from './MarketplaceMcpSources'
import { MarketplacePlugins } from './MarketplacePlugins'
import { MarketplaceSkills } from './MarketplaceSkills'
import { buildMarketplaceTemplates } from './marketplaceTemplateCatalog'
import { MarketplaceTemplates } from './MarketplaceTemplates'
import { SKILL_REGISTRY_SOURCES } from './registrySkills'
import { RegistrySkillsCatalog } from './RegistrySkillsCatalog'
import { SkillSourceMenu } from './SkillSourceMenu'
import { useMarketplace } from './useMarketplace'

type MarketplaceTab = Exclude<MarketplaceResourceType, 'mcp'>

const TABS = [
  {
    id: 'plugin',
    title: 'settings.plugins.title',
    description: 'marketplace.tab_description.plugin',
    search: 'marketplace.search.plugin'
  },
  {
    id: 'skill',
    title: 'settings.skills.title',
    description: 'marketplace.tab_description.skill',
    search: 'marketplace.search.skill'
  },
  {
    id: 'agent',
    title: 'agent.sidebar_title',
    description: 'marketplace.tab_description.agent',
    search: 'marketplace.search.agent'
  }
] as const satisfies ReadonlyArray<{ id: MarketplaceTab; title: string; description: string; search: string }>

type MarketplaceSearchParams = {
  mcpView?: 'curated' | 'sources'
  mcpProvider?: 'bailian' | 'modelscope'
  source?: string
  type?: MarketplaceView
}

export default function MarketplacePage() {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const extensionsCtx = useOptionalExtensionsContext()
  const searchParams: MarketplaceSearchParams = useSearch({ strict: false })
  const { mcpView, mcpProvider, source: searchSource, type: searchType } = searchParams
  const moreMcpSources = mcpView === 'sources' || Boolean(mcpProvider)
  // Links from before MCP servers and plugins shared one tab still carry `mcp`; a bare source is a skill source.
  const resourceType: MarketplaceTab =
    searchType === 'skill' || searchType === 'agent' ? searchType : searchSource && !searchType ? 'skill' : 'plugin'
  const normalizedSearchSource =
    searchSource === undefined ? undefined : searchSource === 'curated' ? null : searchSource
  const [localSourceId, setLocalSourceId] = useState<string | null>(normalizedSearchSource ?? null)
  const sourceId = normalizedSearchSource !== undefined ? normalizedSearchSource : localSourceId
  const [queries, setQueries] = useState<Record<MarketplaceTab, string>>({
    skill: '',
    agent: '',
    plugin: ''
  })
  const [templateCategory, setTemplateCategory] = useState('')
  const [skillCategory, setSkillCategory] = useState('')
  const selectResourceType = (type: MarketplaceTab) => {
    void navigate({ to: '/app/marketplace', search: type === 'plugin' ? {} : { type }, replace: true })
  }
  const selectSkillSource = (next: string | null) => {
    setLocalSourceId(next)
    void navigate({
      to: '/app/marketplace',
      search: next ? { type: 'skill', source: next } : { type: 'skill' },
      replace: true
    })
  }
  const query = queries[resourceType]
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
  const templates = useMemo(
    () => buildMarketplaceTemplates(agents.items, assistants.presets, i18n.language),
    [agents.items, assistants.presets, i18n.language]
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
  const renderCatalog = (type: Exclude<MarketplaceTab, 'plugin'>) => {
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
  const tab = TABS.find(({ id }) => id === resourceType)!
  return (
    <SettingsContentBody
      width="wide"
      className="min-h-0 flex-1 overflow-hidden"
      innerClassName="flex min-h-0 max-w-3xl flex-1 flex-col"
      data-testid="marketplace-page">
      <SegmentedControl
        aria-label={t('marketplace.resource_types')}
        className="shrink-0 self-center rounded-full [&_[data-slot=segmented-control-indicator]]:rounded-full"
        value={resourceType}
        onValueChange={selectResourceType}
        options={TABS.map(({ id, title }) => ({
          value: id,
          label: (
            <span className="px-1.5" data-testid={'marketplace-type-' + id}>
              {t(title)}
            </span>
          )
        }))}
      />
      <div className="mt-6 mb-5 shrink-0">
        <ExtensionsPageHeader title={t(tab.title)} description={t(tab.description)}>
          <ResourceCatalogSearchInput
            value={query}
            onValueChange={(value) => setQueries((current) => ({ ...current, [resourceType]: value }))}
            placeholder={t(tab.search)}
            aria-label={t(tab.search)}
            className="w-50 min-w-0 [&_input]:h-8.5 [&_input]:rounded-full"
          />
          {resourceType === 'agent' ? (
            <CreateAgentButton />
          ) : extensionsCtx ? (
            <ExtensionsAddMenu context={resourceType === 'plugin' ? 'plugins' : 'skills'}>
              {resourceType === 'plugin' ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    data-testid="extensions-add-more-sources"
                    onSelect={() =>
                      void navigate({ to: '/app/marketplace', search: { mcpView: 'sources' }, replace: true })
                    }>
                    <Compass className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    {t('marketplace.more_sources')}
                  </DropdownMenuItem>
                </>
              ) : null}
            </ExtensionsAddMenu>
          ) : null}
        </ExtensionsPageHeader>
      </div>

      <main className="@container flex min-h-0 min-w-0 flex-1 flex-col">
        {resourceType === 'plugin' ? (
          moreMcpSources ? (
            <>
              <MarketplaceFilterBar>
                <Button
                  size="sm"
                  variant="ghost"
                  className="-ml-2 gap-1 px-2 font-normal text-muted-foreground"
                  onClick={() => selectResourceType('plugin')}>
                  <ChevronLeft className="size-4" aria-hidden />
                  {t('settings.plugins.back')}
                </Button>
              </MarketplaceFilterBar>
              <ScrollArea
                className="@container -mt-[3px] -mr-4 -ml-3 min-h-0 flex-1"
                contentProps={{ className: 'pt-[3px] pr-4 pb-4 pl-3' }}>
                <MarketplaceMcpSources
                  query={deferredQuery}
                  providerKey={mcpProvider}
                  onProviderChange={(providerKey) =>
                    void navigate({
                      to: '/app/marketplace',
                      search: { mcpView: 'sources', mcpProvider: providerKey },
                      replace: true
                    })
                  }
                />
              </ScrollArea>
            </>
          ) : (
            <MarketplacePlugins query={deferredQuery} />
          )
        ) : (
          <>
            {resourceType === 'skill' ? (
              <MarketplaceFilterBar>
                {skillSourceId ? (
                  <div className="flex-1" />
                ) : (
                  <MarketplaceCategoryFilter
                    categories={skillCategories.order}
                    category={curatedSkillCategory}
                    onCategoryChange={setSkillCategory}
                    categoryLabel={(domain) =>
                      MARKETPLACE_CATEGORY_KEYS[domain] ? t(MARKETPLACE_CATEGORY_KEYS[domain]) : domain
                    }
                  />
                )}
                {skillSourceMenu}
              </MarketplaceFilterBar>
            ) : null}
            {/* Negative margins with matching padding leave hover grounds and focus halos room inside the clip. */}
            <div
              key={resourceType + ':' + (skillSourceId ?? '')}
              className="-mt-[3px] -mr-4 -ml-3 flex min-h-0 flex-1 flex-col overflow-hidden pt-[3px] pl-3">
              {registrySource ? (
                <ScrollArea
                  className="@container -mt-[3px] -ml-3 min-h-0 flex-1"
                  contentProps={{ className: 'pt-[3px] pr-4 pb-4 pl-3' }}>
                  <h2 className="mb-1 text-sm font-medium">{t('settings.skills.title')}</h2>
                  {renderCatalog(resourceType)}
                </ScrollArea>
              ) : (
                renderCatalog(resourceType)
              )}
            </div>
          </>
        )}
      </main>
    </SettingsContentBody>
  )
}
