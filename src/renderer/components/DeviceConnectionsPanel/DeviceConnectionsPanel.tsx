import { ArrowLeft, ArrowRight, ArrowUpRight, Pencil, QrCode, RefreshCw, Trash2, Unlink } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import type { FC } from 'react'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { directEndpointUrl } from '@cherrystudio/remote-protocol'
import type { PairingQr, RemoteCapability } from '@cherrystudio/remote-protocol'
import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  ControlRow,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Field,
  FieldLabel,
  Input,
  SegmentedControl,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip
} from '@cherrystudio/ui'
import { usePersistCache, useSharedCacheValue } from '@data/hooks/useCache'
import { useDataChange, useMutation, useQuery } from '@data/hooks/useDataApi'
import { usePreference } from '@data/hooks/usePreference'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsFlatGroupClassName,
  settingsSelectContentClassName
} from '@renderer/components/settingsLayoutStyles'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingsContentColumn,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { useApiGateway } from '@renderer/hooks/useApiGateway'
import { useTheme } from '@renderer/hooks/useTheme'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { getErrorMessage } from '@renderer/utils/error'
import { isMac } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'
import type { ApiGatewayPairedDevice } from '@shared/data/types/apiGatewayPairedDevice'
import type { OutputFor } from '@shared/ipc/types'
import { isOfficialRelayOrigin } from '@shared/utils/officialRelay'

import { DeviceDownloadStep } from './DeviceDownloadStep'
import { DeviceOnboardingStepper } from './DeviceOnboardingStepper'
import { MobileAppDownload } from './MobileAppDownload'
import { MobileAppShowcase } from './MobileAppShowcase'
import { RemoteConnectionSettings } from './RemoteConnectionSettings'
import { RemoteEndpointSettings } from './RemoteEndpointSettings'
import { RemoteRelaySettings } from './RemoteRelaySettings'
import { type PairingPath, useRelayPreferences } from './useRelayPreferences'

const ENDPOINT_PREFERENCE_OPTIONS = { optimistic: false }
const LAN_HOST = '0.0.0.0'
const CAPABILITY_LABEL = {
  configuration: 'deviceConnections.capabilities.configuration',
  agent: 'deviceConnections.capabilities.agent'
} as const
const INVITATION_END_LABEL = {
  expired: 'deviceConnections.pairing.expired',
  replaced: 'deviceConnections.pairing.replaced'
} as const

type Invitation = OutputFor<'api_gateway.remote.create_invitation'>
type PairingClaim = OutputFor<'api_gateway.remote.list_claims'>[number]

