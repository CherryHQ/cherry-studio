import { ChevronDown, Plus, RefreshCw, Rss, Settings2, X } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { AddSubscriptionDialog } from '@renderer/components/extensions/AddSubscriptionDialog'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { useExitPresence } from '@renderer/hooks/useExitPresence'
import { ipcApi } from '@renderer/ipc'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'

import { SKILL_REGISTRY_SOURCES } from './registrySkills'

/** Source picker for the skill catalog, with refresh and remove for custom subscriptions. */
export function SkillSourceMenu({
  sourceId,
  onSelect,
  onRefresh,
  refreshing,
  active
}: {
  sourceId: string | null
  onSelect: (id: string | null) => void
  onRefresh: () => void
  refreshing: boolean
  active: boolean
}) {
  const { t } = useTranslation()
  const extensionsCtx = useOptionalExtensionsContext()
  const [sources] = usePreference('ui.marketplace.skill_sources')
  const [adding, setAdding] = useState(false)
  const addDialog = useExitPresence(active && adding ? true : null)
  const [removeId, setRemoveId] = useState<string | null>(null)
  const [removing, setRemoving] = useState(false)
  const addRef = useRef<HTMLButtonElement>(null)
  useLayoutEffect(
    () => () => {
      setAdding(false)
      setRemoveId(null)
    },
    []
  )
  const sourceLabel = (id: string | null) =>
    id === null
      ? t('marketplace.curated')
      : id === 'claude-plugins.dev'
        ? 'claude-plugins'
        : (sources.find((source) => source.id === id)?.name ?? id)
  const currentLabel = sourceLabel(sourceId)
  return (
    <div className="flex shrink-0 items-center gap-1">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            ref={addRef}
            size="sm"
            variant="ghost"
            className="h-7 max-w-56 shrink-0 gap-1.5 rounded-full px-2.5 text-xs font-medium"
            aria-label={t('marketplace.subscription.source_menu', { name: currentLabel })}>
            <Rss className="size-3.5 text-muted-foreground" aria-hidden />
            <span className="truncate">{currentLabel}</span>
            <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56">
          <DropdownMenuRadioGroup value={sourceId ?? ''} onValueChange={(value) => onSelect(value || null)}>
            {[null, ...SKILL_REGISTRY_SOURCES, ...sources.map((source) => source.id)].map((id) => (
              <DropdownMenuRadioItem key={id ?? ''} value={id ?? ''}>
                <span className="truncate">{sourceLabel(id)}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setAdding(true)}>
            <Plus className="size-3.5 text-muted-foreground" aria-hidden />
            {t('marketplace.subscription.add')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {!SKILL_REGISTRY_SOURCES.some((source) => source === sourceId) && sourceId ? (
        <>
          <Button
            variant="ghost"
            size="icon-sm"
            className="shrink-0 rounded-full text-muted-foreground"
            onClick={onRefresh}
            disabled={refreshing}
            title={t('marketplace.subscription.refresh')}
            aria-label={t('marketplace.subscription.refresh')}>
            <RefreshCw className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className="shrink-0 rounded-full text-muted-foreground"
            onClick={() => setRemoveId(sourceId)}
            title={t('marketplace.subscription.remove')}
            aria-label={t('marketplace.subscription.remove')}>
            <X className="size-3.5" />
          </Button>
        </>
      ) : null}
      {!extensionsCtx && (
        <Button size="sm" variant="ghost" className="shrink-0" onClick={() => openRoute('/app/marketplace/skills')}>
          <Settings2 className="size-4" />
          {t('plugins.manage_skills')}
        </Button>
      )}
      {addDialog.isPresent ? (
        <AddSubscriptionDialog
          open={active && adding}
          onClose={() => setAdding(false)}
          onAdded={onSelect}
          onReturnFocus={() => addRef.current?.focus()}
        />
      ) : null}
      {active ? (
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
          onConfirm={async () => {
            if (!removeId) return false
            setRemoving(true)
            try {
              await ipcApi.request('skill.subscription.remove', { sourceId: removeId })
              if (sourceId === removeId) onSelect(null)
              setRemoveId(null)
              return true
            } catch {
              toast.error(t('common.delete_failed'))
              return false
            } finally {
              setRemoving(false)
            }
          }}
        />
      ) : null}
    </div>
  )
}
