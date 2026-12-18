import { useNavigate, useSearch } from '@tanstack/react-router'
import { Bot, Settings2, Sparkles } from 'lucide-react'
import { useDeferredValue, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea } from '@cherrystudio/ui'
import { ExtensionsAddMenu } from '@renderer/components/extensions/ExtensionsAddMenu'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { McpLogo } from '@renderer/components/icons/SvgIcon'
import { ResourceCatalogSearchInput } from '@renderer/components/resourceCatalog/ResourceCatalogSearchInput'
import { useAgentCatalogPresets } from '@renderer/hooks/useAgentCatalogPresets'
import { buildAssistantCatalogTabs, useAssistantCatalogPresets } from '@renderer/hooks/useAssistantCatalogPresets'
import { useBuiltinMcpCatalog } from '@renderer/hooks/useBuiltinMcpCatalog'
import type { MarketplaceResourceType, MarketplaceView } from '@renderer/types/marketplace'
import { cn } from '@renderer/utils/style'

import { MarketplaceCategoryFilter } from './MarketplaceComponents'
import { MARKETPLACE_CATEGORY_KEYS } from './marketplaceLabels'
import { MarketplaceMcp } from './MarketplaceMcp'
import { MarketplaceSkills } from './MarketplaceSkills'
import { buildMarketplaceTemplates } from './marketplaceTemplateCatalog'
import { MarketplaceTemplates } from './MarketplaceTemplates'
import { RegistrySkillsCatalog } from './RegistrySkillsCatalog'
import { SkillSubscriptionBar } from './SkillSubscriptionBar'
import { useMarketplace } from './useMarketplace'

