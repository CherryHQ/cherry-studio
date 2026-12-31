import { useNavigate } from '@tanstack/react-router'
import { BadgeCheck, Download, ExternalLink, Plug } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Skeleton
} from '@cherrystudio/ui'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { OfficialPluginInstaller } from '@renderer/components/extensions/OfficialPluginInstaller'
import { ipcApi } from '@renderer/ipc'
import { openExternalWebsite } from '@renderer/services/website'
import { formatFileSize } from '@renderer/utils/file'
import type { OfficialPluginRelease } from '@shared/ipc/schemas/plugin'

import { MarketplaceEmpty, MarketplaceError, MarketplaceGrid, MarketplaceSkeleton } from './MarketplaceComponents'
import { MarketplacePluginDetails } from './MarketplacePluginDetails'

export function useMarketplacePlugins(enabled: boolean) {
  const { i18n } = useTranslation()
  const language = i18n.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  const extensions = useOptionalExtensionsContext()
  // The catalog includes install and update actions, which depend on local package versions.
  const installed = extensions?.pluginsCatalog
    .filter((plugin) => !plugin.builtin)
    .map(({ id, version, official }) => [id, version, official?.digest, official?.pending?.version])
  return useSWR(
    enabled && extensions?.pluginsCatalogStatus !== 'loading' ? ['plugin.official.list', language, installed] : null,
    () => ipcApi.request('plugin.official.list', { language }),
    { revalidateOnFocus: false, revalidateOnReconnect: false, shouldRetryOnError: false, revalidateIfStale: false }
  )
}

function getReleaseName({ manifest, introduction, pluginId }: OfficialPluginRelease) {
  return manifest?.display.displayName?.trim() || introduction?.title.trim() || pluginId
}

function PluginCard({
  release,
  refreshing,
  onDownload
}: {
  release: OfficialPluginRelease
  refreshing: boolean
  onDownload: () => void
}) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const [failedLogo, setFailedLogo] = useState<string>()
  const [open, setOpen] = useState(false)
  const { pluginId, introduction, manifest, version, base, tarballLength, managed, logoDataUrl } = release
  const title = getReleaseName(release)
  const description = introduction?.summary ?? manifest?.display.shortDescription
  const source = t('extensions.install.official.title')
  const localizedDescription = i18n.language.toLowerCase().startsWith('zh')
    ? description
    : manifest?.display.shortDescription || description
  const icon =
    logoDataUrl && failedLogo !== logoDataUrl ? (
      <img
        src={logoDataUrl}
        alt={title}
        decoding="async"
        onError={() => setFailedLogo(logoDataUrl)}
        className="size-10 shrink-0 rounded-lg object-contain [color-scheme:light] dark:[color-scheme:dark]"
      />
    ) : (
      <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-background-subtle text-muted-foreground">
        <Plug className="size-5" />
      </div>
    )
  const action = managed ? (
    <Button
      size="sm"
      variant="outline"
      onClick={() => void navigate({ to: '/app/marketplace/plugins/$pluginId', params: { pluginId } })}>
      {t('marketplace.plugin.manage')}
    </Button>
  ) : (
    <Button
      size="sm"
      variant="outline"
      disabled={refreshing}
      onClick={() => {
        setOpen(false)
        onDownload()
      }}>
      <Download className="size-3.5" />
      {t('common.download')}
    </Button>
  )
  const guides = introduction && (
    <div className="-mx-1.5 flex flex-wrap">
      <Button
        size="sm"
        variant="ghost"
        className="h-7 gap-1 px-1.5 text-xs"
        onClick={() => void openExternalWebsite(introduction.readme)}>
        {t('marketplace.plugin.readme')}
        <ExternalLink className="size-3" />
      </Button>
      <Button
        size="sm"
        variant="ghost"
        className="h-7 gap-1 px-1.5 text-xs"
        onClick={() => void openExternalWebsite(introduction.changelog)}>
        {t('marketplace.plugin.changelog')}
        <ExternalLink className="size-3" />
      </Button>
    </div>
  )

  return (
    <article
      aria-label={title}
      className="relative isolate flex h-full min-w-0 flex-col gap-3 rounded-xl border border-border-subtle p-4 transition-colors focus-within:bg-accent/50 hover:bg-accent/50">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {icon}
          <div className="flex min-w-0 flex-col items-start gap-1">
            <h3 className="text-sm font-medium wrap-anywhere">
              {manifest ? (
                <Button
                  variant="ghost"
                  aria-haspopup="dialog"
                  className="h-auto min-h-0 p-0 text-left whitespace-normal after:absolute after:inset-0 after:rounded-xl after:content-[''] hover:bg-transparent"
                  onClick={() => setOpen(true)}>
                  {title}
                </Button>
              ) : (
                title
              )}
            </h3>
            <Badge variant="info" className="gap-1 px-1.5 py-0 text-xs">
              <BadgeCheck />
              {source}
            </Badge>
          </div>
        </div>
        <div className="relative z-10">{action}</div>
      </div>
      {description && <p className="line-clamp-3 text-sm wrap-anywhere">{description}</p>}
      <div className="mt-auto flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="wrap-anywhere">
          {base && base.version + ' → '}
          {version} · {formatFileSize(tarballLength)}
        </span>
        {guides && <div className="relative z-10">{guides}</div>}
      </div>
      {manifest && (
        <Dialog open={open} onOpenChange={setOpen}>
          <MarketplacePluginDetails manifest={manifest} icon={icon} source={source} summary={localizedDescription}>
            {guides}
            {action}
          </MarketplacePluginDetails>
        </Dialog>
      )}
    </article>
  )
}

