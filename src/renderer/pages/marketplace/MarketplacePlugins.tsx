import { useNavigate } from '@tanstack/react-router'
import { BadgeCheck, Download, Plug } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Badge, Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@cherrystudio/ui'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { OfficialPluginInstaller } from '@renderer/components/extensions/OfficialPluginInstaller'
import { ipcApi } from '@renderer/ipc'
import { formatFileSize } from '@renderer/utils/file'
import type { OfficialPluginRelease } from '@shared/ipc/schemas/plugin'

import { MarketplaceCard, MarketplaceError, MarketplaceGrid, MarketplaceSkeleton } from './MarketplaceComponents'
import { MarketplacePluginDetails } from './MarketplacePluginDetails'

function getReleaseName({ manifest, introduction, pluginId }: OfficialPluginRelease) {
  return manifest?.display.displayName?.trim() || introduction?.title.trim() || pluginId
}

function isInstalledRelease({ managed, base }: OfficialPluginRelease) {
  return Boolean(managed || base)
}

function PluginCard({
  release,
  loadingAvailability,
  onDownload
}: {
  release: OfficialPluginRelease
  loadingAvailability: boolean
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
      disabled={loadingAvailability}
      onClick={() => {
        setOpen(false)
        onDownload()
      }}>
      <Download className="size-3.5" />
      {t('common.download')}
    </Button>
  )
  return (
    <article aria-label={title} className="h-full">
      <MarketplaceCard
        name={title}
        description={
          <span className="block truncate" title={description}>
            {description}
          </span>
        }
        icon={icon}
        onOpen={manifest ? () => setOpen(true) : undefined}
        opensDialog
        action={action}>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          <Badge variant="info" className="gap-1 px-1.5 py-0 text-xs">
            <BadgeCheck />
            {source}
          </Badge>
          <span className="wrap-anywhere">
            {base && base.version + ' → '}
            {version} · {formatFileSize(tarballLength)}
          </span>
        </div>
      </MarketplaceCard>
      {manifest && (
        <Dialog open={open} onOpenChange={setOpen}>
          <MarketplacePluginDetails manifest={manifest} icon={icon} source={source} summary={localizedDescription}>
            {action}
          </MarketplacePluginDetails>
        </Dialog>
      )}
    </article>
  )
}

export function MarketplacePlugins() {
  const { t, i18n } = useTranslation()
  const extensions = useOptionalExtensionsContext()
  const [target, setTarget] = useState<OfficialPluginRelease>()
  const [installing, setInstalling] = useState(false)
  const language = i18n.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  // The catalog includes install and update actions, which depend on local package versions.
  const installedVersions = extensions?.pluginsCatalog
    .filter((plugin) => !plugin.builtin)
    .map(({ id, version, official }) => [id, version, official?.digest, official?.pending?.version])
  const { data, error, isLoading, mutate } = useSWR(
    extensions?.pluginsCatalogStatus !== 'loading' ? ['plugin.official.list', language, installedVersions] : null,
    () => ipcApi.request('plugin.official.list', { language }),
    {
      dedupingInterval: 0,
      keepPreviousData: true,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      shouldRetryOnError: false
    }
  )
  const items = (data ?? [])
    .toSorted((left, right) => Number(isInstalledRelease(right)) - Number(isInstalledRelease(left)))
    .map((release) => ({ id: release.pluginId, release }))

  function installed() {
    setTarget(undefined)
    setInstalling(false)
    void mutate().catch(() => {})
    void extensions?.refreshPluginsCatalog()
  }

  return (
    <>
      {error && !data ? (
        <MarketplaceError
          message={t('extensions.install.official.unavailable')}
          retry={() => mutate().catch(() => {})}
        />
      ) : !data ? (
        <MarketplaceSkeleton count={4} />
      ) : data.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t('extensions.install.official.empty')}
        </p>
      ) : (
        <MarketplaceGrid
          items={items}
          renderItem={({ release }) => (
            <PluginCard release={release} loadingAvailability={isLoading} onDownload={() => setTarget(release)} />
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
