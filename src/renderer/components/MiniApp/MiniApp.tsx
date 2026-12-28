import { Download, EyeOff, Grid2X2Plus, Grid2X2X, Info, LoaderCircle, Pencil, ShieldCheck, Trash2 } from 'lucide-react'
import type { FC, KeyboardEvent } from 'react'
import { memo, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog, IndicatorLight, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { loggerService } from '@logger'
import { CommandContextMenu, type MenuAction } from '@renderer/components/command'
import MiniAppIcon from '@renderer/components/icons/MiniAppIcon'
import { getMiniAppsLogoRef } from '@renderer/components/icons/miniAppsLogo'
import SidebarShortcutIcon from '@renderer/components/icons/SidebarShortcutIcon'
import MarqueeText from '@renderer/components/MarqueeText'
import { PendingPermissionsDialog } from '@renderer/components/MiniApp/PendingPermissionsDialog'
import { UpdateReviewDialog } from '@renderer/components/MiniApp/UpdateReviewDialog'
import { useExitPresence } from '@renderer/hooks/useExitPresence'
import { useMiniAppAttentionFor } from '@renderer/hooks/useMiniAppAttention'
import { useMiniAppUpdate } from '@renderer/hooks/useMiniAppUpdate'
import { useSidebarAvailable } from '@renderer/hooks/useSidebarAvailable'
import { ipcApi } from '@renderer/ipc'
import { type InlineErrorDetailInput, toastAppError } from '@renderer/services/AppErrorDetailService'
import { toast } from '@renderer/services/toast'
import { ErrorCode, isDataApiError, toDataApiError } from '@shared/data/api/errors'
import type { MiniApp, MiniAppStatus } from '@shared/data/types/miniApp'

import MiniAppDetailPanel from './MiniAppDetailPanel'

interface Props {
  app: MiniApp
  onClick?: () => void
  onOpen: (appId: string, displayName: string, icon?: string) => void
  onEditCustom?: (appId: string) => void
  onUpdateStatus: (appId: string, status: MiniAppStatus) => Promise<unknown>
  onHide: (appId: string) => Promise<unknown>
  onRemoveCustom: (appId: string) => Promise<unknown>
  onToggleSidebarFavorite: (appId: string) => void
  openActions?: readonly MenuAction[]
  isPinned: boolean
  isSidebarFavorite: boolean
  isOpened: boolean
  isActive: boolean
  size?: number
  isLast?: boolean
  variant?: 'default' | 'launchpad' | 'launchpad-compact' | 'launchpad-overlay'
  /** Renders the tile as unavailable: not activatable, not in the tab order. */
  disabled?: boolean
}

const logger = loggerService.withContext('App')

const MiniApp: FC<Props> = ({
  app,
  onClick,
  onOpen,
  onEditCustom,
  onUpdateStatus,
  onHide,
  onRemoveCustom,
  onToggleSidebarFavorite,
  openActions,
  isPinned,
  isSidebarFavorite,
  isOpened,
  isActive,
  size = 60,
  isLast,
  variant = 'default',
  disabled = false
}) => {
  const sidebarAvailable = useSidebarAvailable()
  const { t } = useTranslation()
  // The dot WITH its reasons: hover says why, the menu offers the action.
  const attention = useMiniAppAttentionFor(app.appId)
  const updating = attention?.updating ?? null
  // The dot means "something to do"; an update in flight is shown by the wedge instead.
  const needsAttention = attention !== undefined && updating === null
  /**
   * One list, two consumers: the tooltip a pointer user hovers, and the badge's accessible
   * name. The dot is the only place "a permission is waiting" is surfaced on this screen, so
   * leaving its meaning to hover leaves keyboard and screen-reader users without it.
   */
  const attentionReasons = attention
    ? [
        updating
          ? t('miniApp.attention.updating', {
              version: updating.version,
              percent: updating.fraction === null ? '…' : Math.round(updating.fraction * 100)
            })
          : attention.updateVersion
            ? t('miniApp.attention.update', { version: attention.updateVersion })
            : null,
        attention.pendingPermissions.length > 0
          ? t('miniApp.attention.pending', { count: attention.pendingPermissions.length })
          : null
      ].filter((line): line is string => line !== null)
    : []
  const update = useMiniAppUpdate(app.appId, { name: app.name })
  const [pendingOpen, setPendingOpen] = useState(false)
  const [pendingBusy, setPendingBusy] = useState(false)
  // In the dialog, not a toast: the dialog traps focus, so a toast's Details is out of keyboard reach.
  const [pendingFailure, setPendingFailure] = useState<InlineErrorDetailInput | null>(null)
  // Bumped on dismissal or unmount: Escape closes the dialog mid-request, and a late failure then needs the toast.
  const pendingSessionRef = useRef(0)
  useEffect(
    () => () => {
      pendingSessionRef.current++
    },
    []
  )
  const [removeConfirmOpen, setRemoveConfirmOpen] = useState(false)
  const [detailOpen, setDetailOpen] = useState(false)
  const [removingCustom, setRemovingCustom] = useState(false)
  const { isPresent: detailPresent } = useExitPresence(detailOpen ? true : null)
  const { value: updateOffer } = useExitPresence(update.offer)
  const currentPendingLeaves =
    pendingOpen && attention && attention.pendingPermissions.length > 0 ? attention.pendingPermissions : null
  const { value: pendingLeaves } = useExitPresence(currentPendingLeaves)
  // Calculate display name
  const displayName = isLast ? t('settings.miniApps.custom.title') : app.nameKey ? t(app.nameKey) : app.name

  const handleClick = () => {
    if (disabled) return
    onOpen(app.appId, displayName, app.logoSrc ?? app.logo)
    onClick?.()
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Enter' && e.key !== ' ') return
    e.preventDefault()
    handleClick()
  }
  const hasBuiltinIcon = getMiniAppsLogoRef(app.logo || undefined) !== undefined
  const overlay = variant === 'launchpad-overlay'
  const compact = variant === 'launchpad-compact'
  const isLaunchpad = variant !== 'default'
  const activationProps = isLaunchpad
    ? ({
        onKeyDown: handleKeyDown,
        // Keyboard users must not be able to reach or activate a disabled
        // tile — `pointer-events-none` alone only stops the mouse.
        tabIndex: disabled ? -1 : 0,
        role: 'button',
        'aria-disabled': disabled || undefined,
        'aria-label': displayName
      } as const)
    : {}

  const reportFailure = (fallbackKey: string) => (err: unknown) => {
    const e = toDataApiError(err)
    if (isDataApiError(e)) {
      logger.error('mutation failed', { code: e.code, message: e.message })
    } else {
      logger.error('mutation failed', err as Error)
    }
    // A stale tile (deleted in another window) is not a validation slip: name it and keep Details.
    const stale = e.code === ErrorCode.NOT_FOUND
    if (e.isClientError && !stale) {
      toast.error({ title: t(fallbackKey), description: e.message, data: { suppressDetail: true } })
      return
    }
    toastAppError(t(stale ? 'miniApp.error.not_found' : fallbackKey), e, {
      source: 'miniapp',
      operation: 'miniapp.update_status',
      recordId: app.appId
    })
  }

  const togglePinLabel = isPinned ? t('miniApp.remove_from_launchpad') : t('miniApp.add_to_launchpad')

  const handleTogglePin = () => {
    const nextStatus = isPinned ? 'enabled' : 'pinned'
    onUpdateStatus(app.appId, nextStatus).catch(reportFailure(isPinned ? 'miniApp.unpin_failed' : 'miniApp.pin_failed'))
  }

  const handleToggleSidebarFavorite = () => {
    onToggleSidebarFavorite(app.appId)
  }

  const handleHide = () => {
    onHide(app.appId).catch(reportFailure('miniApp.hide_failed'))
  }

  const handleRemoveCustom = async () => {
    setRemovingCustom(true)
    try {
      await onRemoveCustom(app.appId)
      toast.success(t('settings.miniApps.custom.remove_success'))
    } catch (error) {
      if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) {
        toast.warning(t('miniApp.error.not_found'))
      } else {
        toastAppError(t('settings.miniApps.custom.remove_error'), error, {
          source: 'miniapp',
          operation: 'miniapp.remove_custom',
          recordId: app.appId
        })
      }
      logger.error('Failed to remove custom mini app:', error as Error)
    } finally {
      setRemovingCustom(false)
    }
  }

  const answerPending = async (route: 'mini_app.grant.approve_pending' | 'mini_app.grant.snooze_pending') => {
    const session = pendingSessionRef.current
    const operation =
      route === 'mini_app.grant.approve_pending' ? 'miniapp.grant.approve_pending' : 'miniapp.grant.snooze_pending'
    setPendingBusy(true)
    setPendingFailure(null)
    try {
      await ipcApi.request(route, { appId: app.appId })
      if (session === pendingSessionRef.current) setPendingOpen(false)
    } catch (error) {
      const message = t('miniApp.detail.action_failed')
      if (session === pendingSessionRef.current) {
        setPendingFailure({ error, message, source: 'miniapp', operation, recordId: app.appId })
      } else {
        toastAppError(message, error, { source: 'miniapp', operation, recordId: app.appId })
      }
    } finally {
      if (session === pendingSessionRef.current) setPendingBusy(false)
    }
  }

  const icon = isLaunchpad ? (
    <div className="mini-app-icon-clip flex size-full items-center justify-center overflow-hidden rounded-[inherit]">
      <MiniAppIcon size={size} app={app} appearance="plain" />
    </div>
  ) : (
    <MiniAppIcon size={size} app={app} appearance="avatar" />
  )

  const contextMenuItems: MenuAction[] = [
    ...(openActions ?? []),
    {
      type: 'command',
      id: 'mini-app.toggle-pin',
      label: togglePinLabel,
      icon: isPinned ? <Grid2X2X size={14} /> : <Grid2X2Plus size={14} />,
      run: handleTogglePin
    },
    ...(sidebarAvailable
      ? [
          {
            type: 'command' as const,
            id: 'mini-app.toggle-sidebar-favorite',
            label: t(isSidebarFavorite ? 'miniApp.remove_from_sidebar' : 'miniApp.add_to_sidebar'),
            icon: <SidebarShortcutIcon size={14} pinned={isSidebarFavorite} />,
            run: handleToggleSidebarFavorite
          }
        ]
      : []),
    ...(!isPinned
      ? ([
          {
            type: 'command',
            id: 'mini-app.hide',
            label: t('miniApp.sidebar.hide.title'),
            icon: <EyeOff size={14} />,
            run: handleHide
          }
        ] satisfies MenuAction[])
      : []),
    ...(updating
      ? ([
          {
            type: 'command',
            id: 'mini-app.updating',
            label: t('miniApp.menu.updating'),
            icon: <LoaderCircle size={14} className="motion-safe:animate-spin" />,
            enabled: false,
            run: () => undefined
          }
        ] satisfies MenuAction[])
      : attention?.updateVersion
        ? ([
            {
              type: 'command',
              id: 'mini-app.update',
              label: t('miniApp.menu.update', { version: attention.updateVersion }),
              icon: <Download size={14} />,
              // A fresh check, never the dot's token: the dot may be hours old and its token expired.
              run: () => void update.check()
            }
          ] satisfies MenuAction[])
        : []),
    ...(attention && attention.pendingPermissions.length > 0
      ? ([
          {
            type: 'command',
            id: 'mini-app.grant-pending',
            label: t('miniApp.menu.grant_pending'),
            icon: <ShieldCheck size={14} />,
            run: () => setPendingOpen(true)
          }
        ] satisfies MenuAction[])
      : []),
    ...(app.kind === 'app'
      ? ([
          {
            type: 'command',
            id: 'mini-app.detail',
            label: t('miniApp.detail.open'),
            icon: <Info size={14} />,
            run: () => setDetailOpen(true)
          }
        ] satisfies MenuAction[])
      : []),
    // Installed apps also have a null `presetMiniAppId`, but the service refuses to edit
    // or delete them — offering the items would only produce an error toast.
    ...(app.kind === 'site' && app.presetMiniAppId == null
      ? ([
          ...(onEditCustom
            ? ([
                {
                  type: 'command',
                  id: 'mini-app.edit-custom',
                  label: t('common.edit'),
                  icon: <Pencil size={14} />,
                  run: () => onEditCustom(app.appId)
                }
              ] satisfies MenuAction[])
            : []),
          {
            type: 'command',
            id: 'mini-app.remove-custom',
            label: t('common.delete'),
            icon: <Trash2 size={14} />,
            destructive: true,
            run: () => setRemoveConfirmOpen(true)
          }
        ] satisfies MenuAction[])
      : [])
  ]

  return (
    <>
      <CommandContextMenu
        location="resource.context"
        target={{ resourceId: app.appId }}
        contributions={contextMenuItems}>
        <div
          className={cn(
            'flex flex-col items-center justify-center overflow-hidden outline-none',
            disabled ? 'cursor-default' : 'cursor-pointer',
            isLaunchpad
              ? 'bg-transparent hover:[&_.mini-app-icon-frame]:bg-accent focus-visible:[&_.mini-app-icon-frame]:border-ring focus-visible:[&_.mini-app-icon-frame]:bg-accent'
              : 'min-h-[85px]',
            isLaunchpad && !overlay && 'pt-1',
            isLaunchpad && (overlay ? 'w-[92px] gap-2' : compact ? 'w-full min-w-0' : 'min-h-[104px] w-[92px]')
          )}
          onClick={handleClick}
          {...activationProps}>
          <Tooltip
            isDisabled={!attention}
            content={
              attentionReasons.length > 0 && (
                <div className="flex flex-col gap-0.5">
                  {attentionReasons.map((reason) => (
                    <span key={reason}>{reason}</span>
                  ))}
                </div>
              )
            }>
            <div
              className={cn(
                'mini-app-icon-frame relative flex items-center justify-center',
                isLaunchpad &&
                  'rounded-2xl bg-transparent after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:border after:border-inherit transition-[border-color,background-color] duration-[160ms] ease-in-out motion-reduce:transition-none',
                isLaunchpad && (hasBuiltinIcon ? 'border-transparent' : 'border-border-subtle'),
                isLaunchpad && (overlay ? 'size-14' : compact ? 'size-[46px] rounded-2xl' : 'size-14')
              )}>
              {icon}
              {updating && (
                // iOS style: ONE icon, faded by an overlay that covers only what has not landed yet —
                // the mask cuts the downloaded wedge out of the fade, so full colour returns clockwise.
                <div
                  data-testid="update-progress"
                  className={cn(
                    'absolute inset-0 flex items-center justify-center bg-background/65',
                    isLaunchpad ? 'rounded-[inherit]' : 'rounded-lg'
                  )}
                  style={
                    updating.fraction === null
                      ? undefined
                      : {
                          maskImage: `conic-gradient(transparent ${updating.fraction * 100}%, #000 0)`,
                          WebkitMaskImage: `conic-gradient(transparent ${updating.fraction * 100}%, #000 0)`
                        }
                  }>
                  {updating.fraction === null && (
                    <div className="size-5 animate-spin rounded-full border-2 border-foreground/60 border-t-transparent" />
                  )}
                </div>
              )}
              {needsAttention && (
                <span
                  // `role="img"` + a name, because the dot carries state no other element on
                  // the tile does: the tile's own accessible name is the app's name, and in
                  // the non-launchpad variant it has no role at all.
                  role="img"
                  aria-label={attentionReasons.join('. ')}
                  data-testid="attention-badge"
                  className={cn(
                    'absolute size-2 rounded-full bg-warning ring-2 ring-background',
                    isLaunchpad ? '-top-[3px] -right-[3px]' : '-top-0.5 -right-0.5'
                  )}
                />
              )}
              {isOpened && (
                <div
                  className={cn(
                    'absolute rounded-full bg-background',
                    isLaunchpad
                      ? '-right-[3px] -bottom-[3px] p-[3px] shadow-[0_0_0_1px_var(--border-subtle)]'
                      : '-right-0.5 -bottom-0.5 p-0.5'
                  )}>
                  <IndicatorLight color="var(--success)" size={6} animation={!isActive} />
                </div>
              )}
            </div>
          </Tooltip>
          <div
            className={cn(
              'w-full select-none text-center',
              compact || overlay ? 'text-foreground' : 'text-muted-foreground',
              isLaunchpad
                ? overlay
                  ? 'truncate text-sm'
                  : compact
                    ? 'mt-1 truncate text-xs'
                    : 'mt-2 min-h-9 max-w-[92px] overflow-hidden whitespace-normal text-[13px] leading-[18px] [-webkit-box-orient:vertical] [-webkit-line-clamp:2] [display:-webkit-box] [overflow-wrap:anywhere]'
                : 'mt-[5px] max-w-20 text-xs leading-normal'
            )}>
            {isLaunchpad ? displayName : <MarqueeText>{displayName}</MarqueeText>}
          </div>
        </div>
      </CommandContextMenu>
      <ConfirmDialog
        open={removeConfirmOpen}
        onOpenChange={setRemoveConfirmOpen}
        title={t('settings.miniApps.custom.remove_confirm_title')}
        description={t('settings.miniApps.custom.remove_confirm_description', { name: displayName })}
        confirmText={t('common.delete')}
        cancelText={t('common.cancel')}
        destructive
        confirmLoading={removingCustom}
        onConfirm={handleRemoveCustom}
      />
      {detailPresent && <MiniAppDetailPanel appId={app.appId} open={detailOpen} onClose={() => setDetailOpen(false)} />}
      {updateOffer && (
        <UpdateReviewDialog
          key={updateOffer.updateToken}
          name={app.name}
          update={updateOffer}
          open={update.offer !== null}
          busy={update.busy}
          onCancel={update.dismiss}
          onApply={update.apply}
        />
      )}
      {pendingLeaves && (
        <PendingPermissionsDialog
          name={app.name}
          leaves={pendingLeaves}
          open={currentPendingLeaves !== null}
          busy={pendingBusy}
          failure={pendingFailure}
          onCancel={() => {
            pendingSessionRef.current++
            setPendingOpen(false)
            setPendingBusy(false)
            setPendingFailure(null)
          }}
          onGrant={() => void answerPending('mini_app.grant.approve_pending')}
          onSnooze={() => void answerPending('mini_app.grant.snooze_pending')}
        />
      )}
    </>
  )
}

