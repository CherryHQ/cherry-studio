import { ExternalLink, Eye, MousePointerClick, PanelsTopLeft, TriangleAlert } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, Alert, Badge, Button } from '@cherrystudio/ui'
import { PluginChangelogPreview } from '@renderer/components/extensions/PluginChangelogPreview'
import { openExternalWebsite } from '@renderer/services/website'
import type { OfficialPluginRelease, PluginChangelogEntry, PluginManifestPreview } from '@shared/ipc/schemas/plugin'

import {
  MarketplaceDetailBody,
  MarketplaceDetailContent,
  MarketplaceDetailFooter,
  MarketplaceDetailHeader
} from './MarketplaceComponents'

function permission(value: string, label: string, summary = label) {
  return { value, label, summary }
}

function PluginAccess({ engines, hostAccess }: Pick<PluginManifestPreview, 'engines' | 'hostAccess'>) {
  const { t } = useTranslation()
  const requested = new Set(hostAccess)
  const groups = [
    {
      label: t('marketplace.plugin.access.view'),
      Icon: Eye,
      permissions: [
        permission('agent.list', t('extensions.install.official.permissions.agent.list')),
        permission('workspace.list', t('extensions.install.official.permissions.workspace.list')),
        permission('agent.sessions.get', t('extensions.install.official.permissions.agent.sessions.get'))
      ]
    },
    {
      label: t('marketplace.plugin.access.actions'),
      Icon: MousePointerClick,
      permissions: [
        permission('agent.sessions.create', t('extensions.install.official.permissions.agent.sessions.create')),
        permission('agent.sessions.archive', t('extensions.install.official.permissions.agent.sessions.archive')),
        permission(
          'agent.context.provide',
          t('extensions.install.official.permissions.agent.context.provide'),
          t('marketplace.plugin.access.context')
        ),
        permission('agent.turns.submit', t('extensions.install.official.permissions.agent.turns.submit')),
        permission('model.generate', t('extensions.install.official.permissions.model.generate')),
        permission('model.image.generate', t('extensions.install.official.permissions.model.image.generate')),
        permission(
          'workspace.register',
          t('extensions.install.official.permissions.workspace.register'),
          t('marketplace.plugin.access.workspace')
        )
      ]
    },
    {
      label: t('marketplace.plugin.access.interface'),
      Icon: PanelsTopLeft,
      permissions: [
        permission(
          'agent.conversation.embed',
          t('extensions.install.official.permissions.agent.conversation.embed'),
          t('marketplace.plugin.access.conversation')
        )
      ]
    }
  ]
  const visible = groups
    .map((group) => ({ ...group, permissions: group.permissions.filter(({ value }) => requested.has(value)) }))
    .filter((group) => group.permissions.length > 0)
  const known = visible.flatMap((group) => group.permissions)
  const unknown = [...requested].filter((key) => !known.some(({ value }) => value === key))
  const details = [
    { label: t('marketplace.plugin.desktop'), value: engines?.cherry },
    { label: t('marketplace.plugin.sdk'), value: engines?.sdk },
    ...known
  ].filter(({ value }) => value)

  return (
    <>
      {requested.size > 0 && (
        <section className="@container space-y-3 text-sm">
          <h3 className="font-medium">{t('marketplace.plugin.access.title')}</h3>
          <dl className="space-y-2.5 wrap-anywhere">
            {visible.map(({ label, Icon, permissions }) => (
              <div key={label} className="grid gap-1 @sm:grid-cols-[1fr_3fr] @sm:gap-3">
                <dt className="flex items-start gap-1.5 text-muted-foreground">
                  <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
                  {label}
                </dt>
                <dd className="text-balance break-keep">{permissions.map(({ summary }) => summary).join(' · ')}</dd>
              </div>
            ))}
            {unknown.length > 0 && (
              <div className="space-y-1">
                <dt className="flex items-center gap-1.5 text-warning">
                  <TriangleAlert aria-hidden className="size-4 shrink-0" />
                  {t('marketplace.plugin.access.unknown')}
                </dt>
                <dd className="flex flex-wrap gap-x-2">
                  {unknown.map((key) => (
                    <code key={key} className="text-xs">
                      {key}
                    </code>
                  ))}
                </dd>
              </div>
            )}
          </dl>
        </section>
      )}
      {details.length > 0 && (
        <Accordion type="single" collapsible>
          <AccordionItem value="technical">
            <AccordionTrigger className="pt-3 pb-1 font-medium">{t('marketplace.plugin.technical')}</AccordionTrigger>
            <AccordionContent className="pb-0">
              <dl className="divide-y divide-border-subtle text-xs text-foreground">
                {details.map(({ label, value }) => (
                  <div key={label} className="flex flex-wrap items-baseline justify-between gap-x-2 py-1 wrap-anywhere">
                    <dt>{label}</dt>
                    <dd className="font-mono text-muted-foreground">{value}</dd>
                  </div>
                ))}
              </dl>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      )}
    </>
  )
}

