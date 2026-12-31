import { ExternalLink, Settings2 } from 'lucide-react'
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@cherrystudio/ui'
import { ProviderAvatarPrimitive } from '@renderer/components/ProviderAvatar'
import { useExitPresence } from '@renderer/hooks/useExitPresence'
import { useMcpServers } from '@renderer/hooks/useMcpServer'
import { openExternalWebsite } from '@renderer/services/website'
import {
  getProviderDisplayName,
  MCP_MARKETS,
  MCP_PROVIDER_ENTRIES,
  type McpProviderKey
} from '@renderer/utils/mcpDiscovery'

import { MarketplaceCard, MarketplaceEmpty, MarketplaceGrid } from './MarketplaceComponents'
import MarketplaceMcpProvider from './MarketplaceMcpProvider'
import { providers as providerConfigs } from './providers/config'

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

/** Provider accounts and third-party sites that MCP servers can be added from. */
export function MarketplaceMcpSources({
  query,
  providerKey,
  onProviderChange
}: {
  query: string
  providerKey?: McpProviderKey
  onProviderChange: (key?: McpProviderKey) => void
}) {
  const { t } = useTranslation()
  const { mcpServers } = useMcpServers()
  const trigger = useRef<HTMLButtonElement | null>(null)
  const selectedProvider = providerConfigs.find((provider) => provider.key === providerKey)
  const providerPresence = useExitPresence(selectedProvider ?? null)
  const keyword = query.trim().toLocaleLowerCase()
  const matches = (values: string[]) => values.join(' ').toLocaleLowerCase().includes(keyword)
  const providers = MCP_PROVIDER_ENTRIES.filter((provider) => matches([getProviderDisplayName(provider, t)]))
  const markets = MCP_MARKETS.filter((market) => matches([market.name, t(market.descriptionKey)]))
  return (
    <>
      <Dialog open={Boolean(selectedProvider)} onOpenChange={(open) => !open && onProviderChange()}>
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
            <MarketplaceMcpProvider provider={providerPresence.value} existingServers={mcpServers} />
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
