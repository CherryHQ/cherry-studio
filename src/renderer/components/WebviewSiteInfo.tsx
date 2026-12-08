import type { WebviewTag } from 'electron'
import {
  ArrowLeft,
  BadgeCheck,
  Bell,
  Camera,
  Check,
  ChevronRight,
  Clipboard,
  Cookie,
  Copy,
  ExternalLink,
  Info,
  Lock,
  MapPin,
  Mic,
  RotateCcw,
  Settings,
  ShieldAlert,
  SlidersHorizontal,
  SlidersVertical,
  Trash2,
  X
} from 'lucide-react'
import type { ReactNode, RefObject } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  InfoTooltip,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ScrollArea,
  Switch,
  Tooltip
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import type {
  BrowserSecurityState,
  BrowserSiteDataSummary,
  BrowserSitePermissionKey,
  BrowserSitePermissionsSummary
} from '@shared/ipc/schemas/browser'

const logger = loggerService.withContext('WebviewSiteInfo')

type PanelView = 'main' | 'security' | 'cookies' | 'permissions'

export const PERMISSION_ICONS: Record<BrowserSitePermissionKey, typeof Clipboard> = {
  clipboard: Clipboard,
  notifications: Bell,
  geolocation: MapPin,
  camera: Camera,
  microphone: Mic
}

const PERMISSION_LABEL_KEYS: Record<BrowserSitePermissionKey, string> = {
  clipboard: 'webview.site_info.permission_clipboard',
  notifications: 'webview.site_info.permission_notifications',
  geolocation: 'webview.site_info.permission_geolocation',
  camera: 'webview.site_info.permission_camera',
  microphone: 'webview.site_info.permission_microphone'
}

const MALICIOUS_STATUS_KEYS: Record<Exclude<BrowserSecurityState['maliciousContentStatus'], 'none'>, string> = {
  malware: 'webview.site_info.warning_malicious_malware',
  phishing: 'webview.site_info.warning_malicious_phishing',
  unwanted: 'webview.site_info.warning_malicious_unwanted',
  billing: 'webview.site_info.warning_malicious_billing'
}

const CERT_STATUS_KEYS: Record<BrowserSecurityState['certStatus'][number], string> = {
  'common-name-invalid': 'webview.site_info.cert_status_common_name_invalid',
  'date-invalid': 'webview.site_info.cert_status_date_invalid',
  'authority-invalid': 'webview.site_info.cert_status_authority_invalid',
  revoked: 'webview.site_info.cert_status_revoked',
  'weak-signature': 'webview.site_info.cert_status_weak_signature',
  'weak-key': 'webview.site_info.cert_status_weak_key',
  'pinned-key-missing': 'webview.site_info.cert_status_pinned_key_missing',
  unknown: 'webview.site_info.cert_status_unknown'
}

interface Props {
  webviewRef: RefObject<WebviewTag | null>
  webviewRevision: number
  currentUrl: string
  isWebviewReady: boolean
  isHostActive: boolean
  permissionsEnabled?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function getSafeWebviewId(webview: WebviewTag | null): number | null {
  if (!webview || typeof webview.getWebContentsId !== 'function') return null
  try {
    const id = webview.getWebContentsId()
    return typeof id === 'number' && id > 0 ? id : null
  } catch {
    return null
  }
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized.endsWith('.localhost')
  )
}

function fallbackSecurityState(rawUrl: string): BrowserSecurityState {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'https:') {
      return {
        level: 'secure',
        schemeIsCryptographic: true,
        certStatus: [],
        displayedMixedContent: false,
        ranMixedContent: false,
        maliciousContentStatus: 'none'
      }
    }
    if (parsed.protocol === 'http:') {
      return {
        level: isLoopbackHost(parsed.hostname) ? 'none' : 'warning',
        schemeIsCryptographic: false,
        certStatus: [],
        displayedMixedContent: false,
        ranMixedContent: false,
        maliciousContentStatus: 'none'
      }
    }
  } catch {
    // Fallback below handles malformed URLs safely.
  }
  return {
    level: 'none',
    schemeIsCryptographic: false,
    certStatus: [],
    displayedMixedContent: false,
    ranMixedContent: false,
    maliciousContentStatus: 'none'
  }
}

