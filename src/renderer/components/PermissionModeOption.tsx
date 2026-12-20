import type { TFunction } from 'i18next'
import { CircleAlert, FolderPen, Hand, Route, ShieldAlert, ShieldCheck } from 'lucide-react'
import type { ReactNode } from 'react'
import { useEffect, useState } from 'react'

import {
  ConfirmDialog,
  FormControl,
  NormalTooltip,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import type { PermissionMode, PermissionModeCard } from '@renderer/types/agent'

/**
 * Shared presentation for the agent permission modes.
 *
 * Every surface that offers the modes (composer switcher, agent editor, channel
 * override) renders them from here so a mode always looks the same and the risky
 * one is always marked as such.
 */

const PERMISSION_MODE_ICONS: Record<PermissionMode, typeof Hand> = {
  default: Hand,
  plan: Route,
  acceptEdits: FolderPen,
  auto: ShieldCheck,
  bypassPermissions: ShieldAlert
}

export function PermissionModeIcon({ mode, size = 18 }: { mode: PermissionMode; size?: number }): ReactNode {
  const Icon = PERMISSION_MODE_ICONS[mode] ?? Hand
  return (
    <Icon
      size={size}
      className={mode === 'bypassPermissions' ? 'lucide-custom text-destructive' : 'text-muted-foreground'}
    />
  )
}

function getPermissionModeWarning(card: PermissionModeCard, t: TFunction) {
  return card.warningKey ? t(card.warningKey, card.warningFallback ?? '') : ''
}

function PermissionModeWarningIndicator({ dangerous }: { dangerous?: boolean }) {
  return (
    <CircleAlert aria-hidden className={cn('size-3.5 shrink-0', dangerous ? 'text-destructive' : 'text-warning')} />
  )
}

export function PermissionModeWarning({
  card,
  portalContainer,
  showTooltip = true,
  t
}: {
  card: PermissionModeCard
  portalContainer?: HTMLElement | null
  showTooltip?: boolean
  t: TFunction
}) {
  const warning = getPermissionModeWarning(card, t)
  if (!warning) return null

  const trigger = (
    <span
      aria-label={warning}
      className={cn(
        'inline-flex size-5 shrink-0 items-center justify-center rounded-sm',
        card.dangerous ? 'text-destructive' : 'text-warning'
      )}>
      <PermissionModeWarningIndicator dangerous={card.dangerous} />
    </span>
  )

  return showTooltip ? (
    <NormalTooltip
      content={warning}
      side="top"
      sideOffset={6}
      contentProps={{ portalContainer: portalContainer ?? undefined }}>
      {trigger}
    </NormalTooltip>
  ) : (
    trigger
  )
}

export function PermissionModeSelectItem({
  card,
  compact = false,
  portalContainer,
  t
}: {
  card: PermissionModeCard
  compact?: boolean
  portalContainer?: HTMLElement | null
  t: TFunction
}) {
  const warning = getPermissionModeWarning(card, t)
  const option = (
    <SelectItem
      value={card.mode}
      className={cn(
        '[&_.lucide-check]:text-muted-foreground! py-2 data-[state=checked]:bg-accent! data-[state=checked]:text-accent-foreground!',
        warning && 'pr-14 [&>span:first-child]:right-8!'
      )}>
      <div className="flex w-full min-w-0 items-center gap-2">
        <span className={cn('flex shrink-0 items-center justify-center', !compact && 'mx-1')}>
          <PermissionModeIcon mode={card.mode} size={compact ? 14 : 16} />
        </span>
        <PermissionModeOptionLabel card={card} t={t} withDescription={!compact} />
        {warning ? (
          <span className="absolute right-2 flex size-5 shrink-0 items-center justify-center">
            <PermissionModeWarningIndicator dangerous={card.dangerous} />
          </span>
        ) : null}
      </div>
    </SelectItem>
  )

  return warning ? (
    <NormalTooltip
      content={warning}
      side="right"
      sideOffset={8}
      contentProps={{ portalContainer: portalContainer ?? undefined, className: 'data-[state=closed]:hidden' }}>
      {option}
    </NormalTooltip>
  ) : (
    option
  )
}

export type FullAccessScopeKind = 'agent' | 'channel' | 'session'

/** Confirm Full Access for the selected scope before it applies. */
export function FullAccessConfirmDialog({
  open,
  onOpenChange,
  onConfirm,
  scopeName,
  scopeKind = 'agent',
  localHost = false,
  t
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => boolean | void
  scopeName?: string
  scopeKind?: FullAccessScopeKind
  localHost?: boolean
  t: TFunction
}) {
  const scopeLabelKey =
    scopeKind === 'channel'
      ? 'agent.settings.tooling.permissionMode.fullAccessConfirm.channelLabel'
      : 'agent.settings.tooling.permissionMode.fullAccessConfirm.agentLabel'
  const scopeFallback = scopeKind === 'channel' ? 'Channel' : 'Agent'

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('agent.settings.tooling.permissionMode.fullAccessConfirm.title', 'Enable Full Access?')}
      description={
        localHost
          ? t('local_agents.host_permission.bypass_description')
          : t(
              'agent.settings.tooling.permissionMode.fullAccessConfirm.description',
              'This applies to every folder and resource in the selected scope, including folders connected later. Most tools will run without asking first.'
            )
      }
      content={
        <div className="flex flex-col gap-2">
          {scopeKind === 'session' ? (
            <p className="text-sm">
              {t('agent.settings.permissionMode.session', 'Only this conversation')}
              {scopeName && ` · ${scopeName}`}
            </p>
          ) : scopeName ? (
            <p className="text-sm">
              <span className="text-muted-foreground">{t(scopeLabelKey, scopeFallback)}: </span>
              <span className="font-medium text-foreground">{scopeName}</span>
            </p>
          ) : null}
          {!localHost && (
            <p className="text-muted-foreground text-sm">
              {t(
                'agent.settings.tooling.permissionMode.fullAccessConfirm.protections',
                'Explicit safety blocks still apply, and you can switch back to another mode at any time.'
              )}
            </p>
          )}
        </div>
      }
      confirmText={t('agent.settings.tooling.permissionMode.fullAccessConfirm.confirm', 'Enable Full Access')}
      cancelText={t('common.cancel', 'Cancel')}
      destructive
      onConfirm={onConfirm}
    />
  )
}

