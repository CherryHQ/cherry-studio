import {
  BookOpen,
  BrainCircuit,
  Car,
  CodeXml,
  Database,
  ExternalLink,
  Film,
  Folder,
  Globe,
  GraduationCap,
  Loader2,
  NotebookPen,
  PackagePlus,
  Plus,
  Search,
  SearchCode,
  Settings2,
  Workflow,
  Wrench
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@cherrystudio/ui'
import { Dify } from '@cherrystudio/ui/icons/providers'
import automatioLogo from '@renderer/assets/images/mcp/automatio.svg'
import braveLogo from '@renderer/assets/images/mcp/brave.svg'
import brewserLogo from '@renderer/assets/images/mcp/brewser.svg'
import didiLogo from '@renderer/assets/images/mcp/didi.svg'
import lemongraphLogo from '@renderer/assets/images/mcp/lemongraph.svg'
import markdownregistryLogo from '@renderer/assets/images/mcp/markdownregistry.svg'
import qverisLogo from '@renderer/assets/images/mcp/qveris.webp'
import supabirdLogo from '@renderer/assets/images/mcp/supabird.svg'
import FallbackFavicon from '@renderer/components/icons/FallbackFavicon'
import { getIconDisplayConfig } from '@renderer/components/icons/iconDisplayConfig'
import { ProviderAvatarPrimitive } from '@renderer/components/ProviderAvatar'
import type { useBuiltinMcpCatalog } from '@renderer/hooks/useBuiltinMcpCatalog'
import { useExitPresence } from '@renderer/hooks/useExitPresence'
import { getBuiltInMcpServerDescriptionLabelKey } from '@renderer/i18n/label'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import {
  getProviderDisplayName,
  MCP_MARKETS,
  MCP_PROVIDER_ENTRIES,
  type McpProviderKey
} from '@renderer/utils/mcpDiscovery'
import type { McpServerPreset } from '@shared/data/presets/mcpServers'
import { BuiltinMcpServerNames } from '@shared/utils/mcp'

import {
  MarketplaceCard,
  MarketplaceCardAction,
  MarketplaceDetailBody,
  MarketplaceDetailFooter,
  MarketplaceDetailHeader,
  MarketplaceDetailContent,
  MarketplaceGrid,
  MarketplaceEmpty,
  MarketplaceError
} from './MarketplaceComponents'
import MarketplaceMcpProvider from './MarketplaceMcpProvider'
import { providers as providerConfigs } from './providers/config'

const builtinMcpIcons: Partial<Record<McpServerPreset['name'], LucideIcon>> = {
  [BuiltinMcpServerNames.flomo]: NotebookPen,
  [BuiltinMcpServerNames.qveris]: SearchCode,
  [BuiltinMcpServerNames.kling]: Film,
  [BuiltinMcpServerNames.klingCn]: Film,
  [BuiltinMcpServerNames.hypepaper]: GraduationCap,
  [BuiltinMcpServerNames.mcpAutoInstall]: PackagePlus,
  [BuiltinMcpServerNames.sequentialThinking]: Workflow,
  [BuiltinMcpServerNames.fetch]: Globe,
  [BuiltinMcpServerNames.memory]: BrainCircuit,
  [BuiltinMcpServerNames.filesystem]: Folder,
  [BuiltinMcpServerNames.braveSearch]: Search,
  [BuiltinMcpServerNames.difyKnowledge]: BookOpen,
  [BuiltinMcpServerNames.python]: CodeXml,
  [BuiltinMcpServerNames.didiMcp]: Car,
  [BuiltinMcpServerNames.nowledgeMem]: Database
}

const builtinMcpBrandAssets: Partial<Record<McpServerPreset['name'], string>> = {
  [BuiltinMcpServerNames.qveris]: qverisLogo,
  [BuiltinMcpServerNames.braveSearch]: braveLogo,
  [BuiltinMcpServerNames.didiMcp]: didiLogo,
  [BuiltinMcpServerNames.supabird]: supabirdLogo,
  [BuiltinMcpServerNames.markdownregistry]: markdownregistryLogo,
  [BuiltinMcpServerNames.automatio]: automatioLogo,
  [BuiltinMcpServerNames.brewser]: brewserLogo,
  [BuiltinMcpServerNames.lemongraph]: lemongraphLogo
}

const builtinMcpBrandFaviconHosts: Partial<Record<McpServerPreset['name'], string>> = {
  [BuiltinMcpServerNames.flomo]: 'flomoapp.com',
  [BuiltinMcpServerNames.nowledgeMem]: 'mem.nowledge.co'
}

function BuiltinMcpIcon({ name, large = false }: { name: McpServerPreset['name']; large?: boolean }) {
  const Icon = builtinMcpIcons[name] ?? Wrench
  const displayConfig = getIconDisplayConfig('mini-app', 'mcp')
  const brandAsset = builtinMcpBrandAssets[name]
  const brandHost = builtinMcpBrandFaviconHosts[name]
  const glyph =
    name === BuiltinMcpServerNames.difyKnowledge ? (
      <Dify className="size-full" aria-hidden />
    ) : brandAsset ? (
      <img src={brandAsset} alt="" className="size-full object-cover" aria-hidden />
    ) : brandHost ? (
      <FallbackFavicon
        hostname={brandHost}
        alt=""
        fullBleed
        fallback={<Icon className={large ? 'size-10' : 'size-7'} strokeWidth={1.75} />}
      />
    ) : (
      <Icon className={large ? 'size-10' : 'size-7'} strokeWidth={1.75} />
    )

  return (
    <span
      aria-hidden="true"
      className={`flex shrink-0 items-center justify-center overflow-hidden bg-muted text-foreground ${large ? 'size-14' : 'size-10'}`}
      style={{ borderRadius: displayConfig?.borderRadius }}>
      {glyph}
    </span>
  )
}

function McpSourceIcon({ logo, name }: { logo: string; name: string }) {
  return (
    <span aria-hidden="true" className="shrink-0">
      <ProviderAvatarPrimitive
        providerId={name}
        providerName={name}
        logo={logo}
        size={40}
        className="rounded-lg"
        displayContext="toolbar"
        artworkSize={32}
      />
    </span>
  )
}

export function MarketplaceMcp({
  catalog,
  query,
  preview = false,
  moreSources = false,
  providerKey,
  onProviderChange,
  active
}: {
  catalog: ReturnType<typeof useBuiltinMcpCatalog>
  query: string
  preview?: boolean
  moreSources?: boolean
  providerKey?: McpProviderKey
  onProviderChange: (key?: McpProviderKey) => void
  active: boolean
}) {
  const { t } = useTranslation()
  const [selected, setSelected] = useState<McpServerPreset | null>(null)
  useLayoutEffect(
    () => () => {
      setSelected(null)
    },
    []
  )
  const trigger = useRef<HTMLButtonElement | null>(null)
  const selectedProvider = providerConfigs.find((provider) => provider.key === providerKey)
  const providerPresence = useExitPresence(selectedProvider ?? null)
  const keyword = query.trim().toLocaleLowerCase()
  const description = useCallback(
    (server: McpServerPreset) => t(getBuiltInMcpServerDescriptionLabelKey(server.name)),
    [t]
  )
  const matches = (values: string[]) => values.join(' ').toLocaleLowerCase().includes(keyword)
  const visible = useMemo(() => {
    const matched = keyword
      ? catalog.presets.filter((preset) =>
          [preset.name, description(preset), preset.provider]
            .filter(Boolean)
            .join(' ')
            .toLocaleLowerCase()
            .includes(keyword)
        )
      : catalog.presets
    return (preview ? matched.slice(0, 6) : matched).map((preset) => ({ ...preset, id: preset.name }))
  }, [catalog.presets, description, keyword, preview])
  const busy = selected ? catalog.adding.has(selected.name) : false
  const configure = (id: string) => {
    setSelected(null)
    openRoute(`/app/marketplace/mcp/${encodeURIComponent(id)}`)
  }
  const add = async (preset: McpServerPreset) => {
    const existing = catalog.findInstalled(preset)
    if (existing) {
      configure(existing.id)
      return
    }
    try {
      const server = await catalog.add(preset)
      toast.success(t('settings.mcp.addSuccess'))
      if (preset.shouldConfig) configure(server.id)
    } catch (error) {
      toast.error(formatErrorMessageWithPrefix(error, t('settings.mcp.addError')))
    }
  }
  const action = (preset: McpServerPreset, installed: ReturnType<typeof catalog.findInstalled>, full = false) => {
    const adding = catalog.adding.has(preset.name)
    const label = t(installed ? 'marketplace.configure' : 'common.add')
    const Action = full ? Button : MarketplaceCardAction
    return (
      <Action
        size={full ? 'sm' : 'icon-sm'}
        aria-busy={adding}
        aria-label={label + ': ' + preset.name}
        title={label}
        disabled={catalog.isLoading || Boolean(catalog.error) || adding}
        onClick={() => void add(preset)}>
        {adding ? (
          <Loader2 className="size-4 animate-spin" />
        ) : installed ? (
          <Settings2 className="size-4" />
        ) : (
          <Plus className="size-4" />
        )}
        {full ? label : null}
      </Action>
    )
  }
  if (moreSources) {
    const providers = MCP_PROVIDER_ENTRIES.filter((provider) => matches([getProviderDisplayName(provider, t)]))
    const markets = MCP_MARKETS.filter((market) => matches([market.name, t(market.descriptionKey)]))
    return (
      <>
        <Dialog open={Boolean(selectedProvider) && active} onOpenChange={(open) => !open && onProviderChange()}>
          {providerPresence.value ? (
            <DialogContent
              className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0"
              showCloseButton={false}
              onCloseAutoFocus={(event) => {
                event.preventDefault()
                trigger.current?.focus()
              }}>
              <DialogTitle className="sr-only">{getProviderDisplayName(providerPresence.value, t)}</DialogTitle>
              <DialogDescription className="sr-only">{t('settings.mcp.providers')}</DialogDescription>
              <MarketplaceMcpProvider provider={providerPresence.value} existingServers={catalog.mcpServers} />
              <DialogFooter className="border-t border-border-subtle px-5 py-3.5">
                <Button variant="outline" onClick={() => onProviderChange()}>
                  {t('common.close')}
                </Button>
              </DialogFooter>
            </DialogContent>
          ) : null}
        </Dialog>
        {!providers.length && !markets.length && <MarketplaceEmpty />}
        {providers.length ? (
          <section className="mb-7">
            <h2 className="mb-3 text-sm font-medium">{t('settings.mcp.providers')}</h2>
            <MarketplaceGrid
              items={providers.map((provider) => ({ ...provider, id: provider.key }))}
              renderItem={(provider) => (
                <MarketplaceCard
                  name={getProviderDisplayName(provider, t)}
                  description={t('marketplace.manage_mcp')}
                  icon={<McpSourceIcon logo={provider.logo} name={getProviderDisplayName(provider, t)} />}
                  onOpen={(event) => {
                    trigger.current = event.currentTarget
                    onProviderChange(provider.key)
                  }}
                  action={
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t('marketplace.configure') + ': ' + getProviderDisplayName(provider, t)}
                      onClick={(event) => {
                        trigger.current = event.currentTarget
                        onProviderChange(provider.key)
                      }}
                      className="text-muted-foreground">
                      <Settings2 className="size-4" />
                    </Button>
                  }
                />
              )}
            />
          </section>
        ) : null}
        {markets.length ? (
          <section>
            <h2 className="mb-3 text-sm font-medium">{t('settings.mcp.marketplaces')}</h2>
            <MarketplaceGrid
              items={markets.map((market) => ({ ...market, id: market.url }))}
              renderItem={(market) => {
                return (
                  <MarketplaceCard
                    name={market.name}
                    description={t(market.descriptionKey)}
                    icon={<McpSourceIcon logo={market.logo} name={market.name} />}
                    onOpen={() => openExternalWebsite(market.url)}
                    action={
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={t('marketplace.open_website') + ': ' + market.name}
                        onClick={() => openExternalWebsite(market.url)}
                        className="text-muted-foreground">
                        <ExternalLink className="size-4" />
                      </Button>
                    }
                  />
                )
              }}
            />
          </section>
        ) : null}
      </>
    )
  }
  return (
    <>
      {catalog.error ? (
        <MarketplaceError retry={() => catalog.retry().catch(() => {})} />
      ) : !visible.length ? (
        <MarketplaceEmpty />
      ) : null}
      {!preview && visible.length > 0 && <h2 className="mb-3 text-sm font-medium">{t('settings.mcp.servers')}</h2>}
      <MarketplaceGrid
        items={visible}
        renderItem={(preset) => (
          <MarketplaceCard
            name={preset.name}
            description={description(preset)}
            icon={<BuiltinMcpIcon name={preset.name} />}
            onOpen={(event) => {
              trigger.current = event.currentTarget
              setSelected(preset)
            }}
            action={action(preset, catalog.findInstalled(preset))}
          />
        )}
      />
      <Dialog
        open={Boolean(selected) && active}
        onOpenChange={(open) => {
          if (!open && !busy) setSelected(null)
        }}>
        <MarketplaceDetailContent
          closeOnOverlayClick={!busy}
          onPointerDownOutside={(event) => busy && event.preventDefault()}
          onEscapeKeyDown={(event) => busy && event.preventDefault()}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            trigger.current?.focus()
          }}>
          {selected ? (
            <>
              <MarketplaceDetailHeader
                name={selected.name}
                description={description(selected)}
                type={t('marketplace.type.mcp')}
                icon={<BuiltinMcpIcon name={selected.name} large />}
              />
              <MarketplaceDetailBody>
                <p className="text-sm leading-6 break-words whitespace-pre-wrap text-muted-foreground">
                  {description(selected)}
                </p>
                {selected.shouldConfig ? <Badge variant="secondary">{t('settings.mcp.requiresConfig')}</Badge> : null}
                {selected.name === BuiltinMcpServerNames.filesystem ? (
                  <section className="space-y-2">
                    <h3 className="text-sm font-medium">{t('marketplace.mcp.configuration.title')}</h3>
                    <p className="text-sm leading-6 text-muted-foreground">
                      {t('marketplace.mcp.configuration.filesystem', {
                        arguments: t('settings.mcp.args'),
                        environment: t('settings.mcp.env')
                      })}
                    </p>
                    <pre className="overflow-x-auto rounded-lg border border-border-subtle bg-background-subtle px-3 py-2 text-xs">
                      <code>WORKSPACE_ROOT=/absolute/path/to/workspace</code>
                    </pre>
                  </section>
                ) : null}
              </MarketplaceDetailBody>
              <MarketplaceDetailFooter>
                {selected.reference ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-xs text-muted-foreground"
                    onClick={() => openExternalWebsite(selected.reference!)}>
                    <ExternalLink className="size-3.5" />
                    {t('marketplace.open_website')}
                  </Button>
                ) : (
                  <span />
                )}
                {action(selected, catalog.findInstalled(selected), true)}
              </MarketplaceDetailFooter>
            </>
          ) : null}
        </MarketplaceDetailContent>
      </Dialog>
    </>
  )
}