export function extractHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host || rawUrl
  } catch {
    return rawUrl
  }
}

function formatCertificateDate(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return ''
  // Chromium Certificate validStart/validExpiry are Unix seconds.
  const ms = timestamp > 1e12 ? timestamp : timestamp * 1000
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(ms)
}

function getSecurityMeta(level: BrowserSecurityState['level']) {
  switch (level) {
    case 'secure':
      return {
        titleKey: 'webview.site_info.connection_secure',
        descKey: 'webview.site_info.connection_secure_desc',
        RowIcon: Lock,
        rowIconClassName: 'lucide-custom text-success'
      }
    case 'warning':
      return {
        titleKey: 'webview.site_info.connection_not_secure',
        descKey: 'webview.site_info.connection_not_secure_desc',
        RowIcon: ShieldAlert,
        rowIconClassName: 'lucide-custom text-warning'
      }
    case 'dangerous':
      return {
        titleKey: 'webview.site_info.connection_dangerous',
        descKey: 'webview.site_info.connection_dangerous_desc',
        RowIcon: ShieldAlert,
        rowIconClassName: 'lucide-custom text-error'
      }
    default:
      return {
        titleKey: 'webview.site_info.connection_local',
        descKey: 'webview.site_info.connection_local_desc',
        RowIcon: Info,
        rowIconClassName: 'lucide-custom text-muted-foreground'
      }
  }
}

