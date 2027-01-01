import { useNavigate, useSearch } from '@tanstack/react-router'
import { ChevronLeft, Compass } from 'lucide-react'
import { useDeferredValue, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, DropdownMenuItem, DropdownMenuSeparator } from '@cherrystudio/ui'
import { ExtensionsAddMenu } from '@renderer/components/extensions/ExtensionsAddMenu'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { ExtensionsPageHeader } from '@renderer/components/extensions/ExtensionsPageHeader'
import { ExtensionsScrollArea } from '@renderer/components/extensions/ExtensionsScrollArea'
import { ResourceCatalogSearchInput } from '@renderer/components/resourceCatalog/ResourceCatalogSearchInput'
import { SettingsContentBody } from '@renderer/components/SettingsPrimitives'
import { useAgentCatalogPresets } from '@renderer/hooks/useAgentCatalogPresets'
import { buildAssistantCatalogTabs, useAssistantCatalogPresets } from '@renderer/hooks/useAssistantCatalogPresets'
import type { MarketplaceResourceType, MarketplaceSearchParams } from '@renderer/types/marketplace'
import { getMarketplaceResourceType } from '@renderer/utils/extensionsRoute'

import { CreateAgentButton } from './CreateAgentButton'
import { MarketplaceCategoryFilter, MarketplaceFilterBar } from './MarketplaceComponents'
import { MARKETPLACE_CATEGORY_KEYS, MIN_SKILL_CATEGORY_SIZE, rankMarketplaceCategories } from './marketplaceLabels'
import { MarketplaceMcpSources } from './MarketplaceMcpSources'
import { MarketplacePlugins } from './MarketplacePlugins'
import { MarketplaceSkills } from './MarketplaceSkills'
import { buildCherryAssistantEntry, buildMarketplaceTemplates } from './marketplaceTemplateCatalog'
import { MarketplaceTemplates } from './MarketplaceTemplates'
import { SKILL_REGISTRY_SOURCES } from './registrySkills'
import { RegistrySkillsCatalog } from './RegistrySkillsCatalog'
import { SkillSourceMenu } from './SkillSourceMenu'
import { useMarketplace } from './useMarketplace'

const PAGES = {
  plugin: {
    title: 'settings.plugins.title',
    description: 'marketplace.tab_description.plugin',
    search: 'marketplace.search.plugin'
  },
  skill: {
    title: 'settings.skills.title',
    description: 'marketplace.tab_description.skill',
    search: 'marketplace.search.skill'
  },
  agent: {
    title: 'agent.sidebar_title',
    description: 'marketplace.tab_description.agent',
    search: 'marketplace.search.agent'
  }
} as const satisfies Record<MarketplaceResourceType, { title: string; description: string; search: string }>

export default function MarketplacePage() {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const extensionsCtx = useOptionalExtensionsContext()
  const searchParams: MarketplaceSearchParams = useSearch({ strict: false })
  const { mcpView, mcpProvider, source: searchSource } = searchParams
  const moreMcpSources = mcpView === 'sources' || Boolean(mcpProvider)
  const resourceType = getMarketplaceResourceType(searchParams)
  const normalizedSearchSource =
    searchSource === undefined ? undefined : searchSource === 'curated' ? null : searchSource
  const [localSourceId, setLocalSourceId] = useState<string | null>(normalizedSearchSource ?? null)
  const sourceId = normalizedSearchSource !== undefined ? normalizedSearchSource : localSourceId
  const [queries, setQueries] = useState<Record<MarketplaceResourceType, string>>({
    skill: '',
    agent: '',
    plugin: ''
  })
  const [templateCategory, setTemplateCategory] = useState('')
  const [skillCategory, setSkillCategory] = useState('')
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
  const renderCatalog = (type: Exclude<MarketplaceResourceType, 'plugin'>) => {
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
  const page = PAGES[resourceType]
  return (
    <SettingsContentBody
      width="wide"
      className="min-h-0 flex-1 overflow-hidden"
      innerClassName="flex min-h-0 max-w-3xl flex-1 flex-col"
      data-testid="marketplace-page">
      <div className="mt-6 mb-5 shrink-0">
        <ExtensionsPageHeader title={t(page.title)} description={t(page.description)}>
          <ResourceCatalogSearchInput
            value={query}
            onValueChange={(value) => setQueries((current) => ({ ...current, [resourceType]: value }))}
            placeholder={t(page.search)}
            aria-label={t(page.search)}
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

      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        {resourceType === 'plugin' ? (
          moreMcpSources ? (
            <>
              <MarketplaceFilterBar>
                <Button
                  size="sm"
                  variant="ghost"
                  className="-ml-2 gap-1 px-2 font-normal text-muted-foreground"
                  onClick={() => void navigate({ to: '/app/marketplace', search: { type: 'plugin' }, replace: true })}>
                  <ChevronLeft className="size-4" aria-hidden />
                  {t('settings.plugins.back')}
                </Button>
              </MarketplaceFilterBar>
              <ExtensionsScrollArea>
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
              </ExtensionsScrollArea>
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
            {registrySource ? (
              <ExtensionsScrollArea key={registrySource}>
                <h2 className="mb-1 text-sm font-medium">{t('settings.skills.title')}</h2>
                {renderCatalog(resourceType)}
              </ExtensionsScrollArea>
            ) : (
              // Negative margins with matching padding leave focus halos room inside the clip.
              <div
                key={resourceType + ':' + (skillSourceId ?? '')}
                className="-mt-[3px] -mr-(--extensions-page-scroll-offset) -ml-3 flex min-h-0 flex-1 flex-col pt-[3px] pl-3 [--extensions-page-scroll-offset:--spacing(4)]">
                {renderCatalog(resourceType)}
              </div>
            )}
          </>
        )}
      </main>
    </SettingsContentBody>
  )
}
