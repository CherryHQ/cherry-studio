import { useNavigate, useSearch } from '@tanstack/react-router'
import { Settings2 } from 'lucide-react'
import { useDeferredValue, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea, Tabs, TabsList, TabsTrigger } from '@cherrystudio/ui'
import { ExtensionsAddMenu } from '@renderer/components/extensions/ExtensionsAddMenu'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { AgentImportPopup } from '@renderer/components/popups/AgentImportPopup'
import { ResourceCatalogSearchInput } from '@renderer/components/resourceCatalog/ResourceCatalogSearchInput'
import { SettingsContentBody, SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { useAgentCatalogPresets } from '@renderer/hooks/useAgentCatalogPresets'
import { useAssistantCatalogPresets } from '@renderer/hooks/useAssistantCatalogPresets'
import { useBuiltinMcpCatalog } from '@renderer/hooks/useBuiltinMcpCatalog'
import type { MarketplaceResourceType, MarketplaceView } from '@renderer/types/marketplace'

import { MarketplaceCategoryFilter } from './MarketplaceComponents'
import { MARKETPLACE_CATEGORY_KEYS, MIN_SKILL_CATEGORY_SIZE, rankMarketplaceCategories } from './marketplaceLabels'
import { MarketplaceMcp } from './MarketplaceMcp'
import { MarketplaceSkills } from './MarketplaceSkills'
import { buildMarketplaceTemplates } from './marketplaceTemplateCatalog'
import { MarketplaceTemplates } from './MarketplaceTemplates'
import { SKILL_REGISTRY_SOURCES } from './registrySkills'
import { RegistrySkillsCatalog } from './RegistrySkillsCatalog'
import { SkillSourceMenu } from './SkillSourceMenu'
import { useMarketplace } from './useMarketplace'

// The Extensions sidebar picks the type; the page only names it.
const SEARCH_PLACEHOLDERS = {
  skill: 'marketplace.search.skill',
  agent: 'marketplace.search.agent',
  mcp: 'marketplace.search.mcp'
} as const satisfies Record<MarketplaceResourceType, string>

const RESOURCE_TITLES = {
  skill: 'settings.skills.title',
  agent: 'extensions.nav.agents',
  mcp: 'settings.mcp.shortTitle'
} as const satisfies Record<MarketplaceResourceType, string>

type MarketplaceSearchParams = {
  mcpView?: 'curated' | 'sources'
  mcpProvider?: 'bailian' | 'modelscope'
  source?: string
  type?: MarketplaceView
}

// Pill tabs matching the category filter, so Discover keeps one tab style.
const mcpTabsListClassName = 'h-auto shrink-0 justify-start gap-1 border-0 bg-transparent p-0'
const mcpTabClassName =
  'h-8 flex-none rounded-full px-3 py-0 font-normal text-muted-foreground shadow-none after:hidden hover:bg-accent/60 hover:text-foreground data-[state=active]:bg-accent data-[state=active]:font-medium data-[state=active]:text-foreground data-[state=active]:shadow-none dark:data-[state=active]:bg-accent'

export default function MarketplacePage() {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const extensionsCtx = useOptionalExtensionsContext()
  const searchParams: MarketplaceSearchParams = useSearch({ strict: false })
  const { mcpView, mcpProvider, source: searchSource, type: searchType } = searchParams
  const normalizedSearchType = searchType && searchType !== 'all' ? searchType : undefined
  const resourceType: MarketplaceResourceType = mcpView || mcpProvider ? 'mcp' : (normalizedSearchType ?? 'skill')
  const normalizedSearchSource =
    searchSource === undefined ? undefined : searchSource === 'curated' ? null : searchSource
  const [localSourceId, setLocalSourceId] = useState<string | null>(normalizedSearchSource ?? null)
  const sourceId = normalizedSearchSource !== undefined ? normalizedSearchSource : localSourceId
  const [queries, setQueries] = useState<Record<MarketplaceResourceType, string>>({
    skill: '',
    agent: '',
    mcp: ''
  })
  const [templateCategory, setTemplateCategory] = useState('')
  const [skillCategory, setSkillCategory] = useState('')
  const [creatingAgent, setCreatingAgent] = useState(false)
  const moreMcpSources = mcpView === 'sources' || Boolean(mcpProvider)
  const selectSkillSource = (next: string | null) => {
    setLocalSourceId(next)
    void navigate({
      to: '/app/marketplace',
      search: next ? { type: 'skill', source: next } : {},
      replace: true
    })
  }
  const query = queries[resourceType]
  const deferredQuery = useDeferredValue(query)
  const skillSourceId = resourceType === 'skill' ? sourceId : null
  const registrySource = SKILL_REGISTRY_SOURCES.find((source) => source === skillSourceId) ?? null
  const skills = useMarketplace(registrySource ? null : skillSourceId, !registrySource && resourceType === 'skill')
  const agents = useAgentCatalogPresets({ enabled: resourceType === 'agent' })
  // Tiny domains fold into Other so the filter row stays short; the rest follow catalog size.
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
    () => buildMarketplaceTemplates(agents.items, assistants.presets, i18n.language),
    [agents.items, assistants.presets, i18n.language]
  )
  const categories = useMemo(
    () =>
      rankMarketplaceCategories(
        templates.flatMap((item) => item.groups),
        'other'
      ).order,
    [templates]
  )
  const renderCatalog = (type: MarketplaceResourceType) => {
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
        creatingBlank={creatingAgent}
        onCreatingBlankChange={setCreatingAgent}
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
      innerClassName="flex min-h-0 flex-1 flex-col"
      data-testid="marketplace-page">
      <SettingsPageHeader
        title={t(RESOURCE_TITLES[resourceType])}
        className="mb-3"
        actionLayout="toolbar"
        action={
          <>
            <ResourceCatalogSearchInput
              value={query}
              onValueChange={(value) => setQueries((current) => ({ ...current, [resourceType]: value }))}
              placeholder={t(SEARCH_PLACEHOLDERS[resourceType])}
              aria-label={t(SEARCH_PLACEHOLDERS[resourceType])}
              className="w-72 max-w-full"
            />
            {extensionsCtx ? (
              <ExtensionsAddMenu
                context={resourceType === 'skill' ? 'skills' : resourceType === 'mcp' ? 'mcp' : 'agents'}
                onCreateAgent={() => setCreatingAgent(true)}
                onImportAgent={() => void AgentImportPopup.show({})}
              />
            ) : null}
          </>
        }
      />

      <main className="@container flex min-h-0 min-w-0 flex-1 flex-col px-4">
        {resourceType === 'skill' ? (
          // Curated skills put the source picker in front of the category pills it scopes.
          skillSourceId ? (
            <div className="mb-3 -ml-3 flex shrink-0 items-center pr-4">{skillSourceMenu}</div>
          ) : (
            <MarketplaceCategoryFilter
              className="-ml-3"
              leading={skillSourceMenu}
              categories={skillCategories.order}
              category={curatedSkillCategory}
              onCategoryChange={setSkillCategory}
              categoryLabel={(domain) =>
                MARKETPLACE_CATEGORY_KEYS[domain] ? t(MARKETPLACE_CATEGORY_KEYS[domain]) : domain
              }
            />
          )
        ) : resourceType === 'mcp' ? (
          <div className="mb-3 flex shrink-0 items-center gap-2">
            <Tabs
              variant="line"
              value={moreMcpSources ? 'sources' : 'curated'}
              onValueChange={(value) =>
                void navigate({
                  to: '/app/marketplace',
                  search: { mcpView: value === 'sources' ? 'sources' : 'curated' },
                  replace: true
                })
              }>
              <TabsList className={mcpTabsListClassName}>
                <TabsTrigger value="curated" className={mcpTabClassName}>
                  {t('marketplace.curated')}
                </TabsTrigger>
                <TabsTrigger value="sources" className={mcpTabClassName}>
                  {t('marketplace.more_sources')}
                </TabsTrigger>
              </TabsList>
            </Tabs>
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
        ) : null}
        {/* Cards bleed 12px left so their text lines up with the title; the 3px padding keeps focus halos unclipped. */}
        <div
          key={resourceType + ':' + (skillSourceId ?? '') + ':' + moreMcpSources}
          className="-mt-[3px] -mr-4 -ml-[15px] flex min-h-0 flex-1 flex-col overflow-hidden pt-[3px] pl-[3px]">
          {resourceType === 'agent' || (resourceType === 'skill' && !registrySource) ? (
            renderCatalog(resourceType)
          ) : (
            <ScrollArea
              className="-mt-[3px] -ml-[3px] min-h-0 flex-1"
              contentProps={{ className: 'pt-[3px] pr-1 pb-4 pl-[3px]' }}>
              {renderCatalog(resourceType)}
            </ScrollArea>
          )}
        </div>
      </main>
    </SettingsContentBody>
  )
}
