import { useNavigate, useSearch } from '@tanstack/react-router'
import { Bot, Puzzle, RefreshCw, Settings2, ToolCase } from 'lucide-react'
import { useDeferredValue, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea } from '@cherrystudio/ui'
import { ExtensionsAddMenu } from '@renderer/components/extensions/ExtensionsAddMenu'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { McpLogo } from '@renderer/components/icons/SvgIcon'
import { ResourceCatalogSearchInput } from '@renderer/components/resourceCatalog/ResourceCatalogSearchInput'
import { SettingsContentBody } from '@renderer/components/SettingsPrimitives'
import { useAgentCatalogPresets } from '@renderer/hooks/useAgentCatalogPresets'
import { buildAssistantCatalogTabs, useAssistantCatalogPresets } from '@renderer/hooks/useAssistantCatalogPresets'
import { useBuiltinMcpCatalog } from '@renderer/hooks/useBuiltinMcpCatalog'
import type { MarketplaceResourceType, MarketplaceView } from '@renderer/types/marketplace'

import { MarketplaceCategoryFilter, MarketplaceFilterBar } from './MarketplaceComponents'
import { MARKETPLACE_CATEGORY_KEYS, MIN_SKILL_CATEGORY_SIZE, rankMarketplaceCategories } from './marketplaceLabels'
import { MarketplaceMcp } from './MarketplaceMcp'
import { MarketplacePlugins, useMarketplacePlugins } from './MarketplacePlugins'
import { MarketplaceSkills } from './MarketplaceSkills'
import { buildCherryAssistantEntry, buildMarketplaceTemplates } from './marketplaceTemplateCatalog'
import { MarketplaceTemplates } from './MarketplaceTemplates'
import { SKILL_REGISTRY_SOURCES } from './registrySkills'
import { RegistrySkillsCatalog } from './RegistrySkillsCatalog'
import { SkillSourceMenu } from './SkillSourceMenu'
import { useMarketplace } from './useMarketplace'

const RESOURCE_TYPES = [
  { id: 'skill', label: 'marketplace.type.skill', icon: ToolCase },
  { id: 'agent', label: 'marketplace.type.agent', icon: Bot },
  { id: 'mcp', label: 'marketplace.type.mcp', icon: McpLogo },
  { id: 'plugin', label: 'settings.plugins.title', icon: Puzzle }
] as const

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
  const normalizedSearchType = searchType && searchType !== 'all' ? searchType : undefined
  const resourceType: MarketplaceResourceType = mcpView || mcpProvider ? 'mcp' : (normalizedSearchType ?? 'skill')
  const normalizedSearchSource =
    searchSource === undefined ? undefined : searchSource === 'curated' ? null : searchSource
  const [localSourceId, setLocalSourceId] = useState<string | null>(normalizedSearchSource ?? null)
  const sourceId = normalizedSearchSource !== undefined ? normalizedSearchSource : localSourceId
  const [queries, setQueries] = useState<Record<MarketplaceResourceType, string>>({
    skill: '',
    agent: '',
    mcp: '',
    plugin: ''
  })
  const [templateCategory, setTemplateCategory] = useState('')
  const [skillCategory, setSkillCategory] = useState('')
  const moreMcpSources = mcpView === 'sources' || Boolean(mcpProvider)
  const selectResourceType = (type: MarketplaceResourceType) => {
    void navigate({
      to: '/app/marketplace',
      search: type === 'mcp' ? { mcpView: moreMcpSources ? 'sources' : 'curated' } : type === 'skill' ? {} : { type },
      replace: true
    })
  }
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
  const plugins = useMarketplacePlugins(resourceType === 'plugin')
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
  const renderCatalog = (type: MarketplaceResourceType) => {
    if (type === 'plugin') return <MarketplacePlugins catalog={plugins} query={deferredQuery} />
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
      innerClassName="flex min-h-0 flex-1 flex-col gap-3 px-4"
      data-testid="marketplace-page">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
        <nav className="flex flex-wrap items-center gap-x-6 gap-y-1" aria-label={t('marketplace.resource_types')}>
          {RESOURCE_TYPES.map(({ id, label, icon: Icon }) => (
            <Button
              key={id}
              variant="ghost"
              size="sm"
              aria-pressed={id === resourceType}
              onClick={() => selectResourceType(id)}
              data-testid={'marketplace-type-' + id}
              className="h-8 px-0 text-base font-semibold text-muted-foreground hover:bg-transparent hover:text-foreground aria-pressed:text-foreground">
              <Icon className="size-4.5" strokeWidth={1.8} />
              <span>{t(label)}</span>
            </Button>
          ))}
        </nav>

        <div className="ml-auto flex max-w-80 min-w-0 flex-1 basis-56 items-center justify-end gap-2">
          <ResourceCatalogSearchInput
            value={query}
            onValueChange={(value) => setQueries((current) => ({ ...current, [resourceType]: value }))}
            placeholder={t('marketplace.search_placeholder')}
            aria-label={t('marketplace.search_placeholder')}
            className="min-w-0 flex-1"
          />
          {resourceType === 'plugin' && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t('common.refresh')}
              disabled={plugins.isValidating}
              onClick={() => void plugins.mutate().catch(() => {})}>
              <RefreshCw className={plugins.isValidating ? 'size-4 motion-safe:animate-spin' : 'size-4'} />
            </Button>
          )}
          {extensionsCtx && (resourceType === 'skill' || resourceType === 'mcp') ? (
            <ExtensionsAddMenu context={resourceType === 'mcp' ? 'mcp' : 'skills'} />
          ) : null}
        </div>
      </div>

      <main className="@container flex min-h-0 min-w-0 flex-1 flex-col">
        {resourceType === 'skill' ? (
          <MarketplaceFilterBar>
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
          <MarketplaceFilterBar>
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
          className="-mt-[3px] -mr-4 -ml-[3px] flex min-h-0 flex-1 flex-col overflow-hidden pt-[3px] pl-[3px]">
          {resourceType === 'agent' || (resourceType === 'skill' && !registrySource) ? (
            renderCatalog(resourceType)
          ) : (
            <ScrollArea
              className="@container -mt-[3px] -ml-[3px] min-h-0 flex-1"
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