export function PermissionModeSelect({
  cards,
  inherit,
  value,
  onValueChange,
  portalContainer,
  ariaLabel,
  scopeName,
  scopeKind = 'agent',
  standalone = false,
  compact = false,
  triggerClassName,
  t
}: {
  cards: PermissionModeCard[]
  inherit?: { label: string; onSelect: () => void }
  value: PermissionMode | undefined
  onValueChange: (value: PermissionMode) => void
  portalContainer: HTMLElement | null
  ariaLabel: string
  scopeName?: string
  scopeKind?: FullAccessScopeKind
  /** Rendered outside a react-hook-form field, so the trigger skips the `FormControl` wiring. */
  standalone?: boolean
  /** Single-line options without descriptions, for a pill in a settings list. */
  compact?: boolean
  triggerClassName?: string
  t: TFunction
}) {
  const selectedCard = cards.find((card) => card.mode === value)
  const trigger = (
    <SelectTrigger className={cn('h-9 w-full rounded-md', triggerClassName)} aria-label={ariaLabel}>
      <SelectValue>
        {selectedCard ? (
          <span className={cn('flex min-w-0 items-center gap-2', selectedCard.dangerous && 'text-destructive')}>
            <PermissionModeIcon mode={selectedCard.mode} size={16} />
            <span className="truncate">{t(selectedCard.titleKey, selectedCard.titleFallback)}</span>
          </span>
        ) : (
          inherit?.label
        )}
      </SelectValue>
    </SelectTrigger>
  )
  const [fullAccessPending, setFullAccessPending] = useState(false)

  // Any newer mode (local or from another window) wins; confirming must never apply a stale dialog.
  useEffect(() => {
    setFullAccessPending(false)
  }, [value])

  return (
    <>
      <Select
        value={value ?? 'inherit'}
        onValueChange={(next) => {
          // Radix's hidden native select can briefly emit an empty value while its dynamic options change.
          if (!next) return
          if (next === 'bypassPermissions' && value !== 'bypassPermissions') {
            setFullAccessPending(true)
            return
          }
          setFullAccessPending(false)
          if (next === 'inherit') inherit?.onSelect()
          else onValueChange(next as PermissionMode)
        }}>
        {standalone ? trigger : <FormControl>{trigger}</FormControl>}
        <SelectContent portalContainer={portalContainer} className={compact ? undefined : 'min-w-[360px]'}>
          {inherit && <SelectItem value="inherit">{inherit.label}</SelectItem>}
          {cards.map((card) => (
            <PermissionModeSelectItem
              key={card.mode}
              card={card}
              compact={compact}
              portalContainer={portalContainer}
              t={t}
            />
          ))}
        </SelectContent>
      </Select>
      <FullAccessConfirmDialog
        open={fullAccessPending}
        onOpenChange={setFullAccessPending}
        onConfirm={() => onValueChange('bypassPermissions')}
        scopeName={scopeName}
        scopeKind={scopeKind}
        t={t}
      />
    </>
  )
}

/**
 * Title + optional description for one mode. Warning copy belongs to the owning
 * interactive surface so it can be exposed without expanding every row.
 */
export function PermissionModeOptionLabel({
  card,
  t,
  withDescription = true
}: {
  card: PermissionModeCard
  t: TFunction
  withDescription?: boolean
}) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span
        className={cn(
          'truncate text-foreground',
          withDescription ? 'text-sm font-medium' : 'text-[13px] leading-4 font-normal',
          card.dangerous && 'text-destructive'
        )}>
        {t(card.titleKey, card.titleFallback)}
      </span>
      {withDescription ? (
        <span
          className={cn('truncate text-xs leading-4', card.dangerous ? 'text-destructive' : 'text-muted-foreground')}>
          {t(card.descriptionKey, card.descriptionFallback)}
        </span>
      ) : null}
    </div>
  )
}