type MarketplacePluginDetailsProps = (
  | { manifest: PluginManifestPreview; name?: string }
  | { manifest?: PluginManifestPreview; name: string }
) & {
  version?: string
  summary?: string
  icon?: ReactNode
  source?: string
  changelog?: readonly PluginChangelogEntry[]
  installedVersion?: string
  incompatible?: OfficialPluginRelease['incompatible']
  children?: ReactNode
}

export function MarketplacePluginDetails({
  manifest,
  name,
  version,
  summary,
  icon,
  source,
  changelog,
  installedVersion,
  incompatible,
  children
}: MarketplacePluginDetailsProps) {
  const { t } = useTranslation()
  const display = manifest?.display
  const resolvedName = display?.displayName?.trim() || name?.trim() || manifest?.name || ''
  const resolvedVersion = manifest?.version || version
  const description = summary || display?.shortDescription
  const links = display
    ? [
        { label: t('settings.plugins.infoWebsite'), url: display.websiteUrl },
        { label: t('marketplace.view_repository'), url: display.repository },
        { label: t('settings.plugins.infoPrivacyPolicy'), url: display.privacyPolicyUrl },
        { label: t('settings.plugins.infoTermsOfService'), url: display.termsOfServiceUrl }
      ]
    : []

  return (
    <MarketplaceDetailContent size="lg">
      <MarketplaceDetailHeader
        name={resolvedName}
        description={description || resolvedName}
        type={source ?? t('settings.plugins.title')}
        icon={icon}>
        {(display?.developerName || resolvedVersion || display?.license) && (
          <div className="mt-1 flex flex-wrap gap-x-3 text-xs wrap-anywhere text-muted-foreground">
            {display?.developerName && <span>{display.developerName}</span>}
            {resolvedVersion && (
              <span>
                {t('marketplace.version')} <span>{resolvedVersion}</span>
              </span>
            )}
            {display?.license && <span>{display.license}</span>}
          </div>
        )}
      </MarketplaceDetailHeader>
      <MarketplaceDetailBody>
        {incompatible && <Alert type="warning" showIcon description={t('marketplace.plugin.incompatibleNotice')} />}
        {description && <p className="text-sm text-pretty wrap-anywhere">{description}</p>}
        {display?.keywords?.length ? (
          <div className="flex flex-wrap gap-1">
            {[...new Set(display.keywords)].map((word) => (
              <Badge key={word} variant="secondary" className="max-w-full truncate">
                {word}
              </Badge>
            ))}
          </div>
        ) : null}
        {changelog && changelog.length > 0 && (
          <PluginChangelogPreview entries={changelog} installedVersion={installedVersion} />
        )}
        {manifest && <PluginAccess engines={manifest.engines} hostAccess={manifest.hostAccess} />}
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
