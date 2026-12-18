import { useNavigate } from '@tanstack/react-router'
import { Blocks, ChevronRight, Rss, Sparkles, Terminal, Trash2 } from 'lucide-react'
import { type KeyboardEvent, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  ConfirmDialog,
  EmptyState,
  ScrollArea,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import AppLogo from '@renderer/assets/images/logo.png'
import { ExtensionsAddMenu } from '@renderer/components/extensions/ExtensionsAddMenu'
import { useExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import {
  ExtensionsRowAction,
  extensionsListGridClassName,
  extensionsListRowClassName,
  extensionsPillTabClassName,
  extensionsPillTabsListClassName
} from '@renderer/components/extensions/ExtensionsList'
import FallbackFavicon from '@renderer/components/icons/FallbackFavicon'
import { SettingRowTitle, SettingsContentBody, SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'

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
type SourcesTab = 'builtin' | 'custom'

function BuiltinSourceLogo({ id }: { id: BuiltinSourceId }) {
  return (
    <div className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-background-subtle text-foreground">
      {id === 'curated' ? (
        <img src={AppLogo} alt="" className="size-full object-cover" aria-hidden />
      ) : (
        <FallbackFavicon
          hostname={id}
          alt=""
          fullBleed
          fallback={
            id === 'skills.sh' ? (
              <Terminal className="size-5" aria-hidden />
            ) : id === 'claude-plugins.dev' ? (
              <Blocks className="size-5" aria-hidden />
            ) : (
              <Sparkles className="size-5" aria-hidden />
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
  const { openAddSource } = useExtensionsContext()
  const headerAddButtonRef = useRef<HTMLButtonElement>(null)
  const [sources] = usePreference('ui.marketplace.skill_sources')
  const [removeId, setRemoveId] = useState<string | null>(null)
  const [removing, setRemoving] = useState(false)
  const [activeTab, setActiveTab] = useState<SourcesTab>('builtin')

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
        className="mb-3"
        action={<ExtensionsAddMenu context="sources" triggerRef={headerAddButtonRef} />}
      />

      <Tabs
        variant="line"
        value={activeTab}
        onValueChange={(value) => setActiveTab(value as SourcesTab)}
        className="min-h-0 flex-1 gap-0">
        <TabsList className={cn(extensionsPillTabsListClassName, 'mx-4 mb-3')}>
          {(
            [
              ['builtin', t('extensions.sources.builtin_registries_title'), BUILTIN_SOURCES.length],
              ['custom', t('extensions.sources.custom_sources_title'), sources.length]
            ] as const
          ).map(([key, label, count]) => (
            <TabsTrigger key={key} value={key} className={cn(extensionsPillTabClassName, 'gap-1.5')}>
              <span>{label}</span>
              <span className="text-foreground-tertiary tabular-nums">{count}</span>
            </TabsTrigger>
          ))}
        </TabsList>

        <TabsContent value="builtin" className="mt-0 flex min-h-0 flex-col">
          <ScrollArea
            className="-mt-[3px] min-h-0 flex-1"
            contentProps={{ className: '@container px-4 pt-[3px] pb-4' }}>
            <div
              role="list"
              aria-label={t('extensions.sources.builtin_registries_title')}
              className={extensionsListGridClassName}>
              {BUILTIN_SOURCES.map((registry) => {
                const openRegistry = () => {
                  void navigate({
                    to: registry.to,
                    search: { type: 'skill', source: registry.id }
                  })
                }

                return (
                  <div key={registry.id} role="listitem" className="min-w-0">
                    <div
                      role="button"
                      tabIndex={0}
                      aria-label={registry.title}
                      onClick={openRegistry}
                      onKeyDown={(event) => activateRowOnKeyDown(event, openRegistry)}
                      className={cn(extensionsListRowClassName, 'flex items-center gap-3')}>
                      <BuiltinSourceLogo id={registry.id} />
                      <div className="min-w-0 flex-1">
                        <SettingRowTitle className="font-medium">{registry.title}</SettingRowTitle>
                        <p className="mt-0.5 truncate text-xs text-muted-foreground">{t(registry.descriptionKey)}</p>
                      </div>
                      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    </div>
                  </div>
                )
              })}
            </div>
          </ScrollArea>
        </TabsContent>

        <TabsContent value="custom" className="mt-0 flex min-h-0 flex-col">
          <ScrollArea
            className="-mt-[3px] min-h-0 flex-1"
            contentProps={{ className: '@container px-4 pt-[3px] pb-4' }}>
            {sources.length === 0 ? (
              <EmptyState
                title={t('extensions.sources.empty_custom_title')}
                description={t('extensions.sources.empty_custom_description')}
                actionLabel={t('marketplace.subscription.add')}
                onAction={() => openAddSource({ fallbackFocusTo: headerAddButtonRef.current })}
                className="min-h-64"
              />
            ) : (
              <div
                role="list"
                aria-label={t('extensions.sources.custom_sources_title')}
                className={extensionsListGridClassName}>
                {sources.map((source) => (
                  <div
                    key={source.id}
                    role="listitem"
                    className="group -mx-3 flex min-w-0 items-center gap-3 rounded-[14px] px-3 py-2.5 transition-colors hover:bg-accent">
                    <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-border-subtle bg-background-soft text-muted-foreground">
                      <Rss className="size-5" aria-hidden />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <SettingRowTitle className="truncate font-medium">{source.name}</SettingRowTitle>
                        <Badge variant="secondary" className="px-1.5 py-px text-xs font-normal">
                          {t('extensions.sources.feed_badge')}
                        </Badge>
                      </div>
                      <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">{source.url}</p>
                    </div>
                    <ExtensionsRowAction
                      label={t('marketplace.subscription.remove')}
                      aria-label={`${t('marketplace.subscription.remove')}: ${source.name}`}
                      className="hover:text-destructive"
                      onClick={() => setRemoveId(source.id)}>
                      <Trash2 aria-hidden />
                    </ExtensionsRowAction>
                  </div>
                ))}
              </div>
            )}
          </ScrollArea>
        </TabsContent>
      </Tabs>

      <ConfirmDialog
        contentClassName="max-h-[90vh]"
        open={Boolean(removeId)}
        onOpenChange={(open) => {
          if (!open && !removing) setRemoveId(null)
        }}
        title={t('marketplace.subscription.remove')}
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