export function MarketplacePlugins({
  query,
  catalog
}: {
  query: string
  catalog: ReturnType<typeof useMarketplacePlugins>
}) {
  const { t } = useTranslation()
  const extensions = useOptionalExtensionsContext()
  const [target, setTarget] = useState<OfficialPluginRelease>()
  const [installing, setInstalling] = useState(false)
  const { data, error, isValidating, mutate } = catalog
  const filter = query.trim().toLowerCase()
  const items = (data ?? [])
    .filter(({ pluginId, introduction, manifest }) => {
      const display = manifest?.display
      return [
        pluginId,
        introduction?.title,
        introduction?.summary,
        display?.displayName,
        display?.shortDescription,
        display?.developerName,
        ...(display?.keywords ?? [])
      ].some((text) => text?.toLowerCase().includes(filter))
    })
    .map((release) => ({ id: release.pluginId, release }))

  function installed() {
    setTarget(undefined)
    setInstalling(false)
    void mutate().catch(() => {})
    void extensions?.refreshPluginsCatalog()
  }

  return (
    <>
      {error ? (
        <MarketplaceError
          message={t('extensions.install.official.unavailable')}
          retry={() => mutate().catch(() => {})}
        />
      ) : !data ? (
        <MarketplaceSkeleton count={4}>
          <div className="space-y-4 rounded-xl border border-border-subtle p-4">
            <div className="flex items-center gap-3">
              <Skeleton className="size-10 rounded-lg" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-3 w-1/3" />
                <Skeleton className="h-3 w-14" />
              </div>
              <Skeleton className="h-7 w-16" />
            </div>
            <div className="space-y-2">
              <Skeleton className="h-3 w-full" />
              <Skeleton className="h-3 w-2/3" />
            </div>
            <div className="flex h-7 items-center justify-between">
              <Skeleton className="h-2.5 w-20" />
              <Skeleton className="h-2.5 w-1/3" />
            </div>
          </div>
        </MarketplaceSkeleton>
      ) : data.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t('extensions.install.official.empty')}
        </p>
      ) : items.length === 0 ? (
        <MarketplaceEmpty />
      ) : (
        <MarketplaceGrid
          items={items}
          renderItem={({ release }) => (
            <PluginCard release={release} refreshing={isValidating} onDownload={() => setTarget(release)} />
          )}
        />
      )}
      <Dialog
        open={!!target}
        onOpenChange={(open) => {
          if (!open && !installing) setTarget(undefined)
        }}>
        {target && (
          <DialogContent className="max-h-[80vh] overflow-y-auto" closeOnOverlayClick={!installing}>
            <DialogHeader>
              <DialogTitle>{t('extensions.install.official.title')}</DialogTitle>
              <DialogDescription>{t('extensions.install.official.hint')}</DialogDescription>
            </DialogHeader>
            <OfficialPluginInstaller
              release={target}
              displayName={getReleaseName(target)}
              installing={installing}
              setInstalling={setInstalling}
              onCancel={() => setTarget(undefined)}
              onInstalled={installed}
            />
          </DialogContent>
        )}
      </Dialog>
    </>
  )
}
