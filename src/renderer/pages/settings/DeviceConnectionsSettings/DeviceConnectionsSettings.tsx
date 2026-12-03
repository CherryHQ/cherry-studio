import { ArrowLeft, ArrowRight, ArrowUpRight, Check, RefreshCw, Trash2 } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import type React from 'react'
import type { FC } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { directEndpointUrl } from '@cherrystudio/remote-protocol'
import type { PairingQr, RemoteCapability } from '@cherrystudio/remote-protocol'
import {
  Alert,
  Accordion,
  AccordionItem,
  AccordionTrigger,
  AccordionContent,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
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
import { SettingRowTitle, SettingsContentColumn, SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { useApiGateway } from '@renderer/hooks/useApiGateway'
import { useTheme } from '@renderer/hooks/useTheme'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { OutputFor } from '@shared/ipc/types'
import { isOfficialRelayOrigin } from '@shared/utils/officialRelay'

import { MobileAppDownload } from './MobileAppDownload'
import { MobileAppShowcase } from './MobileAppShowcase'
import { RemoteEndpointSettings } from './RemoteEndpointSettings'
import { type PairingPath, RemoteRelaySettings, useRelayPreferences } from './RemoteRelaySettings'

const ENDPOINT_PREFERENCE_OPTIONS = { optimistic: false }
const LAN_HOST = '0.0.0.0'
const CAPABILITY_LABEL = {
  configuration: 'deviceConnections.capabilities.configuration',
  agent: 'deviceConnections.capabilities.agent'
} as const

type Invitation = OutputFor<'api_gateway.remote.create_invitation'>
type PairingClaim = OutputFor<'api_gateway.remote.list_claims'>[number]

const DeviceConnectionsSettings: FC = () => {
  const { theme } = useTheme()
  const { t } = useTranslation()
  const [step, setStep] = usePersistCache('settings.device_connections.step')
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
  const discoveryStatus = useSharedCacheValue('feature.remote_access.discovery_status')
  const lanRunning = useSharedCacheValue('feature.api_gateway.lan_running') ?? false
  const relay = useSharedCacheValue('feature.remote_access.relay_status')
  const readyRelay = relay?.endpoint
  const {
    data: devices = [],
    isLoading: isLoadingDevices,
    isRefreshing: isRefreshingDevices,
    error: devicesError,
    refetch: refetchDevices
  } = useQuery('/api-gateway/paired-devices')
  const { trigger: deleteDevice, isLoading: isRevoking } = useMutation('DELETE', '/api-gateway/paired-devices/:id', {
    refresh: ['/api-gateway/paired-devices']
  })

  const onboardingComplete = step === 'complete' || devices.length > 0
  const pairingActive = onboardingComplete || step === 'connect'

  useEffect(() => {
    if (devices.length > 0 && step !== 'complete') setStep('complete')
  }, [devices.length, step, setStep])

  const lanEnabled = apiGatewayConfig.host === LAN_HOST
  const gatewayAvailable = apiGatewayConfig.enabled && apiGatewayRunning
  const directReady = lanEnabled && lanRunning && gatewayAvailable
  const connectionReady = directReady || !!readyRelay
  const [editingEndpoint, setEditingEndpoint] = useState(false)
  const addressSelector = useRef<HTMLButtonElement>(null)
  const relayPreferences = useRelayPreferences()
  const { enabled: relayEnabled, origin, mode } = relayPreferences.values
  const [customPath, setCustomPath] = useState<'lan' | 'relay'>()
  const path: PairingPath =
    mode === 'official' || (mode !== 'custom' && !origin) ? 'official' : (customPath ?? (origin ? 'relay' : 'lan'))
  const pathReady =
    path === 'lan'
      ? directReady
      : !!(
          relayEnabled &&
          relay?.status === 'connected' &&
          readyRelay &&
          (path === 'official' ? isOfficialRelayOrigin(readyRelay.origin) : readyRelay.origin === origin)
        )
  const pathKey = path === 'lan' ? path + endpointKey : JSON.stringify([path, readyRelay?.origin, readyRelay?.targetId])
  const [scanKey, setScanKey] = useState<string>()
  const scanning = pairingActive && pathReady && scanKey === pathKey
  const beginScan = () => setScanKey(pathKey)
  const {
    data: addresses = [],
    isValidating: refreshingAddresses,
    mutate: refreshAddresses,
    error: addressError
  } = useSWR(
    pairingActive && path === 'lan' && directReady && !scanning ? 'api_gateway.remote.address_options' : null,
    () => ipcApi.request('api_gateway.remote.address_options'),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )
  const [invitation, setInvitation] = useState<Invitation>()
  const [selectedAddress, setSelectedAddress] = useState('auto')
  const [invitationExpired, setInvitationExpired] = useState(false)
  const [claims, setClaims] = useState<PairingClaim[]>([])
  const [selectedCapabilities, setSelectedCapabilities] = useState<Record<string, RemoteCapability[]>>({})
  const [decidingClaimId, setDecidingClaimId] = useState<string>()
  const [isCreatingInvitation, setIsCreatingInvitation] = useState(false)
  const [isUpdatingLan, setIsUpdatingLan] = useState(false)
  const [revokingId, setRevokingId] = useState<string>()
  const invitationRequestId = useRef(0)
  const claimRequestId = useRef(0)

  const clearInvitation = useCallback(() => {
    invitationRequestId.current += 1
    setInvitation(undefined)
    setIsCreatingInvitation(false)
  }, [])

  const refreshClaims = useCallback(async () => {
    if (!connectionReady || !pairingActive) return
    const requestId = ++claimRequestId.current
    try {
      const pending = await ipcApi.request('api_gateway.remote.list_claims')
      if (requestId === claimRequestId.current) setClaims(pending)
    } catch {
      if (requestId === claimRequestId.current) setClaims([])
    }
  }, [connectionReady, pairingActive])

  useDataChange('/api-gateway/paired-devices', () => void refetchDevices())
  useIpcOn('api_gateway.remote.pairing_changed', () => void refreshClaims())

  const showPairingQr = useCallback(async () => {
    if (!scanning) return
    const requestId = ++invitationRequestId.current
    setIsCreatingInvitation(true)
    setInvitationExpired(false)
    setInvitation(undefined)
    try {
      const result = await ipcApi.request('api_gateway.remote.create_invitation')
      if (requestId === invitationRequestId.current && Date.parse(result.expiresAt) > Date.now()) setInvitation(result)
    } catch (error) {
      if (requestId === invitationRequestId.current) {
        toast.error(t('deviceConnections.pairing.error') + ((error as Error).message || error))
      }
    } finally {
      if (requestId === invitationRequestId.current) setIsCreatingInvitation(false)
    }
  }, [scanning, t])

  useEffect(() => {
    setClaims([])
    void refreshClaims()
    return () => {
      claimRequestId.current += 1
    }
  }, [refreshClaims])

  useEffect(() => {
    if (!scanning) setScanKey(undefined)
    clearInvitation()
    void showPairingQr()
    return () => {
      invitationRequestId.current += 1
    }
  }, [scanning, clearInvitation, showPairingQr, pathKey])
  useEffect(() => {
    if (!invitation) return
    const timer = setTimeout(
      () => {
        clearInvitation()
        setInvitationExpired(true)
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
      toast.error(t('deviceConnections.claims.error') + ((error as Error).message || error))
    } finally {
      setDecidingClaimId(undefined)
    }
  }

  const revokeDevice = useCallback(
    async (id: string) => {
      if (isRevoking) return
      setRevokingId(id)
      try {
        await deleteDevice({ params: { id } })
        toast.success(t('deviceConnections.devices.revoked'))
      } catch {
        toast.error(t('common.delete_failed'))
      } finally {
        setRevokingId(undefined)
      }
    },
    [deleteDevice, isRevoking, t]
  )

  const setLanAccess = async (enabled: boolean) => {
    if (apiGatewayLoading || isUpdatingLan) return
    clearInvitation()
    setIsUpdatingLan(true)
    try {
      if (enabled && !gatewayAvailable && !(await startApiGateway())) return
      await ipcApi.request('api_gateway.lan.set_enabled', { enabled })
    } catch (error) {
      toast.error(t('deviceConnections.lan.error') + ((error as Error).message || error))
    } finally {
      setIsUpdatingLan(false)
    }
  }

  const listHasSelection =
    selectedAddress === 'auto' || !!advertisedEndpoint || addresses.some(({ address }) => address === selectedAddress)
  const selectedAddressAvailable =
    path !== 'lan' ||
    !!invitation?.advertisedEndpoint ||
    selectedAddress === 'auto' ||
    invitation?.addressOptions.some(({ address }) => address === selectedAddress)
  const invitationRelay = path !== 'lan' && invitation?.relay
  const qrPayload =
    scanning &&
    invitation &&
    (path === 'lan'
      ? invitation.addresses.length + invitation.endpoints.length > 0 &&
        JSON.stringify(invitation.advertisedEndpoint ?? null) === endpointKey
      : invitationRelay &&
        invitationRelay.origin === readyRelay?.origin &&
        invitationRelay.targetId === readyRelay.targetId) &&
    selectedAddressAvailable &&
    !isCreatingInvitation
      ? JSON.stringify({
          ...(invitationRelay
            ? { v: 4, endpoints: invitation.endpoints, relay: invitationRelay }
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
  const directSettings = (
    <section aria-label={t('deviceConnections.lan.title')} className="flex flex-col items-start gap-3">
      {!directReady && (
        <p className="text-sm text-muted-foreground">
          {t(
            gatewayAvailable && lanEnabled
              ? 'deviceConnections.pairing.requiresRunning'
              : 'deviceConnections.toggle.description'
          )}
        </p>
      )}
      {directReady && discoveryStatus === 'unavailable' && (
        <p className="text-xs text-warning">{t('deviceConnections.discovery.unavailable')}</p>
      )}
      {directReady && (
        <div className="flex w-full flex-col gap-1.5">
          <label htmlFor="pairing-address-options" className="text-sm text-foreground">
            {t('deviceConnections.pairing.address')}
          </label>
          <div className="flex w-full items-start gap-2">
            <Select
              value={editingEndpoint ? 'manual' : advertisedEndpoint ? 'configured' : selectedAddress}
              onValueChange={(value) => {
                if (value === 'manual') {
                  setEditingEndpoint(true)
                  return
                }
                setEditingEndpoint(false)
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
              disabled={refreshingAddresses}>
              <SelectTrigger
                ref={addressSelector}
                id="pairing-address-options"
                className="h-auto min-h-9.5 w-full min-w-0 [&_[data-slot=select-value]]:line-clamp-none [&_[data-slot=select-value]]:whitespace-normal [&_[data-slot=select-value]]:break-all">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="max-h-80 max-w-[calc(100vw-2rem)]">
                <SelectGroup>
                  <SelectItem value="auto">{t('deviceConnections.pairing.automatic')}</SelectItem>
                  {advertisedEndpoint && (
                    <SelectItem value="configured" className="whitespace-normal break-all">
                      {advertisedEndpoint.inputUrl ?? directEndpointUrl(advertisedEndpoint)}
                    </SelectItem>
                  )}
                  {!listHasSelection && (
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
            <Tooltip content={t('deviceConnections.pairing.refreshAddresses')}>
              <Button
                variant="outline"
                size="icon"
                className="size-9.5 shrink-0"
                disabled={refreshingAddresses}
                aria-busy={refreshingAddresses}
                aria-label={t('deviceConnections.pairing.refreshAddresses')}
                onClick={() => void refreshAddresses().catch(() => {})}>
                <RefreshCw className={refreshingAddresses ? 'motion-safe:animate-spin' : undefined} />
              </Button>
            </Tooltip>
          </div>
        </div>
      )}
      {directReady && editingEndpoint && (
        <RemoteEndpointSettings
          onClose={() => {
            setEditingEndpoint(false)
            addressSelector.current?.focus()
          }}
          endpoint={advertisedEndpoint}
          onSave={async (endpoint) => {
            await setAdvertisedEndpoint(endpoint)
            if (endpoint === null) setSelectedAddress('auto')
          }}
        />
      )}
      {directReady && (addressError || !listHasSelection) && (
        <p role="alert" className="text-sm text-error">
          {t('deviceConnections.pairing.addressUnavailable')}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {directReady ? (
          <Button className="h-9.5" disabled={editingEndpoint || !listHasSelection} onClick={beginScan}>
            {t('deviceConnections.setup.scan_action')}
            <ArrowRight />
          </Button>
        ) : (
          <Button
            className="h-9.5"
            loading={apiGatewayLoading || isUpdatingLan}
            onClick={() => void setLanAccess(true)}>
            {t(gatewayAvailable && lanEnabled ? 'common.retry' : 'deviceConnections.lan.enable')}
          </Button>
        )}
        {lanEnabled && gatewayAvailable && (
          <Button
            variant="ghost"
            size="sm"
            disabled={apiGatewayLoading || isUpdatingLan}
            onClick={() => void setLanAccess(false)}>
            {t('deviceConnections.lan.disable')}
          </Button>
        )}
      </div>
    </section>
  )

  const showingScan = scanning || (pairingActive && connectionReady && claims.length > 0)
  const pathLabel =
    path === 'official'
      ? 'deviceConnections.relay.title'
      : path === 'lan'
        ? 'deviceConnections.lan.title'
        : 'deviceConnections.setup.self_hosted'
  const showShowcase = !onboardingComplete
  const downloadLink = (
    <Button
      size="sm"
      variant="link"
      className="gap-1 px-0 font-normal text-muted-foreground shadow-none dark:text-muted-foreground"
      onClick={onboardingComplete ? undefined : () => setStep('download')}>
      {t('deviceConnections.downloadMobile')}
      <ArrowUpRight className="size-3.5 rtl:-rotate-90" />
    </Button>
  )

  return (
    <SettingsContentColumn
      theme={theme}
      className="@container min-w-0"
      contentProps={{ className: 'pb-18' }}
      innerClassName="flex min-h-full flex-col">
      <SettingsPageHeader title={t('deviceConnections.title')} description={t('deviceConnections.description')} />

      <div
        className={cn(
          'mt-6 grid w-full min-w-0 max-w-4xl items-start justify-between gap-8 px-4',
          showShowcase ? '@2xl:grid-cols-[minmax(0,26.25rem)_minmax(9rem,14.5rem)]' : 'max-w-md'
        )}>
        {!onboardingComplete && step === 'download' && isLoadingDevices ? (
          <div role="status" className="text-muted-foreground text-sm">
            {t('common.loading')}
          </div>
        ) : !onboardingComplete && step === 'download' ? (
          <div className="flex min-w-0 items-center justify-center py-8">
            <div className="w-full max-w-sm space-y-8 text-center">
              <p className="text-muted-foreground text-sm leading-6">{t('deviceConnections.downloadMobileHint')}</p>
              <MobileAppDownload />
              <Button className="w-full" onClick={() => setStep('connect')}>
                {t('deviceConnections.guide.continue')}
                <ArrowRight className="size-4 rtl:rotate-180" />
              </Button>
            </div>
          </div>
        ) : (
          <div className="min-w-0 self-start">
            <div className="flex flex-col gap-4">
              <section>
                <SectionFields>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <h2 className="text-sm font-medium text-foreground">{t('deviceConnections.pairing.title')}</h2>

                    {onboardingComplete ? (
                      <Dialog>
                        <DialogTrigger asChild>{downloadLink}</DialogTrigger>
                        <DialogContent size="sm" closeLabel={t('common.close')} className="gap-6">
                          <DialogHeader className="pe-6 text-start">
                            <DialogTitle>{t('deviceConnections.downloadMobile')}</DialogTitle>
                            <DialogDescription className="sr-only">
                              {t('deviceConnections.downloadMobileHint')}
                            </DialogDescription>
                          </DialogHeader>
                          <MobileAppDownload />
                        </DialogContent>
                      </Dialog>
                    ) : (
                      downloadLink
                    )}
                  </div>
                  <ol aria-label={t('deviceConnections.pairing.title')} className="mb-2 flex items-center gap-3">
                    {(['deviceConnections.setup.connection', 'deviceConnections.setup.scan'] as const).map(
                      (label, i) => {
                        const active = i === Number(showingScan)
                        return (
                          <li
                            key={label}
                            aria-current={active ? 'step' : undefined}
                            className={cn(
                              'flex items-center gap-2 text-sm',
                              active ? 'text-foreground' : 'text-muted-foreground'
                            )}>
                            {i === 1 && <span aria-hidden="true" className="me-1 h-px w-9 bg-border" />}
                            <span
                              aria-hidden="true"
                              className={cn(
                                'grid size-5.5 place-items-center rounded-full text-xs',
                                active ? 'bg-foreground text-background' : 'bg-muted'
                              )}>
                              {i === 0 && showingScan ? <Check className="size-3.5" /> : i + 1}
                            </span>
                            {t(label)}
                          </li>
                        )
                      }
                    )}
                  </ol>
                  {!showingScan && (
                    <RemoteRelaySettings
                      directSettings={directSettings}
                      preferences={relayPreferences}
                      path={path}
                      onCustomPath={setCustomPath}
                      ready={pathReady}
                      onScan={beginScan}
                    />
                  )}
                  {scanning && claims.length === 0 && (
                    <p className="text-xs text-muted-foreground">{t('deviceConnections.pairing.hint')}</p>
                  )}

                  {showingScan &&
                    (claims.length > 0 ? (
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
                            <div className="text-foreground-tertiary text-xs leading-5">
                              {t('deviceConnections.claims.codeHint')}
                            </div>
                            <div className="flex flex-col gap-2">
                              {claim.capabilities.map((capability) => (
                                <div key={capability}>
                                  <label className="flex items-center gap-2 text-sm">
                                    <Checkbox
                                      aria-describedby={
                                        capability === 'configuration'
                                          ? `configuration-hint-${claim.claimId}`
                                          : undefined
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
                                    {t(CAPABILITY_LABEL[capability])}
                                  </label>
                                  {capability === 'configuration' && (
                                    <p
                                      id={`configuration-hint-${claim.claimId}`}
                                      className="mt-1 ps-6 text-xs text-muted-foreground">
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
                            level="M"
                            title={t('deviceConnections.pairing.title')}
                          />
                        ) : isCreatingInvitation ? (
                          <span aria-live="polite">{t('common.loading')}</span>
                        ) : invitation && !selectedAddressAvailable ? (
                          <p role="alert">{t('deviceConnections.pairing.addressUnavailable')}</p>
                        ) : (
                          <>
                            <span aria-live="polite">
                              {t(
                                invitationExpired
                                  ? 'deviceConnections.pairing.expired'
                                  : 'deviceConnections.pairing.failed'
                              )}
                            </span>
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={isUpdatingLan}
                              onClick={() => void showPairingQr()}>
                              {t('deviceConnections.pairing.refresh')}
                            </Button>
                          </>
                        )}
                      </div>
                    ))}
                  {scanning && !claims.length && (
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
                </SectionFields>
              </section>
              {(devicesError || isLoadingDevices || devices.length > 0) && (
                <section className="border-t border-border pt-4">
                  <SectionFields>
                    <SettingRowTitle className="font-medium">{t('deviceConnections.devices.title')}</SettingRowTitle>
                    {devicesError ? (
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
                      <Accordion type="single" collapsible>
                        {devices.map((device) => (
                          <AccordionItem key={device.id} value={device.id} className="border-0 first:border-0">
                            <AccordionTrigger className="py-2">
                              <span className="min-w-0">
                                <span className="block truncate font-medium text-sm">{device.name}</span>
                                <span className="block text-muted-foreground font-normal text-xs">
                                  {device.platform} ·{' '}
                                  {t('deviceConnections.devices.paired_on', {
                                    date: new Date(device.createdAt).toLocaleDateString()
                                  })}
                                </span>
                              </span>
                            </AccordionTrigger>
                            <AccordionContent className="flex items-center justify-between gap-2">
                              {device.remoteAccess && (
                                <div className="mt-1 flex flex-wrap gap-1">
                                  {device.remoteAccess.capabilities.map((capability) => (
                                    <span key={capability} className="text-xs font-normal text-muted-foreground">
                                      {t(CAPABILITY_LABEL[capability])}
                                    </span>
                                  ))}
                                </div>
                              )}
                              <Tooltip content={t('deviceConnections.devices.revoke')}>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  loading={revokingId === device.id}
                                  aria-label={t('deviceConnections.devices.revoke')}
                                  onClick={() => void revokeDevice(device.id)}>
                                  {revokingId !== device.id && <Trash2 size={14} />}
                                </Button>
                              </Tooltip>
                            </AccordionContent>
                          </AccordionItem>
                        ))}
                      </Accordion>
                    )}
                  </SectionFields>
                </section>
              )}
            </div>
          </div>
        )}
        {showShowcase && <MobileAppShowcase scanning={showingScan} pairing={pairingActive} />}
      </div>
    </SettingsContentColumn>
  )
}

const SectionFields = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('flex flex-col gap-4', className)} {...props} />
)

export default DeviceConnectionsSettings
