import { Plus, RefreshCw, Settings2, X } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ConfirmDialog, ScrollArea } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { AddSubscriptionDialog } from '@renderer/components/extensions/AddSubscriptionDialog'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { useExitPresence } from '@renderer/hooks/useExitPresence'
import { ipcApi } from '@renderer/ipc'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'

import { SKILL_REGISTRY_SOURCES } from './RegistrySkillsCatalog'

export function SkillSubscriptionBar({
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
  return (
    <div className="flex shrink-0 items-center gap-2 py-2 pr-4">
      {/* A negative margin with matching padding leaves focus halos 3px of room inside the clip. */}
      <ScrollArea
        orientation="horizontal"
        className="-m-[3px] min-w-0 flex-1"
        contentProps={{ className: 'flex! items-center gap-2 p-[3px]' }}
        aria-label={t('marketplace.subscription.sources')}>
        <Button
          size="sm"
          variant="ghost"
          className={cn(
            'h-7 shrink-0 rounded-full px-3 text-xs',
            sourceId === null ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'
          )}
          aria-pressed={sourceId === null}
          onClick={() => onSelect(null)}>
          {t('marketplace.curated')}
        </Button>
        {SKILL_REGISTRY_SOURCES.map((source) => (
          <Button
            key={source}
            size="sm"
            variant="ghost"
            className={cn(
              'h-7 shrink-0 rounded-full px-3 text-xs',
              sourceId === source
                ? 'bg-accent font-medium text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            )}
            aria-pressed={sourceId === source}
            onClick={() => onSelect(source)}>
            {source === 'claude-plugins.dev' ? 'claude-plugins' : source}
          </Button>
        ))}
        <Button
          ref={addRef}
          size="icon-sm"
          variant="ghost"
          className="size-7 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
          title={t('marketplace.subscription.add')}
          aria-label={t('marketplace.subscription.add')}
          onClick={() => setAdding(true)}>
          <Plus className="size-3.5" />
        </Button>
        {sources.map((source) => (
          <Button
            key={source.id}
            size="sm"
            variant="ghost"
            className={cn(
              'h-7 max-w-48 shrink-0 rounded-full px-3 text-xs',
              sourceId === source.id
                ? 'bg-accent font-medium text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            )}
            title={source.name}
            aria-pressed={sourceId === source.id}
            onClick={() => onSelect(source.id)}>
            <span className="truncate">{source.name}</span>
          </Button>
        ))}
      </ScrollArea>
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
