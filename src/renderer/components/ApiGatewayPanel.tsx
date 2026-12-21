import { ArrowUpRight, ChevronDown, Eye, EyeOff, Play, RotateCcw, Search, Square } from 'lucide-react'
import { useId, useRef, useState } from 'react'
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
  HelpTooltip,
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
import ModelListRow from '@renderer/components/ModelListRow'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsFlatFieldClassName,
  settingsFlatGroupClassName
} from '@renderer/components/settingsLayoutStyles'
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
import { useLocalModel } from '@renderer/hooks/useLocalModel'
import { useTheme } from '@renderer/hooks/useTheme'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { cn } from '@renderer/utils/style'
import type { ThemeMode } from '@shared/data/preference/preferenceTypes'
import {
  LOCAL_EMBEDDING_DIMENSIONS,
  LOCAL_EMBEDDING_MODEL_ID,
  LOCAL_EMBEDDING_MODEL_NAME
} from '@shared/data/presets/localEmbedding'
import { gatewayClientOrigin } from '@shared/utils/apiGateway'

const PORT_MIN = 1000
const PORT_MAX = 65535
const MODEL_ROW_HEIGHT = 48
const MODEL_LIST_MAX_ROWS = 4
const settingsInputGroupClassName = 'ml-auto h-8 bg-transparent dark:bg-input/30'

const settingsDivider = <SettingDivider className={settingsFlatDividerClassName} />

