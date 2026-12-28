import { useNavigate } from '@tanstack/react-router'
import { Blocks, ChevronRight, Rss, Sparkles, Terminal, Trash2 } from 'lucide-react'
import { type KeyboardEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, ConfirmDialog, ScrollArea, Tooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import AppLogo from '@renderer/assets/images/logo.png'
import { ExtensionsAddMenu } from '@renderer/components/extensions/ExtensionsAddMenu'
import FallbackFavicon from '@renderer/components/icons/FallbackFavicon'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/components/settingsLayoutStyles'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentBody,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'

const BUILTIN_SOURCES = [
  {
    id: 'curated',
    title: 'Cherry Studio Curated',
    descriptionKey: 'extensions.sources.builtin_curated_desc',
    to: '/app/marketplace' as const
  },
  {
    id: 'skills.sh',
    title: 'skills.sh',
    descriptionKey: 'extensions.sources.builtin_skillssh_desc',
    to: '/app/marketplace' as const
  },
  {
    id: 'claude-plugins.dev',
    title: 'claude-plugins.dev',
    descriptionKey: 'extensions.sources.builtin_claudeplugins_desc',
    to: '/app/marketplace' as const
  },
  {
    id: 'clawhub.ai',
    title: 'clawhub.ai',
    descriptionKey: 'extensions.sources.builtin_clawhub_desc',
    to: '/app/marketplace' as const
  }
] as const

type BuiltinSourceId = (typeof BUILTIN_SOURCES)[number]['id']

function BuiltinSourceLogo({ id }: { id: BuiltinSourceId }) {
  return (
    <div className="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-background-subtle text-foreground">
      {id === 'curated' ? (
        <img src={AppLogo} alt="" className="size-full object-cover" aria-hidden />
      ) : (
        <FallbackFavicon
          hostname={id}
          alt=""
          fullBleed
          fallback={
            id === 'skills.sh' ? (
              <Terminal className="size-4" aria-hidden />
            ) : id === 'claude-plugins.dev' ? (
              <Blocks className="size-4" aria-hidden />
            ) : (
              <Sparkles className="size-4" aria-hidden />
            )
          }
        />
      )}
    </div>
  )
}

function activateRowOnKeyDown(event: KeyboardEvent<HTMLDivElement>, activate: () => void) {
  if (event.target !== event.currentTarget) return
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    activate()
  }
}

export function ExtensionsSourcesPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [sources] = usePreference('ui.marketplace.skill_sources')
  const [removeId, setRemoveId] = useState<string | null>(null)
  const [removing, setRemoving] = useState(false)
  const removeLabel = (name?: string) =>
    name ? `${t('marketplace.subscription.remove')}: ${name}` : t('marketplace.subscription.remove')

  const handleConfirmRemove = async () => {
    if (!removeId) return false
    setRemoving(true)
    try {
      await ipcApi.request('skill.subscription.remove', { sourceId: removeId })
      setRemoveId(null)
      return true
    } catch {
      toast.error(t('common.delete_failed'))
      return false
    } finally {
      setRemoving(false)
    }
  }

  return (
    <SettingsContentBody
      width="wide"
      className="min-h-0 flex-1 overflow-hidden"
      innerClassName="flex min-h-0 flex-1 flex-col">
      <SettingsPageHeader
        title={t('extensions.nav.sources')}
        help={t('extensions.sources.description')}
        actionLayout="toolbar"
        className="mb-5 shrink-0"
        action={<ExtensionsAddMenu context="sources" />}
      />

      <ScrollArea className="min-h-0 flex-1">
        {sources.length > 0 && (
          <SettingGroup variant="plain" className={settingsFlatGroupClassName}>
            <SettingTitle role="heading" aria-level={2}>
              {t('extensions.sources.custom_sources_title')}
            </SettingTitle>
            <SettingDivider className={settingsFlatDividerClassName} />
            <div role="list" aria-label={t('extensions.sources.custom_sources_title')}>
              {sources.map((source) => (
                <div key={source.id} role="listitem">
                  <SettingRow className="flex-nowrap gap-4 py-1">
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-background-subtle text-muted-foreground">
                        <Rss className="size-4" aria-hidden />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <SettingRowTitle className="block truncate text-sm font-medium">
                            {source.name}
                          </SettingRowTitle>
                          <Badge variant="secondary" className="shrink-0 px-1.5 py-px text-xs font-normal">
                            {t('extensions.sources.feed_badge')}
                          </Badge>
                        </div>
                        <p className="mt-0.5 truncate text-xs leading-4 text-muted-foreground">{source.url}</p>
                      </div>
                    </div>
                    <Tooltip content={t('marketplace.subscription.remove')} asChild>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={removeLabel(source.name)}
                        className="size-8 shrink-0 text-muted-foreground hover:text-destructive"
                        onClick={() => setRemoveId(source.id)}>
                        <Trash2 className="size-3.5" aria-hidden />
                      </Button>
                    </Tooltip>
                  </SettingRow>
                  <SettingDivider className={settingsFlatDividerClassName} />
                </div>
              ))}
            </div>
          </SettingGroup>
        )}

        <SettingGroup variant="plain" className={settingsFlatGroupClassName}>
          <SettingTitle role="heading" aria-level={2}>
            {t('extensions.sources.builtin_registries_title')}
          </SettingTitle>
          <SettingDivider className={settingsFlatDividerClassName} />
          <div role="list" aria-label={t('extensions.sources.builtin_registries_title')}>
            {BUILTIN_SOURCES.map((registry) => {
              const openRegistry = () => {
                void navigate({
                  to: registry.to,
                  search: { type: 'skill', source: registry.id }
                })
              }

              return (
                <div key={registry.id} role="listitem">
                  <SettingRow
                    role="button"
                    tabIndex={0}
                    aria-label={registry.title}
                    onClick={openRegistry}
                    onKeyDown={(event) => activateRowOnKeyDown(event, openRegistry)}
                    className="cursor-pointer flex-nowrap gap-4 bg-transparent py-1">
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <BuiltinSourceLogo id={registry.id} />
                      <div className="min-w-0 flex-1">
                        <SettingRowTitle className="block truncate text-sm font-medium">
                          {registry.title}
                        </SettingRowTitle>
                        <p className="mt-0.5 truncate text-xs leading-4 text-muted-foreground">
                          {t(registry.descriptionKey)}
                        </p>
                      </div>
                    </div>
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  </SettingRow>
                  <SettingDivider className={settingsFlatDividerClassName} />
                </div>
              )
            })}
          </div>
        </SettingGroup>
      </ScrollArea>

      <ConfirmDialog
        contentClassName="max-h-[90vh]"
        open={Boolean(removeId)}
        onOpenChange={(open) => {
          if (!open && !removing) setRemoveId(null)
        }}
        title={removeLabel(sources.find((source) => source.id === removeId)?.name)}
        description={t('marketplace.subscription.remove_description')}
        confirmText={t('marketplace.subscription.remove')}
        cancelText={t('common.cancel')}
        confirmLoading={removing}
        cancelDisabled={removing}
        onConfirm={handleConfirmRemove}
      />
    </SettingsContentBody>
  )
}