const RESOURCE_TYPES = [
  { id: 'skill', label: 'marketplace.type.skill', icon: Sparkles },
  { id: 'agent', label: 'marketplace.type.agent', icon: Bot },
  { id: 'mcp', label: 'marketplace.type.mcp', icon: McpLogo }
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
  const [selectedType, setSelectedType] = useState<MarketplaceResourceType>(normalizedSearchType ?? 'skill')
  const resourceType: MarketplaceResourceType = mcpView || mcpProvider ? 'mcp' : (normalizedSearchType ?? selectedType)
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
  const moreMcpSources = mcpView === 'sources' || Boolean(mcpProvider)
  const selectResourceType = (type: MarketplaceResourceType) => {
    setSelectedType(type)
    void navigate({
      to: '/app/marketplace',
      search: type === 'mcp' ? { mcpView: moreMcpSources ? 'sources' : 'curated' } : type === 'agent' ? { type } : {},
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
  const registrySource =
    skillSourceId === 'skills.sh' || skillSourceId === 'claude-plugins.dev' || skillSourceId === 'clawhub.ai'
      ? skillSourceId
      : null
  const skills = useMarketplace(registrySource ? null : skillSourceId, !registrySource && resourceType === 'skill')
  const agents = useAgentCatalogPresets({ enabled: resourceType === 'agent', keepSubscribed: true })
  const skillCategories = useMemo(
    () => [...new Set((skills.catalog.data ?? []).map((skill) => skill.domain).filter(Boolean))],
    [skills.catalog.data]
  )
  const curatedSkillCategory = !skillSourceId && skillCategories.includes(skillCategory) ? skillCategory : ''
  const assistants = useAssistantCatalogPresets({
    enabled: resourceType === 'agent',
    keepSubscribed: true
  })
  const mcp = useBuiltinMcpCatalog()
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
  const counts: Record<MarketplaceResourceType, number | null> = {
    skill: registrySource ? null : skillSourceId ? (skills.catalog.data?.length ?? null) : skills.curatedCount,
    agent:
      !agents.isLoaded ||
      !assistants.isLoaded ||
      agents.isLoading ||
      agents.error ||
      assistants.isLoading ||
      assistants.error
        ? null
        : templates.length,
    mcp: mcp.presets.length
  }
  const renderCatalog = (type: MarketplaceResourceType) => {
    if (type === 'skill' && registrySource)
      return <RegistrySkillsCatalog source={registrySource} query={deferredQuery} active />
    if (type === 'skill')
      return <MarketplaceSkills market={skills} query={deferredQuery} category={curatedSkillCategory} active />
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
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="marketplace-page">
      <div className="flex min-h-0 w-full flex-1 flex-col gap-3 px-6 pt-4">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
          <nav className="flex flex-wrap items-center gap-1" aria-label={t('marketplace.resource_types')}>
            {RESOURCE_TYPES.map(({ id, label, icon: Icon }) => (
              <Button
                key={id}
                variant="ghost"
                size="sm"
                aria-pressed={id === resourceType}
                onClick={() => selectResourceType(id)}
                data-testid={'marketplace-type-' + id}
                className={
                  'h-8 rounded-full px-3 text-sm ' +
                  (id === resourceType ? 'bg-accent text-foreground' : 'text-muted-foreground')
                }>
                <Icon className="size-3.5" strokeWidth={1.5} />
                <span>{t(label)}</span>
                <span className="text-foreground-tertiary text-xs font-normal tabular-nums">{counts[id] ?? '—'}</span>
              </Button>
            ))}
          </nav>

          <div className="flex min-w-0 flex-1 items-center justify-end gap-2">
            <ResourceCatalogSearchInput
              value={query}
              onValueChange={(value) => setQueries((current) => ({ ...current, [resourceType]: value }))}
              placeholder={t('marketplace.search_placeholder')}
              aria-label={t('marketplace.search_placeholder')}
              className="max-w-72 min-w-44 flex-1"
            />
            {extensionsCtx && resourceType !== 'agent' ? (
              <ExtensionsAddMenu context={resourceType === 'mcp' ? 'mcp' : 'skills'} />
            ) : null}
          </div>
        </div>

        <main className="@container flex min-h-0 min-w-0 flex-1 flex-col">
          {resourceType === 'skill' ? (
            <SkillSubscriptionBar
              sourceId={sourceId}
              active
              refreshing={skills.catalog.isValidating}
              onSelect={selectSkillSource}
              onRefresh={() => void skills.catalog.mutate().catch(() => {})}
            />
          ) : resourceType === 'mcp' ? (
            <div className="flex shrink-0 flex-wrap items-center gap-1.5 py-2">
              <Button
                size="sm"
                variant="ghost"
                className={cn(
                  'h-7 shrink-0 rounded-full px-3 text-xs',
                  !moreMcpSources
                    ? 'bg-accent font-medium text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                )}
                aria-pressed={!moreMcpSources}
                onClick={() =>
                  void navigate({ to: '/app/marketplace', search: { mcpView: 'curated' }, replace: true })
                }>
                {t('marketplace.curated')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className={cn(
                  'h-7 shrink-0 rounded-full px-3 text-xs',
                  moreMcpSources
                    ? 'bg-accent font-medium text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                )}
                aria-pressed={moreMcpSources}
                onClick={() =>
                  void navigate({ to: '/app/marketplace', search: { mcpView: 'sources' }, replace: true })
                }>
                {t('marketplace.more_sources')}
              </Button>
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
          {resourceType === 'skill' && !skillSourceId ? (
            <MarketplaceCategoryFilter
              categories={skillCategories}
              category={curatedSkillCategory}
              onCategoryChange={setSkillCategory}
              categoryLabel={(domain) =>
                MARKETPLACE_CATEGORY_KEYS[domain] ? t(MARKETPLACE_CATEGORY_KEYS[domain]) : domain
              }
            />
          ) : null}
          {/* Negative margins with matching padding leave focus halos 3px of room inside the clip. */}
          <div
            key={resourceType + ':' + (skillSourceId ?? '') + ':' + moreMcpSources}
            className="-mt-[3px] -mr-4 -ml-[3px] flex min-h-0 flex-1 flex-col overflow-hidden pt-[3px] pl-[3px]">
            {resourceType === 'agent' || (resourceType === 'skill' && !registrySource) ? (
              renderCatalog(resourceType)
            ) : (
              <ScrollArea
                className="-mt-[3px] -ml-[3px] min-h-0 flex-1"
                contentProps={{ className: 'pt-[3px] pr-5 pb-4 pl-[3px]' }}>
                {renderCatalog(resourceType)}
              </ScrollArea>
            )}
          </div>
        </main>
      </div>
    </div>
  )
}