function GatewayEndpoints({ origin, showLocalEmbedding = false }: { origin: string; showLocalEmbedding?: boolean }) {
  const { t } = useTranslation()
  const endpoints = [
    [t('settings.models.base_url'), '/v1'],
    [t('settings.provider.more_endpoints.openai_chat'), '/v1/chat/completions'],
    [t('settings.provider.more_endpoints.openai_responses'), '/v1/responses'],
    [t('endpoint_type.anthropic'), '/v1/messages'],
    ...(showLocalEmbedding ? [[t('endpoint_type.openai-embeddings'), '/v1/embeddings']] : [])
  ] as const

  return (
    <dl className="divide-y divide-border/70">
      {endpoints.map(([label, path]) => {
        const url = origin + path
        const isBaseUrl = path === '/v1'
        return (
          <div
            key={path}
            className="grid min-w-0 items-center gap-x-4 gap-y-1.5 py-2 first:pt-0 last:pb-0 @min-[29rem]:grid-cols-[9rem_minmax(0,1fr)]">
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
              <Button variant="ghost" size="icon-sm" className="size-8 text-muted-foreground" asChild>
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
  const showScrollbar = models.length > MODEL_LIST_MAX_ROWS

  return (
    <SettingGroup
      theme={theme}
      variant="plain"
      role="region"
      aria-label={t('common.models')}
      className={settingsFlatGroupClassName}>
      <SettingTitle className="flex-wrap gap-2">
        <span role="heading" aria-level={2}>
          {t('common.models')}
          {data && !error && (
            <span className="ml-1.5 text-xs font-normal text-muted-foreground tabular-nums">({data.length})</span>
          )}
        </span>
        <InputGroup
          size="sm"
          className={cn('font-normal select-text', settingsFlatFieldClassName, settingsInputGroupClassName)}>
          <InputGroupAddon>
            <Search className="size-3.5" aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            className="h-full"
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
      {settingsDivider}
      {error ? (
        <p role="alert" className="py-3 text-sm text-destructive">
          {t('apiGateway.connections.models_failed')}
        </p>
      ) : models.length ? (
        <div style={{ height: MODEL_ROW_HEIGHT * Math.min(models.length, MODEL_LIST_MAX_ROWS) }}>
          <DynamicVirtualList
            ref={listRef}
            list={models}
            role="list"
            autoHideScrollbar={false}
            scrollAreaClassName={showScrollbar ? '-me-3' : undefined}
            contentProps={showScrollbar ? { className: 'pe-3' } : undefined}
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
                    identifier={id}
                    className="relative h-full px-0 after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:border-b after:border-border/70">
                    <Button variant="ghost" size="icon-sm" className="size-8 text-muted-foreground" asChild>
                      <CopyButton textToCopy={id} aria-label={`${t('common.copy')} · ${id}`} successFeedback="icon" />
                    </Button>
                  </ModelListRow>
                </div>
              )
            }}
          </DynamicVirtualList>
        </div>
      ) : (
        <p role="status" className="py-3 text-sm text-muted-foreground">
          {t(isLoading ? 'common.loading' : data?.length ? 'common.no_results' : 'models.no_matches')}
        </p>
      )}
      {(error || !models.length) && settingsDivider}
    </SettingGroup>
  )
}

function GatewayCredential({
  apiKey,
  running,
  regenerate,
  description
}: {
  apiKey: string
  running: boolean
  regenerate: () => void
  description?: string
}) {
  const { t } = useTranslation()
  const [visible, setVisible] = useState(false)
  const descriptionId = useId()
  const visibilityLabel = t(visible ? 'settings.provider.api_key.hide_key' : 'settings.provider.api_key.show_key')
  return (
    <SettingRow>
      <div className="min-w-0">
        <SettingRowTitle>{t('apiGateway.fields.apiKey.label')}</SettingRowTitle>
        {description && (
          <SettingDescription id={descriptionId} className="mt-1">
            {description}
          </SettingDescription>
        )}
      </div>
      <InputGroup className={cn(settingsControlClasses.text, settingsInputGroupClassName)}>
        <InputGroupInput
          className="h-full text-left font-mono text-sm"
          aria-label={t('apiGateway.fields.apiKey.label')}
          aria-describedby={description ? descriptionId : undefined}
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
    </SettingRow>
  )
}

export default function ApiGatewayPanel() {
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
  const { status: embeddingStatus, isStatusResolved, errorCode, hintCode } = useLocalModel(LOCAL_EMBEDDING_MODEL_ID)
  const showLocalEmbedding = isStatusResolved && embeddingStatus !== 'unsupported'
  const [lanEnabled] = usePreference('feature.api_gateway.lan_http_enabled')
  const lanDescriptionId = useId()
  const lanDescription = t('apiGateway.connections.lan_description')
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
  const lanUnavailable = !apiGatewayRunning && !lanEnabled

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
      description={lanEnabled ? t('apiGateway.connections.lan_http') : undefined}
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
            className="h-8 text-muted-foreground hover:text-foreground focus-visible:text-foreground"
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
                  className="size-8 text-muted-foreground hover:text-foreground focus-visible:text-foreground"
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
        <Button size="sm" className="h-8" loading={apiGatewayLoading} disabled={lanUpdating} onClick={startApiGateway}>
          {!apiGatewayLoading && <Play size={14} />}
          {t('apiGateway.actions.start')}
        </Button>
      )}
    </div>
  )

  return (
    <SettingsContentColumn theme={theme} innerClassName="pb-6">
      <div data-ui="api-gateway.panel" className="@container flex flex-col">
        <SettingsPageHeader
          title={t('apiGateway.title')}
          help={t('apiGateway.description')}
          action={controls}
          className="items-center"
        />
        <SettingGroup
          theme={theme}
          variant="plain"
          role="region"
          aria-label={t('apiGateway.connections.local')}
          className={cn(settingsFlatGroupClassName, 'mt-0')}>
          <SettingTitle className="flex-wrap gap-2">
            <span role="heading" aria-level={2}>
              {t('apiGateway.connections.local')}
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto h-8 text-muted-foreground"
              disabled={!apiGatewayRunning}
              onClick={() => void openExternalWebsite(`${localOrigin}/openapi`)}>
              <ArrowUpRight size={13} />
              {t('apiGateway.documentation.title')}
            </Button>
          </SettingTitle>
          {settingsDivider}
          <GatewayEndpoints origin={localOrigin} showLocalEmbedding={showLocalEmbedding} />
          {settingsDivider}
        </SettingGroup>

        <GatewayModels theme={theme} />

        {showLocalEmbedding && (
          <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
            <SettingTitle role="heading" aria-level={2}>
              {t('apiGateway.embedding.title', { dimensions: LOCAL_EMBEDDING_DIMENSIONS })}
            </SettingTitle>
            {settingsDivider}
            <SettingRow>
              <div className="min-w-0">
                <SettingRowTitle>{LOCAL_EMBEDDING_MODEL_NAME}</SettingRowTitle>
                <SettingDescription>
                  {embeddingStatus === 'ready' && t('settings.dependencies.localModels.status.ready')}
                  {embeddingStatus === 'downloading' && t('settings.dependencies.localModels.status.downloading')}
                  {embeddingStatus === 'error' &&
                    (errorCode === 'incomplete_cache'
                      ? t('settings.dependencies.localModels.notice.incompleteCache')
                      : t('settings.dependencies.localModels.notice.downloadFailed'))}
                  {embeddingStatus === 'not_downloaded' &&
                    (hintCode === 'missing_shared_runtime'
                      ? t('settings.dependencies.localModels.notice.missingRuntime')
                      : t('apiGateway.embedding.download'))}
                </SettingDescription>
              </div>
              <div className="flex min-w-0 items-center gap-2">
                <code className="text-xs wrap-anywhere select-text">{LOCAL_EMBEDDING_MODEL_ID}</code>
                <Button variant="ghost" size="icon-sm" className="size-8 text-muted-foreground" asChild>
                  <CopyButton
                    textToCopy={LOCAL_EMBEDDING_MODEL_ID}
                    aria-label={`${t('common.copy')} · ${LOCAL_EMBEDDING_MODEL_ID}`}
                    successFeedback="icon"
                  />
                </Button>
              </div>
            </SettingRow>
            {settingsDivider}
          </SettingGroup>
        )}

        <SettingGroup
          theme={theme}
          variant="plain"
          role="region"
          className={settingsFlatGroupClassName}
          aria-label={t('apiGateway.connections.lan_title')}>
          <SettingTitle role="heading" aria-level={2}>
            {t('apiGateway.connections.lan_title')}
          </SettingTitle>
          {settingsDivider}
          <SettingRow className="flex-nowrap">
            <div className="min-w-0 flex-1">
              <SettingRowTitle className={lanUnavailable ? 'text-muted-foreground' : undefined}>
                {t('apiGateway.connections.lan')}
                <HelpTooltip content={lanDescription} placement="right" />
              </SettingRowTitle>
              <SettingDescription id={lanDescriptionId} className="sr-only">
                {lanDescription}
              </SettingDescription>
            </div>
            <Switch
              aria-label={t('apiGateway.connections.lan')}
              aria-describedby={lanDescriptionId}
              checked={Boolean(lanEnabled)}
              disabled={apiGatewayLoading || lanUpdating || lanUnavailable}
              loading={lanUpdating}
              onCheckedChange={setLanAccess}
            />
          </SettingRow>
          {lanError && (
            <p role="alert" className="mt-2 text-sm text-destructive">
              {t('deviceConnections.lan.error', { message: lanError })}
            </p>
          )}
          {lanEnabled && (
            <>
              {settingsDivider}
              {lanRunning ? (
                lanOrigin ? (
                  <>
                    {!!lanAddresses && lanAddresses.length > 1 && (
                      <>
                        <SettingRow>
                          <SettingRowTitle>{t('deviceConnections.pairing.address')}</SettingRowTitle>
                          <Select value={lanOrigin} onValueChange={setSelectedAddress}>
                            <SelectTrigger
                              size="sm"
                              aria-label={t('deviceConnections.pairing.address')}
                              className={cn(settingsControlClasses.text, 'ml-auto font-mono text-xs')}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent align="end" className="w-(--radix-select-trigger-width) min-w-0">
                              {lanAddresses.map((address) => (
                                <SelectItem key={address} value={address} className="font-mono text-xs">
                                  {address}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </SettingRow>
                        {settingsDivider}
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
              {settingsDivider}
              {credential}
            </>
          )}
          {settingsDivider}
        </SettingGroup>

        <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
          <Accordion type="single" collapsible defaultValue="advanced">
            <AccordionItem value="advanced" className="border-0 first:border-t-0">
              <AccordionTrigger className="min-h-8 items-center rounded-md p-0 text-sm leading-5 font-semibold text-foreground">
                {t('common.advanced_settings')}
              </AccordionTrigger>
              {settingsDivider}
              <AccordionContent className="flex flex-col p-0">
                <SettingRow>
                  <SettingRowTitle className={gatewayActive ? 'text-foreground-tertiary' : undefined}>
                    {t('apiGateway.fields.port.label')}
                  </SettingRowTitle>
                  <InputNumber
                    className={cn(settingsControlClasses.compact, 'ml-auto text-left font-mono text-xs tabular-nums')}
                    aria-label={t('apiGateway.fields.port.label')}
                    size="small"
                    step={1}
                    value={port}
                    disabled={gatewayActive}
                    onBlur={handlePortChange}
                  />
                </SettingRow>
                {settingsDivider}
                {!lanEnabled && credential}
                {!lanEnabled && settingsDivider}
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        </SettingGroup>
      </div>
    </SettingsContentColumn>
  )
}