const arePropsEqual = (previous: Props, next: Props) =>
  previous.app.appId === next.app.appId &&
  previous.app.name === next.app.name &&
  previous.app.nameKey === next.app.nameKey &&
  previous.app.logo === next.app.logo &&
  previous.app.logoSrc === next.app.logoSrc &&
  previous.app.background === next.app.background &&
  previous.app.kind === next.app.kind &&
  previous.app.presetMiniAppId === next.app.presetMiniAppId &&
  previous.onClick === next.onClick &&
  previous.onOpen === next.onOpen &&
  previous.onEditCustom === next.onEditCustom &&
  previous.onUpdateStatus === next.onUpdateStatus &&
  previous.onHide === next.onHide &&
  previous.onRemoveCustom === next.onRemoveCustom &&
  previous.onToggleSidebarFavorite === next.onToggleSidebarFavorite &&
  previous.openActions === next.openActions &&
  previous.isPinned === next.isPinned &&
  previous.isSidebarFavorite === next.isSidebarFavorite &&
  previous.isOpened === next.isOpened &&
  previous.isActive === next.isActive &&
  previous.size === next.size &&
  previous.isLast === next.isLast &&
  previous.variant === next.variant &&
  previous.disabled === next.disabled

export default memo(MiniApp, arePropsEqual)