export function WebviewSiteInfo({
  webviewRef,
  webviewRevision,
  currentUrl,
  isWebviewReady,
  isHostActive,
  permissionsEnabled = false,
  open,
  onOpenChange
}: Props) {
  const { t } = useTranslation()
  const [view, setView] = useState<PanelView>('main')
  const [securityState, setSecurityState] = useState<BrowserSecurityState>(() => fallbackSecurityState(currentUrl))
  const [siteData, setSiteData] = useState<BrowserSiteDataSummary | null>(null)
  const [siteDataLoading, setSiteDataLoading] = useState(false)
  const [clearingSiteData, setClearingSiteData] = useState(false)
  const [permissionsSummary, setPermissionsSummary] = useState<BrowserSitePermissionsSummary | null>(null)
  const [updatingPermission, setUpdatingPermission] = useState<BrowserSitePermissionKey | null>(null)
  const [resettingPermissions, setResettingPermissions] = useState(false)
  const [copiedFingerprint, setCopiedFingerprint] = useState(false)
  const copyTimerRef = useRef<number | undefined>(undefined)
  const siteDataSeqRef = useRef(0)
  const permissionsReadSeqRef = useRef(0)
  const permissionsWriteSeqRef = useRef(0)
  const toggleOpSeqRef = useRef(0)
  const resetOpSeqRef = useRef(0)

  const host = extractHost(currentUrl)
  const securityMeta = getSecurityMeta(securityState.level)

  useEffect(() => {
    // Invalidate in-flight IPC responses across navigation or guest replacement.
    siteDataSeqRef.current += 1
    permissionsReadSeqRef.current += 1
    permissionsWriteSeqRef.current += 1
    toggleOpSeqRef.current += 1
    resetOpSeqRef.current += 1
    setSecurityState(fallbackSecurityState(currentUrl))
    setSiteData(null)
    setPermissionsSummary(null)
    setSiteDataLoading(false)
    setUpdatingPermission(null)
    setResettingPermissions(false)
  }, [currentUrl, webviewRevision])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!isWebviewReady || !isHostActive) return
    const webviewId = getSafeWebviewId(webviewRef.current)
    if (!webviewId) return
    let cancelled = false
    void ipcApi
      .request('browser.security.get', { webviewId })
      .then((nextState) => {
        if (!cancelled && nextState) setSecurityState(nextState)
      })
      .catch((error) => {
        logger.debug('Failed to query webview security state', { error, webviewId })
      })
    return () => {
      cancelled = true
    }
  }, [currentUrl, isHostActive, isWebviewReady, open, webviewRef, webviewRevision])

  useIpcOn('browser.security.state', (payload) => {
    const webviewId = getSafeWebviewId(webviewRef.current)
    if (webviewId && payload.webviewId === webviewId) {
      setSecurityState(payload.state)
    }
  })

  const refreshSiteData = useCallback(async () => {
    const siteDataSeq = ++siteDataSeqRef.current
    const permissionsReadSeq = ++permissionsReadSeqRef.current
    const writeSeqAtStart = permissionsWriteSeqRef.current
    const webviewId = getSafeWebviewId(webviewRef.current)
    if (!webviewId) {
      setSiteData(null)
      setPermissionsSummary(null)
      return
    }
    setSiteDataLoading(true)
    const loadSiteData = async () => {
      try {
        const nextData = await ipcApi.request('browser.site_data.get', { webviewId })
        if (siteDataSeqRef.current === siteDataSeq) setSiteData(nextData)
      } catch (error) {
        if (siteDataSeqRef.current === siteDataSeq) {
          logger.debug('Failed to query site data', { error, webviewId })
          setSiteData(null)
        }
      } finally {
        if (siteDataSeqRef.current === siteDataSeq) setSiteDataLoading(false)
      }
    }
    const loadPermissions = async () => {
      if (!permissionsEnabled) {
        if (
          permissionsReadSeqRef.current === permissionsReadSeq &&
          permissionsWriteSeqRef.current === writeSeqAtStart
        ) {
          setPermissionsSummary(null)
        }
        return
      }
      const nextPermissions = await ipcApi.request('browser.permissions.get', { webviewId }).catch(() => null)
      if (permissionsReadSeqRef.current === permissionsReadSeq && permissionsWriteSeqRef.current === writeSeqAtStart) {
        setPermissionsSummary(nextPermissions)
      }
    }
    await Promise.all([loadSiteData(), loadPermissions()])
  }, [permissionsEnabled, webviewRef])

  useEffect(() => {
    if (!open || !isWebviewReady) return
    setView('main')
    setCopiedFingerprint(false)
    void refreshSiteData()
  }, [isWebviewReady, open, refreshSiteData])

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        setView('main')
        setCopiedFingerprint(false)
      }
      onOpenChange(nextOpen)
    },
    [onOpenChange]
  )

  const handleCopyFingerprint = useCallback(async () => {
    const fingerprint = securityState.certificate?.fingerprint
    if (!fingerprint) return
    try {
      await navigator.clipboard?.writeText(fingerprint)
      setCopiedFingerprint(true)
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopiedFingerprint(false), 1500)
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  }, [securityState.certificate?.fingerprint])

  const handleClearSiteData = useCallback(async () => {
    const webviewId = getSafeWebviewId(webviewRef.current)
    if (!webviewId || clearingSiteData) return
    setClearingSiteData(true)
    try {
      const result = await ipcApi.request('browser.site_data.clear', { webviewId })
      if (result.cleared) {
        await refreshSiteData()
        try {
          webviewRef.current?.reload()
        } catch {
          // Guest may not be ready to reload.
        }
        toast.success(t('webview.site_info.cookies_cleared', { host }))
      }
    } catch (error) {
      logger.warn('Failed to clear site data', { error, webviewId })
      toast.error(t('webview.site_info.cookies_clear_failed'))
    } finally {
      setClearingSiteData(false)
    }
  }, [clearingSiteData, host, refreshSiteData, t, webviewRef])

  const handleOpenSiteSettings = useCallback(() => {
    handleOpenChange(false)
    openSettingsTab('/settings/browser')
  }, [handleOpenChange])

  const handleShowCertificateViewer = useCallback(async () => {
    const webviewId = getSafeWebviewId(webviewRef.current)
    if (!webviewId) return
    handleOpenChange(false)
    try {
      await ipcApi.request('browser.security.show_certificate', { webviewId })
    } catch (error) {
      logger.debug('Failed to open native certificate viewer', { error, webviewId })
    }
  }, [handleOpenChange, webviewRef])

  const handleTogglePermission = useCallback(
    async (permission: BrowserSitePermissionKey, allowed: boolean) => {
      if (!permissionsEnabled || updatingPermission) return
      const webviewId = getSafeWebviewId(webviewRef.current)
      if (!webviewId) return
      const writeSeq = ++permissionsWriteSeqRef.current
      const toggleSeq = ++toggleOpSeqRef.current
      setUpdatingPermission(permission)
      try {
        const next = await ipcApi.request('browser.permissions.set', {
          webviewId,
          permission,
          decision: allowed ? 'allow' : 'default'
        })
        if (permissionsWriteSeqRef.current === writeSeq && next) setPermissionsSummary(next)
      } catch (error) {
        if (permissionsWriteSeqRef.current === writeSeq) {
          logger.debug('Failed to update site permission', { error, permission, webviewId })
        }
      } finally {
        if (toggleOpSeqRef.current === toggleSeq) setUpdatingPermission(null)
      }
    },
    [permissionsEnabled, updatingPermission, webviewRef]
  )

  const handleResetPermissions = useCallback(async () => {
    if (!permissionsEnabled || resettingPermissions) return
    const webviewId = getSafeWebviewId(webviewRef.current)
    if (!webviewId) return
    const writeSeq = ++permissionsWriteSeqRef.current
    const resetSeq = ++resetOpSeqRef.current
    setResettingPermissions(true)
    try {
      const next = await ipcApi.request('browser.permissions.reset', { webviewId })
      if (permissionsWriteSeqRef.current === writeSeq && next) setPermissionsSummary(next)
    } catch (error) {
      if (permissionsWriteSeqRef.current === writeSeq) {
        logger.debug('Failed to reset site permissions', { error, webviewId })
      }
    } finally {
      if (resetOpSeqRef.current === resetSeq) setResettingPermissions(false)
    }
  }, [permissionsEnabled, resettingPermissions, webviewRef])

  const allowedPermissionsCount =
    permissionsSummary?.permissions.filter((item) => item.decision === 'allow').length ?? 0
  const hasCustomPermissions = permissionsSummary?.permissions.some((item) => item.decision !== 'default') ?? false

  const rawWarningMessages: string[] = []
  if (securityState.maliciousContentStatus !== 'none') {
    rawWarningMessages.push(t(MALICIOUS_STATUS_KEYS[securityState.maliciousContentStatus]))
  }
  for (const flag of securityState.certStatus) {
    rawWarningMessages.push(t(CERT_STATUS_KEYS[flag]))
  }
  if (securityState.ranMixedContent) {
    rawWarningMessages.push(t('webview.site_info.active_mixed_content_warning'))
  } else if (securityState.displayedMixedContent) {
    rawWarningMessages.push(t('webview.site_info.mixed_content_warning'))
  }
  const warningMessages = Array.from(new Set(rawWarningMessages))

  const hasWarningDetails = warningMessages.length > 0

  const isSevereIssue =
    securityState.level === 'dangerous' ||
    securityState.ranMixedContent ||
    securityState.maliciousContentStatus !== 'none'

  const RowSecurityIcon = securityMeta.RowIcon
  const TriggerIcon =
    securityState.level === 'warning' || securityState.level === 'dangerous' ? ShieldAlert : SlidersHorizontal
  const triggerIconClass =
    securityState.level === 'dangerous'
      ? 'lucide-custom text-error'
      : securityState.level === 'warning'
        ? 'lucide-custom text-warning'
        : undefined

  const renderSubViewHeader = (title: string, options?: { icon?: ReactNode; infoTooltip?: string }) => (
    <div className="flex items-center justify-between gap-2 border-border-subtle border-b px-2.5 py-2.5">
      <div className="flex min-w-0 items-center gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="size-7 shrink-0 rounded-lg text-muted-foreground shadow-none hover:text-foreground"
          aria-label={t('webview.site_info.back')}
          onClick={() => setView('main')}>
          <ArrowLeft size={14} />
        </Button>
        {options?.icon}
        <span className="truncate font-semibold text-foreground text-sm">{title}</span>
        {options?.infoTooltip && (
          <InfoTooltip
            content={<span className="block max-w-60 leading-4.5">{options.infoTooltip}</span>}
            placement="bottom"
            ariaLabel={options.infoTooltip}
            iconProps={{ size: 13 }}
          />
        )}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="size-7 shrink-0 rounded-lg text-muted-foreground shadow-none hover:text-foreground"
        aria-label={t('common.close')}
        onClick={() => handleOpenChange(false)}>
        <X size={14} />
      </Button>
    </div>
  )

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <Tooltip content={t('webview.site_info.trigger')} placement="bottom" asChild isDisabled={open}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('webview.site_info.trigger')}
            onMouseDown={(event) => event.stopPropagation()}
            className="absolute top-1/2 left-1 z-10 size-5.5 -translate-y-1/2 rounded-sm text-muted-foreground shadow-none hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground">
            <TriggerIcon size={13} className={triggerIconClass} />
          </Button>
        </PopoverTrigger>
      </Tooltip>

      <PopoverContent
        align="start"
        sideOffset={8}
        className="w-[316px] overflow-hidden p-0"
        onOpenAutoFocus={(event) => event.preventDefault()}>
        {view === 'main' && (
          <div>
            <div className="flex items-center justify-between gap-2 px-4 pt-3.5 pb-2">
              <span className="min-w-0 truncate font-semibold text-[15px] text-foreground tracking-tight" dir="ltr">
                {host}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-6.5 shrink-0 rounded-full text-muted-foreground shadow-none hover:text-foreground"
                aria-label={t('common.close')}
                onClick={() => handleOpenChange(false)}>
                <X size={15} />
              </Button>
            </div>

            <div className="space-y-0.5 px-2 pb-2">
              <Button
                type="button"
                variant="ghost"
                className="h-10 w-full justify-between gap-3 rounded-lg px-2.5 text-start font-normal shadow-none"
                onClick={() => setView('security')}>
                <span className="flex min-w-0 items-center gap-3">
                  <RowSecurityIcon size={16} className={cn('shrink-0', securityMeta.rowIconClassName)} />
                  <span className="truncate font-medium text-[13px] text-foreground">{t(securityMeta.titleKey)}</span>
                </span>
                <ChevronRight size={15} className="lucide-custom shrink-0 text-foreground-tertiary" />
              </Button>

              <Button
                type="button"
                variant="ghost"
                className="h-10 w-full justify-between gap-3 rounded-lg px-2.5 text-start font-normal shadow-none"
                onClick={() => setView('cookies')}>
                <span className="flex min-w-0 items-center gap-3">
                  <Cookie size={16} className="lucide-custom shrink-0 text-muted-foreground" />
                  <span className="truncate font-medium text-[13px] text-foreground">
                    {t('webview.site_info.cookies_and_site_data')}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {siteData && (
                    <span className="text-muted-foreground text-xs tabular-nums">{siteData.cookieCount}</span>
                  )}
                  <ChevronRight size={15} className="lucide-custom text-foreground-tertiary" />
                </span>
              </Button>

              {permissionsEnabled && (
                <Button
                  type="button"
                  variant="ghost"
                  className="h-10 w-full justify-between gap-3 rounded-lg px-2.5 text-start font-normal shadow-none"
                  onClick={() => setView('permissions')}>
                  <span className="flex min-w-0 items-center gap-3">
                    <SlidersVertical size={16} className="lucide-custom shrink-0 text-muted-foreground" />
                    <span className="truncate font-medium text-[13px] text-foreground">
                      {t('webview.site_info.permissions')}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {allowedPermissionsCount > 0 && (
                      <span className="text-muted-foreground text-xs tabular-nums">{allowedPermissionsCount}</span>
                    )}
                    <ChevronRight size={15} className="lucide-custom text-foreground-tertiary" />
                  </span>
                </Button>
              )}

              <Button
                type="button"
                variant="ghost"
                className="h-10 w-full justify-between gap-3 rounded-lg px-2.5 text-start font-normal shadow-none"
                onClick={handleOpenSiteSettings}>
                <span className="flex min-w-0 items-center gap-3">
                  <Settings size={16} className="lucide-custom shrink-0 text-muted-foreground" />
                  <span className="truncate font-medium text-[13px] text-foreground">
                    {t('webview.site_info.site_settings')}
                  </span>
                </span>
                <ExternalLink size={14} className="lucide-custom shrink-0 text-foreground-tertiary" />
              </Button>
            </div>
          </div>
        )}

        {view === 'security' && (
          <div>
            {renderSubViewHeader(t(securityMeta.titleKey), {
              icon: <RowSecurityIcon size={14} className={cn('shrink-0', securityMeta.rowIconClassName)} />,
              infoTooltip: t(securityMeta.descKey)
            })}

            {hasWarningDetails && (
              <div className="px-4 pt-3">
                <div
                  className={cn(
                    'space-y-1 rounded-lg border px-3 py-2 text-xs leading-4.5',
                    isSevereIssue
                      ? 'border-error-border bg-error-subtle text-error-subtle-foreground'
                      : 'border-warning-border bg-warning-subtle text-warning-subtle-foreground'
                  )}>
                  {warningMessages.map((message) => (
                    <p key={message}>{message}</p>
                  ))}
                </div>
              </div>
            )}

            {securityState.certificate ? (
              <>
                <div className={cn('px-4 py-3.5', hasWarningDetails && 'mt-3 border-border-subtle border-t')}>
                  <div className="mb-2.5 font-medium text-[11px] text-foreground-tertiary">
                    {t('webview.site_info.cert_details')}
                  </div>
                  <dl className="grid grid-cols-[72px_minmax(0,1fr)] items-baseline gap-x-3 gap-y-2 text-xs">
                    <dt className="text-muted-foreground">{t('webview.site_info.cert_issued_to')}</dt>
                    <dd className="truncate font-medium text-foreground" dir="ltr">
                      {securityState.certificate.subjectName || host}
                    </dd>

                    <dt className="text-muted-foreground">{t('webview.site_info.cert_issued_by')}</dt>
                    <dd className="break-words text-foreground leading-4.5">{securityState.certificate.issuerName}</dd>

                    <dt className="text-muted-foreground">{t('webview.site_info.cert_validity')}</dt>
                    <dd className="text-foreground tabular-nums">
                      {formatCertificateDate(securityState.certificate.validStart)}
                      {' – '}
                      {formatCertificateDate(securityState.certificate.validExpiry)}
                    </dd>

                    <dt className="text-muted-foreground">{t('webview.site_info.cert_fingerprint')}</dt>
                    <dd className="flex min-w-0 items-center gap-1.5">
                      <span
                        className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground"
                        title={securityState.certificate.fingerprint}
                        dir="ltr">
                        {securityState.certificate.fingerprint}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="size-5.5 shrink-0 rounded text-muted-foreground shadow-none hover:text-foreground"
                        aria-label={t('common.copy')}
                        onClick={() => void handleCopyFingerprint()}>
                        {copiedFingerprint ? (
                          <Check size={12} className="lucide-custom text-success" />
                        ) : (
                          <Copy size={12} />
                        )}
                      </Button>
                    </dd>
                  </dl>
                </div>
                <div className="border-border-subtle border-t p-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-8 w-full justify-between rounded-lg px-2.5 font-medium text-foreground text-xs shadow-none"
                    onClick={() => void handleShowCertificateViewer()}>
                    <span className="flex items-center gap-2">
                      <BadgeCheck size={14} className="lucide-custom text-muted-foreground" />
                      <span>{t('webview.site_info.view_certificate')}</span>
                    </span>
                    <ExternalLink size={13} className="lucide-custom text-foreground-tertiary" />
                  </Button>
                </div>
              </>
            ) : (
              <div
                className={cn(
                  'px-4 py-3.5 text-muted-foreground text-xs',
                  hasWarningDetails && 'mt-3 border-border-subtle border-t'
                )}>
                {t('webview.site_info.cert_unavailable')}
              </div>
            )}
          </div>
        )}

        {view === 'cookies' && (
          <div>
            {renderSubViewHeader(t('webview.site_info.cookies_and_site_data'))}

            <div className="flex items-center justify-between gap-2 px-4 pt-3 pb-2">
              <span className="min-w-0 truncate font-medium text-foreground text-xs" dir="ltr">
                {host}
              </span>
              <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                {siteDataLoading
                  ? t('common.loading')
                  : t('webview.site_info.cookies_in_use', { total: siteData?.cookieCount ?? 0 })}
              </span>
            </div>

            <ScrollArea className="max-h-52">
              <div className="space-y-0.5 px-2 pb-2">
                {siteDataLoading ? (
                  <p className="px-2 py-6 text-center text-muted-foreground text-xs">{t('common.loading')}</p>
                ) : siteData?.cookies.length ? (
                  siteData.cookies.map((cookie) => (
                    <div
                      key={`${cookie.domain}|${cookie.path}|${cookie.name}`}
                      className="flex items-center justify-between gap-3 rounded-md px-2 py-1.5 text-xs transition-colors hover:bg-accent/50">
                      <span className="min-w-0 truncate font-mono text-[12px] text-foreground">{cookie.name}</span>
                      <span className="shrink-0 truncate text-[11px] text-foreground-tertiary" dir="ltr">
                        {cookie.domain}
                      </span>
                    </div>
                  ))
                ) : (
                  <p className="px-2 py-6 text-center text-muted-foreground text-xs">
                    {t('webview.site_info.cookies_empty')}
                  </p>
                )}
              </div>
            </ScrollArea>

            <div className="border-border-subtle border-t p-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 w-full justify-center gap-2 rounded-lg font-medium text-muted-foreground text-xs shadow-none hover:bg-destructive/10 hover:text-destructive"
                disabled={clearingSiteData || siteDataLoading || !siteData}
                onClick={() => void handleClearSiteData()}>
                <Trash2 size={13} />
                <span>{t('webview.site_info.clear_site_data')}</span>
              </Button>
            </div>
          </div>
        )}

        {permissionsEnabled && view === 'permissions' && (
          <div>
            {renderSubViewHeader(t('webview.site_info.permissions'))}

            <div className="space-y-0.5 px-2 py-2">
              {(permissionsSummary?.permissions ?? []).map((item) => {
                const Icon = PERMISSION_ICONS[item.permission]
                const label = t(PERMISSION_LABEL_KEYS[item.permission])
                return (
                  <div
                    key={item.permission}
                    className="flex h-9 items-center justify-between gap-3 rounded-lg px-2.5 text-xs">
                    <span className="flex min-w-0 items-center gap-3">
                      <Icon size={15} className="shrink-0 text-muted-foreground" />
                      <span className="truncate font-medium text-[13px] text-foreground">{label}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      {item.decision === 'block' && (
                        <span className="text-[11px] text-muted-foreground">
                          {t('webview.site_info.permission_blocked')}
                        </span>
                      )}
                      <Switch
                        size="sm"
                        checked={item.decision === 'allow'}
                        aria-label={label}
                        disabled={updatingPermission === item.permission || resettingPermissions}
                        onCheckedChange={(checked) => void handleTogglePermission(item.permission, checked)}
                      />
                    </span>
                  </div>
                )
              })}
            </div>

            <div className="border-border-subtle border-t p-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 w-full justify-center gap-2 rounded-lg font-medium text-muted-foreground text-xs shadow-none hover:text-foreground"
                disabled={resettingPermissions || !hasCustomPermissions}
                onClick={() => void handleResetPermissions()}>
                <RotateCcw size={13} />
                <span>{t('webview.site_info.reset_permissions')}</span>
              </Button>
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
