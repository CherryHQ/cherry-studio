import { ExternalLink } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button } from '@cherrystudio/ui'
import { openExternalWebsite } from '@renderer/services/website'
import type { PluginManifestPreview } from '@shared/ipc/schemas/plugin'

import {
  MarketplaceDetailBody,
  MarketplaceDetailContent,
  MarketplaceDetailFooter,
  MarketplaceDetailHeader,
  MarketplaceDetailProperties
} from './MarketplaceComponents'

export function MarketplacePluginDetails({
  manifest,
  summary,
  icon,
  source,
  children
}: {
  manifest: PluginManifestPreview
  summary?: string
  icon?: ReactNode
  source?: string
  children?: ReactNode
}) {
  const { t } = useTranslation()
  const { display, version, engines, hostAccess } = manifest
  const description = summary || display.shortDescription
  const links = [
    { label: t('settings.plugins.infoWebsite'), url: display.websiteUrl },
    { label: t('marketplace.view_repository'), url: display.repository },
    { label: t('settings.plugins.infoPrivacyPolicy'), url: display.privacyPolicyUrl },
    { label: t('settings.plugins.infoTermsOfService'), url: display.termsOfServiceUrl }
  ]

  return (
    <MarketplaceDetailContent size="lg">
      <MarketplaceDetailHeader
        name={display.displayName}
        description={description || display.displayName}
        type={source ?? t('settings.plugins.title')}
        icon={icon}>
        {display.developerName && <p className="truncate text-xs text-muted-foreground">{display.developerName}</p>}
      </MarketplaceDetailHeader>
      <MarketplaceDetailBody>
        {description && <p className="text-sm text-pretty wrap-anywhere">{description}</p>}
        {display.keywords?.length ? (
          <div className="flex flex-wrap gap-1">
            {[...new Set(display.keywords)].map((word) => (
              <Badge key={word} variant="secondary" className="max-w-full truncate">
                {word}
              </Badge>
            ))}
          </div>
        ) : null}
        <MarketplaceDetailProperties
          items={[
            { label: t('marketplace.version'), value: version ?? '' },
            { label: t('marketplace.plugin.desktop'), value: engines?.cherry ?? '' },
            { label: t('marketplace.plugin.sdk'), value: engines?.sdk ?? '' },
            { label: t('settings.plugins.infoLicense'), value: display.license ?? '' }
          ]}
        />
        {hostAccess?.length ? (
          <div className="space-y-2">
            <h3 className="text-sm font-medium">{t('extensions.install.official.access')}</h3>
            <ul className="divide-y divide-border-subtle">
              {[...new Set(hostAccess)].map((permission) => {
                const labelKey = `extensions.install.official.permissions.${permission}`
                return (
                  <li
                    key={permission}
                    className="flex flex-wrap items-baseline justify-between gap-x-2 py-1.5 text-sm wrap-anywhere">
                    <span>{t(labelKey, { defaultValue: '' })}</span>
                    <code className="text-xs text-muted-foreground">{permission}</code>
                  </li>
                )
              })}
            </ul>
          </div>
        ) : null}
        {links.some(({ url }) => url) && (
          <div className="-mx-2 flex flex-wrap">
            {links.map(
              ({ label, url }) =>
                url && (
                  <Button key={label} variant="ghost" size="sm" onClick={() => void openExternalWebsite(url)}>
                    {label}
                    <ExternalLink className="size-3" />
                  </Button>
                )
            )}
          </div>
        )}
      </MarketplaceDetailBody>
      {children && <MarketplaceDetailFooter>{children}</MarketplaceDetailFooter>}
    </MarketplaceDetailContent>
  )
}