export const DeviceConnectionsPanel: FC<{ resetScrollOnPairing?: boolean }> = ({ resetScrollOnPairing }) => {
  const { theme } = useTheme()
  const { t } = useTranslation()
  const lanDescriptionId = useId()
  const addressOptionsId = useId()
  const [step, setStep] = usePersistCache('settings.device_connections.step')
  const viewportRef = useRef<HTMLDivElement>(null)
  const pairingHeadingRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const viewport = viewportRef.current
    if (!resetScrollOnPairing || step !== 'connect' || !viewport) return

    viewport.scrollTop = 0
    const heading = pairingHeadingRef.current
    if (!heading) return

    const viewportBounds = viewport.getBoundingClientRect()
    const headingBounds = heading.getBoundingClientRect()
    if (headingBounds.bottom > viewportBounds.bottom) {
      viewport.scrollTop = headingBounds.top - viewportBounds.top
    }
  }, [resetScrollOnPairing, step])

  const { apiGatewayConfig, apiGatewayRunning, apiGatewayLoading, startApiGateway } = useApiGateway()
  const [advertisedEndpoint, setAdvertisedEndpoint] = usePreference(
    'feature.remote_access.advertised_endpoint',
    ENDPOINT_PREFERENCE_OPTIONS
  )
  const endpointKey = JSON.stringify(
    advertisedEndpoint
      ? { host: advertisedEndpoint.host, port: advertisedEndpoint.port, security: advertisedEndpoint.security }
      : null
  )
  const identityFailure = useSharedCacheValue('feature.remote_access.identity_failure')
  const [resetRevision, setResetRevision] = useState<string>()
  const [recovering, setRecovering] = useState(false)
  useEffect(() => {
    void ipcApi.request('api_gateway.remote.recover_identity', { action: 'check' }).catch(() => {})
  }, [])

  const recoverIdentity = async (revision?: string) => {
    setResetRevision(undefined)
    setRecovering(true)
    try {
      const recovered = await ipcApi.request(
        'api_gateway.remote.recover_identity',
        revision ? { action: 'reset', revision } : { action: 'retry' }
      )
      if (recovered) toast.success(t('common.success'))
      else toast.error(t('deviceConnections.identity.unavailable'))
    } catch {
      toast.error(t('deviceConnections.identity.unavailable'))
    } finally {
      setRecovering(false)
    }
  }

  const discoveryStatus = useSharedCacheValue('feature.remote_access.discovery_status')
  const lanRunning = useSharedCacheValue('feature.api_gateway.lan_running') ?? false
  const relay = useSharedCacheValue('feature.remote_access.relay_status')
  const readyRelay = relay?.endpoint
  const {
    data: records = [],
    isLoading: isLoadingDevices,
    isRefreshing: isRefreshingDevices,
    error: devicesError,
    refetch: refetchDevices
  } = useQuery('/api-gateway/paired-devices', { query: { includeRetired: true } })
  const devices = records.filter((device) => device.remoteAccess?.capabilities.length !== 0)
  const retiredDevices = records.filter((device) => device.remoteAccess?.capabilities.length === 0)
  const { trigger: deleteDevice, isLoading: isRevoking } = useMutation('DELETE', '/api-gateway/paired-devices/:id', {
    refresh: ['/api-gateway/paired-devices']
  })

  const { trigger: renameDevice, isLoading: isRenaming } = useMutation('PATCH', '/api-gateway/paired-devices/:id', {
    refresh: ['/api-gateway/paired-devices']
  })
  const [renamingDevice, setRenamingDevice] = useState<ApiGatewayPairedDevice>()
  const [customName, setCustomName] = useState('')
  const renameSession = useRef(0)

  const closeRename = () => {
    renameSession.current += 1
    setRenamingDevice(undefined)
    setCustomName('')
  }
  const saveRename = async (name: string | null) => {
    if (!renamingDevice || isRenaming) return
    const session = renameSession.current
    try {
      await renameDevice({ params: { id: renamingDevice.id }, body: { customName: name?.trim() || null } })
      toast.success(t('deviceConnections.devices.renamed'))
      if (renameSession.current === session) closeRename()
    } catch {
      toast.error(t('common.save_failed'))
    }
  }

  const relayPreferences = useRelayPreferences()
  const { enabled: isRelayEnabled, origin, mode } = relayPreferences.values
  const [relayDraft, setRelayDraft] = useState<string>()
  const isOfficialRelayConnected = !!(
    isRelayEnabled &&
    relay?.status === 'connected' &&
    readyRelay &&
    isOfficialRelayOrigin(readyRelay.origin)
  )
  const isOnboardingComplete = step === 'complete' || devices.length > 0 || isOfficialRelayConnected
  const isPairingActive = !identityFailure && (isOnboardingComplete || step === 'connect')

  useEffect(() => {
    if ((devices.length > 0 || isOfficialRelayConnected) && step !== 'complete') setStep('complete')
  }, [devices.length, isOfficialRelayConnected, step, setStep])

  const isLanEnabled = apiGatewayConfig.host === LAN_HOST
  const isGatewayAvailable = apiGatewayConfig.enabled && apiGatewayRunning
  const isDirectReady = isLanEnabled && lanRunning && isGatewayAvailable
  const isConnectionReady = isDirectReady || !!readyRelay
  const [isEditingEndpoint, setIsEditingEndpoint] = useState(false)
  const addressSelector = useRef<HTMLButtonElement>(null)
  const [customPath, setCustomPath] = useState<'lan' | 'relay'>()
  const path: PairingPath =
    mode === 'official' || (mode !== 'custom' && !origin) ? 'official' : (customPath ?? (origin ? 'relay' : 'lan'))
  const isPathReady =
    path === 'lan'
      ? isDirectReady
      : !!(
          isRelayEnabled &&
          relay?.status === 'connected' &&
          readyRelay &&
          (path === 'official' ? isOfficialRelayOrigin(readyRelay.origin) : readyRelay.origin === origin)
        )
  const isRelayAddressSaved = !!origin && (relayDraft ?? origin).trim() === origin
  const [scanKey, setScanKey] = useState<string>()
  const [preferredQrChannel, setPreferredQrChannel] = useState<'relay' | 'lan'>('relay')
  const {
    data: addresses = [],
    isLoading: isLoadingAddresses,
    isValidating: isRefreshingAddresses,
    mutate: refreshAddresses,
    error: addressError
  } = useSWR(
    isPairingActive && (isOnboardingComplete || path === 'lan') && isDirectReady && !scanKey
      ? 'api_gateway.remote.list_address_options'
      : null,
    () => ipcApi.request('api_gateway.remote.list_address_options'),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )
  const [invitation, setInvitation] = useState<Invitation>()
  const [selectedAddress, setSelectedAddress] = useState('auto')
  const hasSelectedAddress =
    selectedAddress === 'auto' || !!advertisedEndpoint || addresses.some(({ address }) => address === selectedAddress)
  const isPersistedCustomRelay = mode === 'custom' || (mode === 'auto' && !!origin)
  const persistedRelayPath: 'official' | 'relay' = isPersistedCustomRelay ? 'relay' : 'official'
  const isRelayReady = !!(
    isRelayEnabled &&
    relay?.status === 'connected' &&
    readyRelay &&
    (persistedRelayPath === 'official' ? isOfficialRelayOrigin(readyRelay.origin) : readyRelay.origin === origin)
  )
  const isLanReady = isDirectReady && !isEditingEndpoint && hasSelectedAddress
  const managedQrChannel: 'relay' | 'lan' =
    isRelayReady && isLanReady ? preferredQrChannel : isRelayReady ? 'relay' : 'lan'
  const activePath: PairingPath = isOnboardingComplete
    ? managedQrChannel === 'lan'
      ? 'lan'
      : persistedRelayPath
    : path
  const isActivePathReady = isOnboardingComplete
    ? managedQrChannel === 'lan'
      ? isDirectReady
      : isRelayReady
    : isPathReady
  const lanPathKey = 'lan' + endpointKey
  const relayPathKey = JSON.stringify([
    activePath === 'lan' ? persistedRelayPath : activePath,
    readyRelay?.origin,
    readyRelay?.targetId
  ])
  const activePathKey = activePath === 'lan' ? lanPathKey : relayPathKey
  const isScanning = isPairingActive && isActivePathReady && scanKey === activePathKey
  if (scanKey !== undefined && !isScanning) setScanKey(undefined)
  const [invitationEnd, setInvitationEnd] = useState<keyof typeof INVITATION_END_LABEL>()
  const [claims, setClaims] = useState<PairingClaim[]>([])
  const [selectedCapabilities, setSelectedCapabilities] = useState<Record<string, RemoteCapability[]>>({})
  const [decidingClaimId, setDecidingClaimId] = useState<string>()
  const [isCreatingInvitation, setIsCreatingInvitation] = useState(false)
  const [isUpdatingLan, setIsUpdatingLan] = useState(false)
  const [revokeTarget, setRevokeTarget] = useState<{ id: string; name: string; retired: boolean }>()
  const invitationRequestId = useRef(0)
  const claimRequestId = useRef(0)

  const clearInvitation = useCallback(() => {
    invitationRequestId.current += 1
    setInvitation(undefined)
    setIsCreatingInvitation(false)
  }, [])

  const refreshClaims = useCallback(async () => {
    if (!isConnectionReady || !isPairingActive) return
    const requestId = ++claimRequestId.current
    try {
      const pending = await ipcApi.request('api_gateway.remote.list_claims')
      if (requestId === claimRequestId.current) setClaims(pending)
    } catch {
      if (requestId === claimRequestId.current) setClaims([])
    }
  }, [isConnectionReady, isPairingActive])

  useDataChange('/api-gateway/paired-devices', () => void refetchDevices())
  useIpcOn('api_gateway.remote.pairing_changed', () => void refreshClaims())
  useIpcOn('api_gateway.remote.invitation_created', ({ invitationId }) => {
    void refreshClaims()
    if (!invitation || invitation.invitationId === invitationId) return
    clearInvitation()
    setInvitationEnd('replaced')
  })

  // Invitations are created only on an explicit user action: each one replaces Main's single pairing slot.
  const showPairingQr = useCallback(async () => {
    const requestId = ++invitationRequestId.current
    setIsCreatingInvitation(true)
    setInvitationEnd(undefined)
    setInvitation(undefined)
    try {
      const result = await ipcApi.request('api_gateway.remote.create_invitation')
      if (requestId === invitationRequestId.current && Date.parse(result.expiresAt) > Date.now()) setInvitation(result)
    } catch (error) {
      if (requestId === invitationRequestId.current) {
        toast.error(t('deviceConnections.pairing.error', { message: getErrorMessage(error) }))
      }
    } finally {
      if (requestId === invitationRequestId.current) setIsCreatingInvitation(false)
    }
  }, [t])
  const beginScan = () => {
    if (isOnboardingComplete) setPreferredQrChannel(managedQrChannel)
    setScanKey(activePathKey)
    void showPairingQr()
  }

  useEffect(() => {
    setClaims([])
    void refreshClaims()
    return () => {
      claimRequestId.current += 1
    }
  }, [refreshClaims])

  useEffect(() => {
    if (!claims.length) return
    const expiresAt = Math.min(...claims.map((claim) => Date.parse(claim.expiresAt)))
    const timer = setTimeout(() => void refreshClaims(), Math.max(0, expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [claims, refreshClaims])

  useEffect(() => {
    if (!isScanning) clearInvitation()
  }, [isScanning, clearInvitation])
  // Hiding the panel (React Activity) ends its scan, so showing it again never creates an invitation by itself.
  useEffect(() => () => setScanKey(undefined), [])
  useEffect(() => {
    if (!invitation) return
    const timer = setTimeout(
      () => {
        clearInvitation()
        setInvitationEnd('expired')
      },
      Math.max(0, Date.parse(invitation.expiresAt) - Date.now())
    )
    return () => clearTimeout(timer)
  }, [invitation, clearInvitation])

  const decideClaim = async (claim: PairingClaim, capabilities: RemoteCapability[] | null) => {
    if (decidingClaimId) return
    setDecidingClaimId(claim.claimId)
    try {
      await ipcApi.request('api_gateway.remote.decide_pairing', { claimId: claim.claimId, capabilities })
      if (capabilities) {
        setStep('complete')
        setScanKey(undefined)
        toast.success(t('deviceConnections.claims.approved'))
      }
      setClaims((current) => current.filter((item) => item.claimId !== claim.claimId))
      clearInvitation()
    } catch (error) {
      toast.error(t('deviceConnections.claims.error', { message: getErrorMessage(error) }))
    } finally {
      setDecidingClaimId(undefined)
    }
  }

  const revokeDevice = useCallback(
    async ({ id, retired }: NonNullable<typeof revokeTarget>) => {
      if (isRevoking) return false
      try {
        await deleteDevice({ params: { id }, ...(retired ? { query: { retiredOnly: true } } : {}) })
        toast.success(t(retired ? 'common.delete_success' : 'deviceConnections.devices.revoked'))
        return true
      } catch {
        toast.error(t('common.delete_failed'))
        return false
      }
    },
    [deleteDevice, isRevoking, t]
  )

  const setLanAccess = async (enabled: boolean) => {
    if (apiGatewayLoading || isUpdatingLan) return
    clearInvitation()
    setIsUpdatingLan(true)
    try {
      if (enabled && !isGatewayAvailable && !(await startApiGateway())) return
      await ipcApi.request('api_gateway.lan.set_enabled', { enabled })
    } catch (error) {
      toast.error(t('deviceConnections.lan.error', { message: getErrorMessage(error) }))
    } finally {
      setIsUpdatingLan(false)
    }
  }

  const canBeginScan = isOnboardingComplete
    ? isRelayReady || isLanReady
    : isPathReady &&
      (path === 'lan' ? !isEditingEndpoint && hasSelectedAddress : path === 'official' || isRelayAddressSaved)
  const isSelectedAddressAvailable =
    activePath !== 'lan' ||
    !!invitation?.advertisedEndpoint ||
    selectedAddress === 'auto' ||
    invitation?.addressOptions.some(({ address }) => address === selectedAddress)
  const invitationRelay = activePath !== 'lan' && invitation?.relay
  const qrPayload =
    isScanning &&
    invitation &&
    (activePath === 'lan'
      ? invitation.addresses.length + invitation.endpoints.length > 0 &&
        JSON.stringify(invitation.advertisedEndpoint ?? null) === endpointKey
      : invitationRelay &&
        invitationRelay.origin === readyRelay?.origin &&
        invitationRelay.targetId === readyRelay.targetId) &&
    isSelectedAddressAvailable &&
    !isCreatingInvitation
      ? JSON.stringify({
          ...(invitationRelay
            ? { v: 4, endpoints: [], relay: invitationRelay }
            : invitation.advertisedEndpoint
              ? { v: 3, endpoints: invitation.endpoints }
              : {
                  v: 2,
                  port: invitation.port,
                  ips: selectedAddress === 'auto' ? invitation.addresses : [selectedAddress]
                }),
          t: 'cherry-studio-pair',
          name: invitation.hostname,
          invitationId: invitation.invitationId,
          invitationSecret: invitation.invitationSecret,
          desktopIdentity: invitation.desktopIdentity,
          protocolVersions: invitation.protocolVersions
        } satisfies PairingQr)
      : null
  const lanStatusAddress = advertisedEndpoint
    ? (advertisedEndpoint.inputUrl ?? directEndpointUrl(advertisedEndpoint))
    : selectedAddress !== 'auto'
      ? selectedAddress
      : null
  const AddressRow = isOnboardingComplete ? SettingRow : Field
  const addressControlClassName = isOnboardingComplete ? cn('ml-auto', settingsControlClasses.field) : 'w-full'
  const addressControls = (
    <>
      <AddressRow className={isOnboardingComplete ? undefined : 'gap-1.5'}>
        <FieldLabel htmlFor={addressOptionsId}>{t('deviceConnections.pairing.address')}</FieldLabel>
        <div className={cn('flex items-center gap-2', addressControlClassName)}>
          <Select
            value={isEditingEndpoint ? 'manual' : advertisedEndpoint ? 'configured' : selectedAddress}
            onValueChange={(value) => {
              if (value === 'manual') {
                setIsEditingEndpoint(true)
                return
              }
              setIsEditingEndpoint(false)
              if (value === 'configured') return
              void (async () => {
                try {
                  if (advertisedEndpoint) await setAdvertisedEndpoint(null)
                  setSelectedAddress(value)
                } catch {
                  toast.error(t('common.save_failed'))
                }
              })()
            }}
            disabled={isRefreshingAddresses}>
            <SelectTrigger
              ref={addressSelector}
              id={addressOptionsId}
              size={isOnboardingComplete ? 'sm' : 'default'}
              className="min-w-0 flex-1"
              title={
                advertisedEndpoint ? (advertisedEndpoint.inputUrl ?? directEndpointUrl(advertisedEndpoint)) : undefined
              }>
              <SelectValue />
            </SelectTrigger>
            <SelectContent
              align="start"
              position="popper"
              className={cn('max-h-80 max-w-[calc(100vw-2rem)]', settingsSelectContentClassName)}>
              <SelectGroup>
                <SelectItem value="auto">{t('deviceConnections.pairing.automatic')}</SelectItem>
                {advertisedEndpoint && (
                  <SelectItem value="configured" className="whitespace-normal break-all">
                    {advertisedEndpoint.inputUrl ?? directEndpointUrl(advertisedEndpoint)}
                  </SelectItem>
                )}
                {!hasSelectedAddress && (
                  <SelectItem value={selectedAddress} disabled>
                    {selectedAddress}
                  </SelectItem>
                )}
                {addresses.map(({ address, interfaceName }) => (
                  <SelectItem key={address} value={address} className="whitespace-normal break-all">
                    {address} ({interfaceName})
                  </SelectItem>
                ))}
                <SelectItem value="manual">{t('deviceConnections.endpoint.title')}</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
          <Tooltip content={t('deviceConnections.pairing.refreshAddresses')} asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className={cn('shrink-0 text-muted-foreground hover:text-foreground', isOnboardingComplete && 'size-8')}
              loading={isRefreshingAddresses}
              loadingIcon={<RefreshCw className="motion-safe:animate-spin" />}
              aria-label={t('deviceConnections.pairing.refreshAddresses')}
              onClick={() => void refreshAddresses().catch(() => {})}>
              {!isRefreshingAddresses && <RefreshCw />}
            </Button>
          </Tooltip>
        </div>
      </AddressRow>
      {isEditingEndpoint && (
        <RemoteEndpointSettings
          className={addressControlClassName}
          onClose={() => {
            setIsEditingEndpoint(false)
            addressSelector.current?.focus()
          }}
          endpoint={advertisedEndpoint}
          onSave={async (endpoint) => {
            await setAdvertisedEndpoint(endpoint)
            if (endpoint === null) setSelectedAddress('auto')
          }}
        />
      )}
      {(addressError || (!isLoadingAddresses && !hasSelectedAddress)) && (
        <p role="alert" className="text-sm text-error">
          {t('deviceConnections.pairing.addressUnavailable')}
        </p>
      )}
    </>
  )
  const lanDescription = t(
    isGatewayAvailable && isLanEnabled
      ? 'deviceConnections.pairing.requiresRunning'
      : 'deviceConnections.toggle.description'
  )
  const directSettings = (
    <section aria-label={t('deviceConnections.lan.title')} className="flex min-w-0 flex-col gap-2">
      <SettingRow>
        {!isDirectReady && (
          <p
            id={lanDescriptionId}
            className="min-w-0 flex-auto basis-48 text-xs leading-5 text-pretty text-muted-foreground">
            {lanDescription}
          </p>
        )}
        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
          {!isDirectReady && (
            <Button
              aria-describedby={lanDescriptionId}
              size="lg"
              loading={apiGatewayLoading || isUpdatingLan}
              onClick={() => void setLanAccess(true)}>
              {t(isGatewayAvailable && isLanEnabled ? 'common.retry' : 'deviceConnections.lan.enable')}
            </Button>
          )}
          {isLanEnabled && isGatewayAvailable && (
            <Button
              variant="ghost"
              size="sm"
              disabled={apiGatewayLoading || isUpdatingLan}
              onClick={() => void setLanAccess(false)}>
              {t('deviceConnections.lan.disable')}
            </Button>
          )}
        </div>
      </SettingRow>
      {!identityFailure && isDirectReady && discoveryStatus === 'unavailable' && (
        <p className="text-xs text-warning">{t('deviceConnections.discovery.unavailable')}</p>
      )}
      {isDirectReady && addressControls}
      {isDirectReady && (
        <Button
          size="lg"
          className="self-start"
          disabled={!!identityFailure || isEditingEndpoint || !hasSelectedAddress}
          onClick={beginScan}>
          {t('deviceConnections.setup.scan_action')}
          <ArrowRight className="size-4 rtl:rotate-180" />
        </Button>
      )}
    </section>
  )

  const isShowingScan = isScanning || (isPairingActive && isConnectionReady && claims.length > 0)
  const pathLabel =
    activePath === 'official'
      ? 'deviceConnections.relay.title'
      : activePath === 'lan'
        ? 'deviceConnections.lan.title'
        : 'deviceConnections.setup.self_hosted'
  const downloadLink = (
    <Button
      size="sm"
      variant="ghost"
      className="min-h-8 gap-1 font-normal text-muted-foreground hover:text-foreground"
      onClick={isOnboardingComplete ? undefined : () => setStep('download')}>
      {t('deviceConnections.downloadMobile')}
      <ArrowUpRight className="size-3.5 rtl:-rotate-90" />
    </Button>
  )
  const downloadDialog = (
    <Dialog>
      <DialogTrigger asChild>{downloadLink}</DialogTrigger>
      <DialogContent
        size="sm"
        closeLabel={t('common.close')}
        className="max-h-[calc(100dvh-1rem)] gap-6 overflow-y-auto overscroll-contain">
        <DialogHeader className="pe-6 text-start">
          <DialogTitle>{t('deviceConnections.downloadMobile')}</DialogTitle>
          <DialogDescription className="sr-only">{t('deviceConnections.downloadMobileHint')}</DialogDescription>
        </DialogHeader>
        <MobileAppDownload />
      </DialogContent>
    </Dialog>
  )
  const pairingContent =
    claims.length > 0 ? (
      claims.map((claim) => {
        const selected = selectedCapabilities[claim.claimId] ?? claim.capabilities
        return (
          <div
            key={claim.claimId}
            role="group"
            aria-label={t('deviceConnections.claims.title')}
            className="flex flex-col gap-3 rounded-lg border border-border p-3">
            <div className="min-w-0">
              <div className="truncate font-medium text-sm">{claim.deviceName}</div>
              <div className="text-muted-foreground text-xs">{claim.platform}</div>
            </div>
            <div className="font-mono text-2xl tracking-[0.3em]">{claim.verificationCode}</div>
            <div className="text-foreground-tertiary text-xs leading-5">{t('deviceConnections.claims.codeHint')}</div>
            <div className="flex flex-col gap-2">
              {claim.capabilities.map((capability) => (
                <div key={capability}>
                  <ControlRow
                    control={
                      <Checkbox
                        aria-describedby={
                          capability === 'configuration' ? `configuration-hint-${claim.claimId}` : undefined
                        }
                        checked={selected.includes(capability)}
                        onCheckedChange={(checked) =>
                          setSelectedCapabilities((current) => ({
                            ...current,
                            [claim.claimId]: claim.capabilities.filter((value) =>
                              value === capability ? checked === true : selected.includes(value)
                            )
                          }))
                        }
                      />
                    }>
                    {t(CAPABILITY_LABEL[capability])}
                  </ControlRow>
                  {capability === 'configuration' && (
                    <p id={`configuration-hint-${claim.claimId}`} className="mt-1 ps-6 text-xs text-muted-foreground">
                      {t('deviceConnections.capabilities.configuration_hint')}
                    </p>
                  )}
                </div>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <Button
                loading={decidingClaimId === claim.claimId}
                disabled={selected.length === 0}
                onClick={() => void decideClaim(claim, selected)}>
                {t('deviceConnections.claims.approve')}
              </Button>
              <Button
                variant="outline"
                disabled={decidingClaimId !== undefined}
                onClick={() => void decideClaim(claim, null)}>
                {t('deviceConnections.claims.reject')}
              </Button>
            </div>
          </div>
        )
      })
    ) : !isOnboardingComplete ? (
      <div className="mx-auto flex size-[200px] max-w-full shrink-0 items-center justify-center rounded-[20px] bg-[#efefef] p-3.5 dark:bg-muted">
        <div className="flex size-full flex-col items-center justify-center gap-2 rounded-[13px] bg-white p-2.5 text-center text-sm text-neutral-700">
          {qrPayload ? (
            <QRCodeSVG
              value={qrPayload}
              size={152}
              className="size-full"
              level="L"
              title={t('deviceConnections.pairing.title')}
            />
          ) : isCreatingInvitation ? (
            <span aria-live="polite">{t('common.loading')}</span>
          ) : invitation && !isSelectedAddressAvailable ? (
            <p role="alert" className="m-0 text-xs">
              {t('deviceConnections.pairing.addressUnavailable')}
            </p>
          ) : (
            <>
              <span aria-live="polite" className="text-xs">
                {t(invitationEnd ? INVITATION_END_LABEL[invitationEnd] : 'deviceConnections.pairing.failed')}
              </span>
              <Button
                variant="outline"
                size="sm"
                className="text-neutral-900"
                disabled={isUpdatingLan}
                onClick={() => void showPairingQr()}>
                {t('deviceConnections.pairing.refresh')}
              </Button>
            </>
          )}
        </div>
      </div>
    ) : (
      <div
        className={cn(
          'mx-auto flex aspect-square w-[206px] max-w-full flex-col items-center justify-center gap-2 rounded-lg p-3 text-center text-sm',
          qrPayload ? 'border border-border bg-white' : 'bg-muted'
        )}>
        {qrPayload ? (
          <QRCodeSVG
            value={qrPayload}
            size={180}
            className="h-auto max-w-full"
            level="L"
            title={t('deviceConnections.pairing.title')}
          />
        ) : isCreatingInvitation ? (
          <span aria-live="polite">{t('common.loading')}</span>
        ) : invitation && !isSelectedAddressAvailable ? (
          <p role="alert">{t('deviceConnections.pairing.addressUnavailable')}</p>
        ) : (
          <>
            <span aria-live="polite">
              {t(invitationEnd ? INVITATION_END_LABEL[invitationEnd] : 'deviceConnections.pairing.failed')}
            </span>
            <Button variant="outline" size="sm" disabled={isUpdatingLan} onClick={() => void showPairingQr()}>
              {t('deviceConnections.pairing.refresh')}
            </Button>
          </>
        )}
      </div>
    )
  const renderDevices = (entries: typeof devices, retired = false) => {
    const label = t(retired ? 'common.delete' : 'deviceConnections.devices.revoke')
    return (
      <div role="list">
        {entries.map((device) => {
          const displayName = device.customName ?? device.name
          const details = [
            device.platform,
            ...(retired
              ? []
              : [t('deviceConnections.devices.paired_on', { date: new Date(device.createdAt).toLocaleDateString() })]),
            ...(device.remoteAccess?.capabilities.map((capability) => t(CAPABILITY_LABEL[capability])) ?? [])
          ].join(' · ')
          return (
            <SettingRow
              key={device.id}
              role="listitem"
              className="flex-nowrap gap-3 border-b border-border/70 py-2 last:border-b-0">
              <div className="min-w-0">
                <div className="truncate text-sm font-medium">{displayName}</div>
                <div className="text-xs leading-4 text-muted-foreground">{details}</div>
              </div>
              {!retired && (
                <Tooltip content={t('deviceConnections.devices.rename')} asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="ml-auto size-8 shrink-0 text-muted-foreground"
                    aria-label={t('deviceConnections.devices.rename')}
                    onClick={() => {
                      renameSession.current += 1
                      setRenamingDevice(device)
                      setCustomName(displayName)
                    }}>
                    <Pencil />
                  </Button>
                </Tooltip>
              )}
              <Tooltip content={label} asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className={cn('size-8 shrink-0 text-muted-foreground hover:text-destructive', retired && 'ml-auto')}
                  disabled={isRevoking}
                  aria-label={label}
                  onClick={() => setRevokeTarget({ id: device.id, name: displayName, retired })}>
                  {retired ? <Trash2 /> : <Unlink />}
                </Button>
              </Tooltip>
            </SettingRow>
          )
        })}
      </div>
    )
  }
  const removalLabel = t(revokeTarget?.retired ? 'common.delete' : 'deviceConnections.devices.revoke')
  const pairedDevicesBody = devicesError ? (
    <Alert
      type="error"
      showIcon
      message={t('deviceConnections.devices.loadError')}
      action={
        <Button
          variant="outline"
          size="sm"
          loading={isRefreshingDevices}
          onClick={() => void refetchDevices().catch(() => {})}>
          {t('common.retry')}
        </Button>
      }
    />
  ) : isLoadingDevices ? (
    <div role="status" className="text-foreground-tertiary text-xs">
      {t('common.loading')}
    </div>
  ) : (
    renderDevices(devices)
  )

  return (
    <SettingsContentColumn
      theme={theme}
      width={isOnboardingComplete ? 'form' : 'wide'}
      className="@container min-w-0"
      viewportProps={{ ref: viewportRef, className: '[container-type:size]' }}
      contentProps={{ className: 'pb-18' }}
      innerClassName="flex min-h-full flex-col">
      <SettingsPageHeader
        title={t('deviceConnections.title')}
        description={isOnboardingComplete ? undefined : t('deviceConnections.description')}
        help={isOnboardingComplete ? t('deviceConnections.description') : undefined}
        actionLayout={isOnboardingComplete ? 'toolbar' : undefined}
        action={isOnboardingComplete ? downloadDialog : undefined}
      />

      {identityFailure && (
        <Alert
          type="warning"
          showIcon
          className="mb-4"
          message={t(
            isMac && identityFailure.status === 'retry'
              ? 'deviceConnections.identity.keychain'
              : 'deviceConnections.identity.unavailable'
          )}
          action={
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" loading={recovering} onClick={() => void recoverIdentity()}>
                {t('common.retry')}
              </Button>
              {identityFailure.status === 'reset' && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={recovering}
                  onClick={() => setResetRevision(identityFailure.revision)}>
                  {t('deviceConnections.identity.reset')}
                </Button>
              )}
            </div>
          }
        />
      )}
      {identityFailure?.status === 'reset' && (
        <ConfirmDialog
          open={resetRevision === identityFailure.revision}
          onOpenChange={(open) => !open && setResetRevision(undefined)}
          title={t('deviceConnections.identity.reset')}
          description={t('deviceConnections.identity.confirm', { devices: identityFailure.devices })}
          cancelText={t('common.cancel')}
          confirmText={t('common.reset')}
          destructive
          onConfirm={() => recoverIdentity(identityFailure.revision)}
        />
      )}

      {isOnboardingComplete ? (
        <>
          <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, 'mt-0')}>
            <SettingTitle role="heading" aria-level={2}>
              {t('deviceConnections.setup.connection')}
            </SettingTitle>
            <SettingDivider className={settingsFlatDividerClassName} />
            <RemoteConnectionSettings
              preferences={relayPreferences}
              draft={relayDraft}
              onDraftChange={setRelayDraft}
              isDirectReady={isDirectReady}
              isLanEnabled={isLanEnabled}
              isGatewayAvailable={isGatewayAvailable}
              isLanBusy={apiGatewayLoading || isUpdatingLan}
              onToggleLan={(enabled) => void setLanAccess(enabled)}
              lanStatusAddress={lanStatusAddress}
              discoveryUnavailable={discoveryStatus === 'unavailable'}
              addressControls={addressControls}
            />
            <SettingDivider className={settingsFlatDividerClassName} />
          </SettingGroup>
          <SettingGroup variant="plain" className={settingsFlatGroupClassName}>
            <SettingTitle className="flex-wrap gap-2">
              <span role="heading" aria-level={2}>
                {t('deviceConnections.devices.title')}
              </span>
              {!isShowingScan && (
                <Button
                  size="sm"
                  variant={devices.length === 0 ? 'default' : 'outline'}
                  className="ml-auto min-h-8"
                  disabled={!!identityFailure || !canBeginScan}
                  onClick={beginScan}>
                  <QrCode className="size-3.5" />
                  {t('deviceConnections.pairing.title')}
                </Button>
              )}
            </SettingTitle>
            <SettingDivider className={settingsFlatDividerClassName} />
            {!identityFailure && !canBeginScan && !isShowingScan && (
              <p className="mb-2 text-xs text-muted-foreground">{t('deviceConnections.pairing.enableChannelHint')}</p>
            )}
            {isShowingScan && (
              <div className="flex flex-col gap-4">
                {isScanning && claims.length === 0 && (
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-sm font-medium">{t('deviceConnections.setup.scan')}</div>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {t('deviceConnections.pairing.hint')} · {t(pathLabel)}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {isRelayReady && isLanReady && (
                        <SegmentedControl<'relay' | 'lan'>
                          size="sm"
                          value={managedQrChannel}
                          aria-label={t('deviceConnections.setup.path')}
                          options={[
                            { value: 'relay', label: t('deviceConnections.pairing.channel.relay') },
                            { value: 'lan', label: t('deviceConnections.pairing.channel.lan') }
                          ]}
                          onValueChange={(next) => {
                            setPreferredQrChannel(next)
                            setScanKey(next === 'lan' ? lanPathKey : relayPathKey)
                          }}
                        />
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        className="shrink-0 font-normal text-muted-foreground"
                        onClick={() => {
                          clearInvitation()
                          setScanKey(undefined)
                        }}>
                        {t('common.close')}
                      </Button>
                    </div>
                  </div>
                )}
                {pairingContent}
                {(devicesError || isLoadingDevices || devices.length > 0) && (
                  <SettingDivider className={settingsFlatDividerClassName} />
                )}
              </div>
            )}
            {devicesError || isLoadingDevices || devices.length > 0 ? (
              pairedDevicesBody
            ) : !isShowingScan ? (
              <p className="py-2 text-sm text-muted-foreground">{t('deviceConnections.devices.empty')}</p>
            ) : null}
            <SettingDivider className={settingsFlatDividerClassName} />
          </SettingGroup>
        </>
      ) : step === 'download' && isLoadingDevices ? (
        <div role="status" className="px-4 text-sm text-muted-foreground">
          {t('common.loading')}
        </div>
      ) : (
        <div className="grid w-full min-w-0 grid-cols-1 items-start gap-6 @lg:grid-cols-[minmax(0,1fr)_minmax(10rem,35%)] @lg:gap-8">
          <div className="min-w-0 self-start">
            <DeviceOnboardingStepper
              activeStep={step === 'download' ? 'download' : 'connect'}
              onStepChange={(next) => {
                if (next === 'download') {
                  clearInvitation()
                  setScanKey(undefined)
                }
                setStep(next)
              }}
              className="mb-8 px-4 pt-2"
            />
            {step === 'download' ? (
              <DeviceDownloadStep onContinue={() => setStep('connect')} />
            ) : (
              <div className="flex flex-col gap-4">
                <section className="flex flex-col gap-4 px-4 [@container(max-height:160px)]:gap-1">
                  <SettingTitle
                    ref={pairingHeadingRef}
                    role="heading"
                    aria-level={2}
                    className="[@container(max-height:160px)]:leading-4.5">
                    {t('deviceConnections.pairing.title')}
                  </SettingTitle>
                  <SettingDivider
                    className={cn(settingsFlatDividerClassName, 'my-0 [@container(max-height:160px)]:hidden')}
                  />
                  {!isShowingScan && (
                    <RemoteRelaySettings
                      directSettings={directSettings}
                      preferences={relayPreferences}
                      path={path}
                      onCustomPath={setCustomPath}
                      isReady={!identityFailure && isPathReady}
                      onScan={beginScan}
                      draft={relayDraft}
                      onDraftChange={setRelayDraft}
                    />
                  )}
                  {isScanning && claims.length === 0 && (
                    <p className="text-xs text-muted-foreground">{t('deviceConnections.pairing.hint')}</p>
                  )}

                  {isShowingScan && pairingContent}
                  {isScanning && !claims.length && (
                    <>
                      <p className="text-center text-sm text-muted-foreground">{t(pathLabel)}</p>
                      <Button
                        variant="ghost"
                        className="self-start font-normal"
                        onClick={() => {
                          clearInvitation()
                          setScanKey(undefined)
                        }}>
                        <ArrowLeft />
                        {t('deviceConnections.setup.back')}
                      </Button>
                    </>
                  )}
                  <SettingDivider className={cn(settingsFlatDividerClassName, 'my-0')} />
                  <div className="-ms-2.5 flex justify-start">{downloadLink}</div>
                </section>
                {(devicesError || isLoadingDevices) && (
                  <SettingGroup variant="plain" className={settingsFlatGroupClassName}>
                    <SettingTitle role="heading" aria-level={2}>
                      {t('deviceConnections.devices.title')}
                    </SettingTitle>
                    <SettingDivider className={settingsFlatDividerClassName} />
                    {pairedDevicesBody}
                    <SettingDivider className={settingsFlatDividerClassName} />
                  </SettingGroup>
                )}
              </div>
            )}
          </div>
          <MobileAppShowcase isScanning={isShowingScan} />
        </div>
      )}
      {!devicesError && !isLoadingDevices && retiredDevices.length > 0 && (
        <SettingGroup variant="plain" className={settingsFlatGroupClassName}>
          <SettingTitle role="heading" aria-level={2}>
            {t('deviceConnections.devices.retired')}
          </SettingTitle>
          <SettingDivider className={settingsFlatDividerClassName} />
          {renderDevices(retiredDevices, true)}
          <SettingDivider className={settingsFlatDividerClassName} />
        </SettingGroup>
      )}
      <Dialog
        open={!!renamingDevice}
        onOpenChange={(open) => {
          if (!open) closeRename()
        }}>
        <DialogContent closeLabel={t('common.close')}>
          <DialogHeader>
            <DialogTitle>{t('deviceConnections.devices.renameTitle')}</DialogTitle>
            <DialogDescription>
              {t('deviceConnections.devices.renameHint', { name: renamingDevice?.name })}
            </DialogDescription>
          </DialogHeader>
          <Field>
            <FieldLabel htmlFor="paired-device-name">{t('deviceConnections.devices.renameLabel')}</FieldLabel>
            <Input
              id="paired-device-name"
              maxLength={64}
              value={customName}
              onChange={(event) => setCustomName(event.target.value)}
              autoFocus
            />
          </Field>
          <DialogFooter>
            {renamingDevice?.customName && (
              <Button variant="ghost" loading={isRenaming} onClick={() => void saveRename(null)}>
                {t('deviceConnections.devices.renameReset')}
              </Button>
            )}
            <Button variant="outline" onClick={closeRename}>
              {t('common.cancel')}
            </Button>
            <Button disabled={!customName.trim()} loading={isRenaming} onClick={() => void saveRename(customName)}>
              {t('common.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!revokeTarget}
        onOpenChange={(open) => !open && setRevokeTarget(undefined)}
        title={removalLabel}
        description={
          revokeTarget?.retired
            ? t('deviceConnections.devices.deleteRetired', { name: revokeTarget.name })
            : revokeTarget?.name
        }
        cancelText={t('common.cancel')}
        confirmText={removalLabel}
        destructive
        onConfirm={() => revokeTarget && revokeDevice(revokeTarget)}
      />
    </SettingsContentColumn>
  )
}
