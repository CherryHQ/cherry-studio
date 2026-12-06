import {
  ChevronDown,
  ExternalLink,
  Eye,
  EyeOff,
  Laptop,
  Network,
  Play,
  RotateCcw,
  Search,
  Square,
  Terminal
} from 'lucide-react'
import { type ReactNode, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'
import { v4 as uuidv4 } from 'uuid'

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Button,
  ButtonGroup,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IndicatorLight,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputNumber,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import CopyButton from '@renderer/components/CopyButton'
import { GatewayIcon } from '@renderer/components/icons/GatewayIcon'
import ModelListRow from '@renderer/components/ModelListRow'
import {
  SettingDescription,
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { DynamicVirtualList, type DynamicVirtualListRef } from '@renderer/components/VirtualList'
import { useApiGateway } from '@renderer/hooks/useApiGateway'
import { useTheme } from '@renderer/hooks/useTheme'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { cn } from '@renderer/utils/style'
import type { ThemeMode } from '@shared/data/preference/preferenceTypes'
import { gatewayClientOrigin } from '@shared/utils/apiGateway'

const PORT_MIN = 1000
const PORT_MAX = 65535
const MODEL_ROW_HEIGHT = 48
const MODEL_LIST_MAX_ROWS = 4
const connectionRow = 'grid min-w-0 items-center gap-x-4 gap-y-1.5 py-1 @min-[29rem]:grid-cols-[9rem_minmax(0,1fr)]'

const gatewayNode = 'absolute grid size-7 place-items-center rounded-md border bg-card text-success [&>svg]:size-3.5'

function GatewayIllustration({ running, sharing, theme }: { running: boolean; sharing: boolean; theme?: ThemeMode }) {
  return (
    <SettingGroup
      aria-hidden="true"
      theme={theme}
      className={cn(
        'pointer-events-none relative mt-0 flex h-24 items-center justify-center overflow-hidden p-0',
        !running && 'grayscale'
      )}>
      <div className="absolute inset-0 bg-[radial-gradient(var(--success-border)_1px,transparent_1px)] mask-[radial-gradient(ellipse,black,transparent_75%)] bg-size-[11px_11px]" />
      <div className={cn('relative h-24 w-full max-w-52', !running && 'opacity-60')}>
        <div className="absolute start-[17%] top-12 w-[26%] border-t border-success-border" />
        <div className="absolute start-[57%] top-6 h-6 w-[25%] rounded-ss-lg border-s border-t border-success-border" />
        <div
          className={cn(
            'absolute start-[57%] top-12 h-6 w-[25%] rounded-es-lg border-s border-b border-success-border',
            !sharing && 'border-dashed'
          )}
        />
        <div className={cn(gatewayNode, 'start-[5%] top-8')}>
          <Terminal />
        </div>
        <div className={cn(gatewayNode, 'end-[6%] top-2')}>
          <Laptop />
        </div>
        <div className={cn(gatewayNode, 'end-[6%] top-16', !sharing && 'text-muted-foreground opacity-60')}>
          <Network />
        </div>
        <div className="absolute start-[33%] top-1/2 grid h-12 w-14 -translate-y-1/2 place-items-center rounded-xl border border-success-border bg-linear-to-br from-card to-success-subtle text-success">
          <GatewayIcon width={25} height={25} />
          <span className="absolute end-1.5 bottom-1.5 size-1 rounded-full bg-current" />
        </div>
      </div>
    </SettingGroup>
  )
}

export function ApiGatewayContent({
  title,
  className,
  innerClassName
}: {
  title: string
  className?: string
  innerClassName?: string
}) {
  const { t } = useTranslation()
  const { theme } = useTheme()
  return (
    <SettingsContentColumn theme={theme} className={className} innerClassName={cn('pb-6', innerClassName)}>
      <ApiGatewayPanel
        renderHeader={(controls) => (
          <SettingsPageHeader title={title} description={t('apiGateway.description')} action={controls} />
        )}
      />
    </SettingsContentColumn>
  )
}

function GatewayEndpoints({ origin }: { origin: string }) {
  const { t } = useTranslation()
  const endpoints = [
    [t('settings.models.base_url'), '/v1'],
    [t('settings.provider.more_endpoints.openai_chat'), '/v1/chat/completions'],
    [t('settings.provider.more_endpoints.openai_responses'), '/v1/responses'],
    [t('endpoint_type.anthropic'), '/v1/messages']
  ] as const

  return (
    <dl className="divide-y divide-border-subtle">
      {endpoints.map(([label, path]) => {
        const url = origin + path
        const isBaseUrl = path === '/v1'
        return (
          <div key={path} className={connectionRow}>
            <dt
              className={cn(
                'min-w-0 text-[13.5px] leading-5 wrap-anywhere',
                isBaseUrl ? 'text-foreground' : 'text-muted-foreground'
              )}>
              {label}
            </dt>
            <dd className="flex min-h-8 min-w-0 items-center justify-between gap-2">
              <code className="min-w-0 font-mono text-xs wrap-anywhere text-foreground select-text">
                {origin}
                <wbr />
                {path}
              </code>
              <Button variant="ghost" size="icon-sm" className="text-muted-foreground" asChild>
                <CopyButton textToCopy={url} aria-label={`${t('common.copy')} · ${label}`} successFeedback="icon" />
              </Button>
            </dd>
          </div>
        )
      })}
    </dl>
  )
}

function GatewayModels({ theme }: { theme?: ThemeMode }) {
  const { t } = useTranslation()
  const [search, setSearch] = useState('')
  const listRef = useRef<DynamicVirtualListRef>(null)
  const { data, error, isLoading } = useSWR('api_gateway.models', () => ipcApi.request('api_gateway.models'))
  const query = search.trim().toLowerCase()
  const models =
    data?.filter(({ id, name, owned_by }) => `${name} ${id} ${owned_by}`.toLowerCase().includes(query)) ?? []

  // The card clips the focusable model list, so it draws the list's focus border and halo.
  return (
    <SettingGroup
      theme={theme}
      aria-label={t('common.models')}
      className="overflow-hidden p-0 has-[[data-slot=scroll-area-viewport]:focus-visible]:border-ring has-[[data-slot=scroll-area-viewport]:focus-visible]:outline-3">
      <SettingTitle className="flex-wrap gap-2">
        <span>{t('common.models')}</span>
        <InputGroup
          size="sm"
          className="w-52 max-w-full bg-background-subtle font-normal select-text has-[[data-slot=input-group-control]:focus-visible]:border-border-strong">
          <InputGroupAddon>
            <Search className="size-3.5" aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            value={search}
            onChange={(event) => {
              listRef.current?.scrollToOffset(0)
              setSearch(event.target.value)
            }}
            aria-label={t('models.search.placeholder')}
            placeholder={t('models.search.placeholder')}
          />
        </InputGroup>
      </SettingTitle>
      {error ? (
        <p role="alert" className="px-4 py-3 text-sm text-destructive">
          {t('apiGateway.connections.models_failed')}
        </p>
      ) : models.length ? (
        <div style={{ height: MODEL_ROW_HEIGHT * Math.min(models.length, MODEL_LIST_MAX_ROWS) }}>
          <DynamicVirtualList
            ref={listRef}
            list={models}
            role="list"
            className="focus-visible:outline-none"
            autoHideScrollbar
            estimateSize={() => MODEL_ROW_HEIGHT}
            itemContainerStyle={{ height: MODEL_ROW_HEIGHT }}
            getItemKey={(index) => models[index].id}
            scrollerProps={{ tabIndex: 0, 'aria-label': t('common.models') }}>
            {({ id, name, owned_by }, index) => {
              const separator = id.indexOf(':')
              const model = { id, name, providerId: id.slice(0, separator), apiModelId: id.slice(separator + 1) }
              return (
                <div role="listitem" aria-posinset={index + 1} aria-setsize={models.length} className="h-full">
                  <ModelListRow
                    model={model}
                    detail={owned_by}
                    className="relative h-full px-4 after:pointer-events-none after:absolute after:inset-x-4 after:bottom-0 after:border-b after:border-border-subtle">
                    <Button variant="ghost" size="icon-sm" className="text-muted-foreground" asChild>
                      <CopyButton textToCopy={id} aria-label={`${t('common.copy')} · ${id}`} successFeedback="icon" />
                    </Button>
                  </ModelListRow>
                </div>
              )
            }}
          </DynamicVirtualList>
        </div>
      ) : (
        <p role="status" className="px-4 py-3 text-sm text-muted-foreground">
          {t(isLoading ? 'common.loading' : data?.length ? 'common.no_results' : 'models.no_matches')}
        </p>
      )}
    </SettingGroup>
  )
}

function GatewayCredential({
  apiKey,
  running,
  regenerate
}: {
  apiKey: string
  running: boolean
  regenerate: () => void
}) {
  const { t } = useTranslation()
  const [visible, setVisible] = useState(false)
  const visibilityLabel = t(visible ? 'settings.provider.api_key.hide_key' : 'settings.provider.api_key.show_key')
  return (
    <div className={connectionRow}>
      <SettingRowTitle>{t('apiGateway.fields.apiKey.label')}</SettingRowTitle>
      <InputGroup className="max-w-md bg-muted/50">
        <InputGroupInput
          className="font-mono text-sm"
          aria-label={t('apiGateway.fields.apiKey.label')}
          type={visible ? 'text' : 'password'}
          value={apiKey}
          placeholder={t('apiGateway.fields.apiKey.placeholder')}
          readOnly
        />
        <InputGroupAddon align="inline-end">
          {!running && (
            <InputGroupButton
              size="icon-xs"
              className="text-muted-foreground"
              aria-label={t('apiGateway.actions.regenerate')}
              title={t('apiGateway.actions.regenerate')}
              onClick={regenerate}>
              <RotateCcw />
            </InputGroupButton>
          )}
          <InputGroupButton
            size="icon-xs"
            className="text-muted-foreground"
            aria-label={visibilityLabel}
            title={visibilityLabel}
            onClick={() => setVisible(!visible)}
            disabled={!apiKey}>
            {visible ? <EyeOff /> : <Eye />}
          </InputGroupButton>
          <InputGroupButton size="icon-xs" className="text-muted-foreground" asChild>
            <CopyButton
              textToCopy={apiKey}
              aria-label={t('apiGateway.fields.apiKey.copyTooltip')}
              successFeedback="icon"
              disabled={!apiKey}
            />
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </div>
  )
}

export default function ApiGatewayPanel({ renderHeader }: { renderHeader?: (controls: ReactNode) => ReactNode }) {
  const { t } = useTranslation()
  const { theme } = useTheme()
  const {
    apiGatewayConfig,
    apiGatewayRunning,
    apiGatewayEndpoint,
    apiGatewayLoading,
    startApiGateway,
    stopApiGateway,
    restartApiGateway,
    setApiGatewayConfig
  } = useApiGateway()
  const [lanEnabled] = usePreference('feature.api_gateway.lan_http_enabled')
  const [lanUpdating, setLanUpdating] = useState(false)
  const [selectedAddress, setSelectedAddress] = useState('')
  const [lanError, setLanError] = useState('')
  const [restarting, setRestarting] = useState(false)
  const lanRunning = lanEnabled && apiGatewayRunning && apiGatewayEndpoint?.host === '0.0.0.0'
  const {
    data: lanAddresses,
    isLoading: addressesLoading,
    error: addressesError
  } = useSWR(
    lanRunning ? ['api_gateway.lan_http.addresses', apiGatewayEndpoint.port] : null,
    () => ipcApi.request('api_gateway.lan_http.addresses'),
    { refreshInterval: 5000 }
  )
  const lanOrigin = lanAddresses?.find((address) => address === selectedAddress) ?? lanAddresses?.[0]
  const port = (apiGatewayRunning && apiGatewayEndpoint?.port) || apiGatewayConfig.port || 23333
  const localOrigin = gatewayClientOrigin('127.0.0.1', port)
  const apiKey = apiGatewayConfig.apiKey || ''
  const gatewayActive = apiGatewayRunning || restarting

  const handleRestart = async () => {
    setRestarting(true)
    try {
      await restartApiGateway()
    } finally {
      setRestarting(false)
    }
  }

  const setLanAccess = async (enabled: boolean) => {
    setLanUpdating(true)
    setLanError('')
    try {
      await ipcApi.request('api_gateway.lan_http.set_enabled', { enabled })
    } catch (error) {
      setLanError(error instanceof Error ? error.message : String(error))
    } finally {
      setLanUpdating(false)
    }
  }

  const handlePortChange = (value: number | null) => {
    if (value === null) return
    if (value < PORT_MIN || value > PORT_MAX) {
      toast.error(t('apiGateway.messages.portInvalid', { min: PORT_MIN, max: PORT_MAX }))
      return
    }
    void setApiGatewayConfig({ port: value })
  }

  const credential = (
    <GatewayCredential
      key={apiKey}
      apiKey={apiKey}
      running={gatewayActive}
      regenerate={async () => {
        await setApiGatewayConfig({ apiKey: `cs-sk-${uuidv4()}` })
        toast.success(t('apiGateway.messages.apiKeyRegenerated'))
      }}
    />
  )

  const controls = (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <div
        role="status"
        className={cn(
          'flex items-center gap-1.5 text-xs font-medium',
          apiGatewayRunning ? 'text-success' : 'text-muted-foreground'
        )}>
        <IndicatorLight color="currentColor" size={7} />
        {t(apiGatewayRunning ? 'apiGateway.status.running' : 'apiGateway.status.stopped')}
      </div>
      {gatewayActive ? (
        <ButtonGroup>
          <Button
            size="sm"
            variant="outline"
            className="text-muted-foreground hover:text-foreground focus-visible:text-foreground"
            loading={apiGatewayLoading && !restarting}
            disabled={lanUpdating || restarting}
            onClick={stopApiGateway}>
            {(!apiGatewayLoading || restarting) && <Square size={14} />}
            {t('apiGateway.actions.stop')}
          </Button>
          {(apiGatewayConfig.enabled || restarting) && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="icon-sm"
                  variant="outline"
                  className="text-muted-foreground hover:text-foreground focus-visible:text-foreground"
                  aria-label={t('common.more')}
                  loading={restarting}
                  disabled={apiGatewayLoading || lanUpdating || restarting}>
                  {!restarting && <ChevronDown className="size-3.5" />}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={handleRestart}>
                  <RotateCcw />
                  {t('apiGateway.actions.restart.button')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </ButtonGroup>
      ) : (
        <Button size="sm" loading={apiGatewayLoading} disabled={lanUpdating} onClick={startApiGateway}>
          {!apiGatewayLoading && <Play size={14} />}
          {t('apiGateway.actions.start')}
        </Button>
      )}
    </div>
  )

  return (
    <div data-ui="api-gateway.panel" className="@container flex flex-col">
      <div>
        {renderHeader ? renderHeader(controls) : <div className="mb-3">{controls}</div>}
        <GatewayIllustration running={apiGatewayRunning} sharing={lanRunning} theme={theme} />
      </div>

      <SettingGroup theme={theme} aria-label={t('apiGateway.connections.local')} className="py-1.5">
        <SettingTitle>
          <span>{t('apiGateway.connections.local')}</span>
          {apiGatewayRunning && (
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              onClick={() => void openExternalWebsite(`${localOrigin}/openapi`)}>
              <ExternalLink size={13} />
              {t('apiGateway.documentation.title')}
            </Button>
          )}
        </SettingTitle>
        <GatewayEndpoints origin={localOrigin} />
      </SettingGroup>

      <SettingGroup theme={theme} aria-label={t('apiGateway.connections.lan_title')}>
        <SettingTitle>{t('apiGateway.connections.lan_title')}</SettingTitle>
        <SettingRow className="flex-nowrap">
          <div className="min-w-0 flex-1">
            <SettingRowTitle>{t('apiGateway.connections.lan')}</SettingRowTitle>
            <SettingDescription className="mt-1">{t('apiGateway.connections.lan_description')}</SettingDescription>
          </div>
          <Switch
            aria-label={t('apiGateway.connections.lan')}
            checked={Boolean(lanEnabled)}
            disabled={apiGatewayLoading || lanUpdating || (!apiGatewayRunning && !lanEnabled)}
            loading={lanUpdating}
            onCheckedChange={setLanAccess}
          />
        </SettingRow>
        {lanError && (
          <p role="alert" className="mt-2 text-sm text-destructive">
            {t('deviceConnections.lan.error')}
            {lanError}
          </p>
        )}
        {lanEnabled && (
          <>
            <SettingDivider />
            {lanRunning ? (
              lanOrigin ? (
                <>
                  {!!lanAddresses && lanAddresses.length > 1 && (
                    <>
                      <SettingRow>
                        <SettingRowTitle>{t('deviceConnections.pairing.address')}</SettingRowTitle>
                        <Select value={lanOrigin} onValueChange={setSelectedAddress}>
                          <SelectTrigger
                            variant="ghost"
                            size="sm"
                            aria-label={t('deviceConnections.pairing.address')}
                            className="w-auto max-w-full min-w-0 shrink-0 font-mono text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent align="end">
                            {lanAddresses.map((address) => (
                              <SelectItem key={address} value={address} className="font-mono text-xs">
                                {address}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </SettingRow>
                      <SettingDivider />
                    </>
                  )}
                  <GatewayEndpoints origin={lanOrigin} />
                </>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {t(
                    addressesLoading
                      ? 'common.loading'
                      : addressesError
                        ? 'apiGateway.connections.addresses_failed'
                        : 'apiGateway.connections.no_address'
                  )}
                </p>
              )
            ) : (
              <p className="text-sm text-muted-foreground">{t('apiGateway.messages.notEnabled')}</p>
            )}
            <SettingDivider />
            {credential}
            <p className="mt-2.5 text-xs text-muted-foreground">{t('apiGateway.connections.lan_http')}</p>
          </>
        )}
      </SettingGroup>

      <GatewayModels theme={theme} />

      <SettingGroup theme={theme} className="p-0">
        <Accordion type="single" collapsible>
          <AccordionItem value="advanced" className="border-0 first:border-t-0">
            <AccordionTrigger className="min-h-11 items-center rounded-xl px-4 py-2 text-[13.5px] leading-5 font-normal text-foreground">
              {t('common.advanced_settings')}
            </AccordionTrigger>
            <AccordionContent className="flex flex-col px-4">
              <div className={connectionRow}>
                <SettingRowTitle>{t('apiGateway.fields.port.label')}</SettingRowTitle>
                <InputNumber
                  className="w-32 font-mono text-xs tabular-nums"
                  aria-label={t('apiGateway.fields.port.label')}
                  step={1}
                  value={port}
                  disabled={gatewayActive}
                  onBlur={handlePortChange}
                />
              </div>
              {!lanEnabled && credential}
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      </SettingGroup>
    </div>
  )
}
