import { zodResolver } from '@hookform/resolvers/zod'
import { useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { ArrowLeft, Copy, SaveIcon } from 'lucide-react'
import React, { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import { useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import type {
  McpServerType,
  McpPrompt,
  McpResource,
  McpResourceTemplate,
  McpTool
} from '@cherrystudio/protocol/domain/mcp'
import {
  Alert,
  Button,
  Flex,
  Form,
  Input,
  ScrollArea,
  SegmentedControl,
  Switch,
  Tabs,
  TabsContent
} from '@cherrystudio/ui'
import { useMutation } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import CollapsibleSearchBar from '@renderer/components/CollapsibleSearchBar'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import DeleteIcon from '@renderer/components/icons/DeleteIcon'
import {
  buildMcpSchema,
  McpEndpointField,
  McpFormGrid,
  type McpFormValues,
  McpIdentityFields,
  McpOAuthFields,
  McpRuntimeFields,
  McpTransportFields,
  resolveMcpConfigInstallSource,
  toMcpFormDefaultValues,
  toMcpServerFields,
  useMcpRegistryState
} from '@renderer/components/mcp/McpServerFields'
import { SettingContainer, SettingDivider, SettingTitle } from '@renderer/components/SettingsPrimitives'
import { VaultSecretActions } from '@renderer/components/vault/VaultSecretInput'
import { useSharedCacheValue } from '@renderer/data/hooks/useCache'
import { useMcpRuntimeStatus } from '@renderer/hooks/useMcpRuntimeStatus'
import { useMcpServer, useMcpServerMutations } from '@renderer/hooks/useMcpServer'
import { useTheme } from '@renderer/hooks/useTheme'
import { ipcApi } from '@renderer/ipc'
import { toastAppError } from '@renderer/services/AppErrorDetailService'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { classifyError } from '@renderer/utils/errorClassifier'
import { serializeToastError } from '@renderer/utils/errorToast'
import { getPluginDisplayName, getPluginMcpDisplayName } from '@renderer/utils/pluginDisplay'
import { cn } from '@renderer/utils/style'
import { vaultMask, isCredentialPlaceholder, vaultAddress } from '@renderer/utils/vaultCredentials'
import type { UpdateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import type { McpRuntimeStatus } from '@shared/data/cache/cacheValueTypes'
import type { McpServer } from '@shared/data/types/mcpServer'
import { isInMemoryBuiltinMcpServer } from '@shared/utils/mcp'
import { encodeVaultSecretKey } from '@shared/utils/vault'

import McpDescription from './McpDescription'
import McpInstructions from './McpInstructions'
import McpLogsTab from './McpLogsTab'
import McpPromptsSection from './McpPrompt'
import McpResourcesSection from './McpResource'
import McpResourceTemplateView from './McpResourceTemplate'
import McpSkillsSection from './McpSkill'
import McpToolsSection from './McpTool'
import { useMcpServerTrust } from './useMcpServerTrust'
import { toUpdateMcpServerDto } from './utils'

const logger = loggerService.withContext('McpSettings')

type TabKey = 'settings' | 'description' | 'logs' | 'tools' | 'prompts' | 'resources' | 'instructions' | 'skills'
type McpTabItem = {
  key: TabKey
  label: React.ReactNode
  children: React.ReactNode
}
type McpToolsCacheKey = `mcp.tools.${string}`

const mcpToolsCacheKey = (serverId: string): McpToolsCacheKey => `mcp.tools.${serverId}`

// Module-level so the cache-miss fallback keeps a stable reference across renders.
const EMPTY_MCP_TOOLS: McpTool[] = []

interface McpSettingsContentProps {
  server: McpServer
  updateMcpServer: ReturnType<typeof useMcpServer>['updateMcpServer']
}

const McpSettingsContent: React.FC<McpSettingsContentProps> = ({ server, updateMcpServer }) => {
  const { t } = useTranslation()
  const search: { autoEnable?: 'true' } = useSearch({ strict: false })
  const serverId = server.id
  const isPluginManaged = Boolean(server.sourcePluginId) || server.installSource === 'plugin'
  const owner = useOptionalExtensionsContext()?.pluginsCatalog.find((plugin) => plugin.id === server.sourcePluginId)
  const pluginName = owner ? getPluginDisplayName(owner, t) : server.sourcePluginId
  const managedServer = owner?.mcpServers.find((entry) => entry.installedServerId === serverId)
  const displayName = owner && managedServer ? getPluginMcpDisplayName(owner, managedServer, t) : server.name
  const [initialFormValues] = useState(() => toMcpFormDefaultValues(server))

  const updateServerBody = useCallback((body: UpdateMcpServerDto) => updateMcpServer({ body }), [updateMcpServer])

  const { ensureServerTrusted } = useMcpServerTrust(updateServerBody)
  const [serverType, setServerType] = useState<McpServerType | undefined>(initialFormValues.serverType)
  const form = useForm<McpFormValues>({
    resolver: zodResolver(buildMcpSchema(t)) as any,
    defaultValues: initialFormValues
  })
  const [loading, setLoading] = useState(false)
  const [isFormChanged, setIsFormChanged] = useState(false)
  const { isDirty } = form.formState
  const hasUnsavedChanges = isFormChanged || isDirty
  const [loadingServer, setLoadingServer] = useState<string | null>(null)
  const [callbackUrlInput, setCallbackUrlInput] = useState('')
  const [showManualCallback, setShowManualCallback] = useState(false)
  const [submittingCallback, setSubmittingCallback] = useState(false)
  const [activeTab, setActiveTab] = useState<TabKey>('settings')
  const [toolSearchText, setToolSearchText] = useState('')
  const tools =
    useSharedCacheValue(serverId ? mcpToolsCacheKey(serverId) : mcpToolsCacheKey('__draft__')) ?? EMPTY_MCP_TOOLS
  const runtimeStatus = useMcpRuntimeStatus(server?.id, Boolean(server?.isActive))

  const [prompts, setPrompts] = useState<McpPrompt[]>([])
  const [resources, setResources] = useState<McpResource[]>([])
  const [templates, setTemplates] = useState<McpResourceTemplate[]>([])
  const registryState = useMcpRegistryState(form, () => setIsFormChanged(true), server)

  const [serverVersion, setServerVersion] = useState<string | null>(null)
  const [skillsRevision, setSkillsRevision] = useState(0)
  const removalSucceededRef = useRef<Promise<boolean> | null>(null)
  const handledAutoEnableServerIdRef = useRef<string | null>(null)
  const loadedCapabilityTabsRef = useRef<{ serverId: string; tabs: Set<TabKey> } | null>(null)
  const versionRequestSeqRef = useRef(0)
  const promptsRequestSeqRef = useRef(0)
  const resourcesRequestSeqRef = useRef(0)

  const { theme } = useTheme()

  const navigate = useNavigate()
  const handleManagePlugin = () =>
    void navigate(
      server.sourcePluginId
        ? { to: '/app/marketplace/plugins/$pluginId', params: { pluginId: server.sourcePluginId } }
        : { to: '/app/marketplace/plugins' }
    )

  // Watch for serverType changes
  const watchedServerType = form.watch('serverType')
  useEffect(() => {
    if (watchedServerType) {
      setServerType(watchedServerType)
    }
  }, [watchedServerType])

  const markCapabilityLoaded = (tab: Extract<TabKey, 'tools' | 'prompts' | 'resources'>) => {
    if (loadedCapabilityTabsRef.current?.serverId !== server.id) {
      loadedCapabilityTabsRef.current = { serverId: server.id, tabs: new Set() }
    }
    loadedCapabilityTabsRef.current.tabs.add(tab)
  }

  const unmarkCapabilityLoaded = (tab: Extract<TabKey, 'tools' | 'prompts' | 'resources'>) => {
    if (loadedCapabilityTabsRef.current?.serverId !== server.id) return
    loadedCapabilityTabsRef.current.tabs.delete(tab)
  }

  const wasCapabilityLoaded = (tab: Extract<TabKey, 'tools' | 'prompts' | 'resources'>) =>
    loadedCapabilityTabsRef.current?.serverId === server.id && loadedCapabilityTabsRef.current.tabs.has(tab)

  const fetchTools = async () => {
    if (server?.isActive) {
      try {
        setLoadingServer(server.id)
        await ipcApi.request('mcp.server.refresh_tools', { serverId: server.id })
      } catch (error) {
        logger.error('Failed to list MCP tools', error as Error)
        unmarkCapabilityLoaded('tools')
      } finally {
        setLoadingServer(null)
      }
    }
  }

  const fetchPrompts = async () => {
    if (server?.isActive) {
      const seq = ++promptsRequestSeqRef.current
      try {
        setLoadingServer(server.id)
        const localPrompts = await ipcApi.request('mcp.server.list_prompts', { serverId: server.id })
        if (promptsRequestSeqRef.current === seq) {
          setPrompts(localPrompts)
        }
      } catch (error) {
        logger.error('Failed to list MCP prompts', error as Error)
        if (promptsRequestSeqRef.current === seq) {
          setPrompts([])
          unmarkCapabilityLoaded('prompts')
        }
      } finally {
        if (promptsRequestSeqRef.current === seq) {
          setLoadingServer(null)
        }
      }
    }
  }

  const fetchResources = async () => {
    if (server?.isActive) {
      const seq = ++resourcesRequestSeqRef.current
      try {
        setLoadingServer(server.id)
        const [localResources, localTemplates] = await Promise.all([
          ipcApi.request('mcp.server.list_resources', { serverId: server.id }),
          ipcApi.request('mcp.server.list_resource_templates', { serverId: server.id }).catch((error) => {
            logger.error('Failed to list MCP resource templates', error as Error)
            return undefined
          })
        ])
        if (resourcesRequestSeqRef.current === seq) {
          setResources(localResources)
          setTemplates(localTemplates ?? [])
          if (!localTemplates) unmarkCapabilityLoaded('resources')
        }
      } catch (error) {
        logger.error('Failed to list MCP resources', error as Error)
        if (resourcesRequestSeqRef.current === seq) {
          setResources([])
          setTemplates([])
          unmarkCapabilityLoaded('resources')
        }
      } finally {
        if (resourcesRequestSeqRef.current === seq) {
          setLoadingServer(null)
        }
      }
    }
  }

  const fetchServerVersion = async (connect = false) => {
    if (server?.isActive) {
      const seq = ++versionRequestSeqRef.current
      try {
        const version = await ipcApi.request('mcp.server.get_version', { serverId: server.id, connect })
        if (versionRequestSeqRef.current === seq) {
          setServerVersion(version)
        }
      } catch (error) {
        logger.error('Failed to get MCP server version', error as Error)
        if (versionRequestSeqRef.current === seq) {
          setServerVersion(null)
        }
      }
    }
  }

  const authorizeServer = async () => {
    setLoadingServer(server.id)
    try {
      await ipcApi.request('mcp.server.authorize', { serverId: server.id })
      await fetchServerVersion(false)
    } catch (error) {
      logger.warn('MCP server authorization failed', { error })
      toast.errorFromException(error, { category: 'mcp', mcpServer: server })
    } finally {
      setLoadingServer(null)
    }
  }

  const retryConnection = async () => {
    setLoadingServer(server.id)
    try {
      await ipcApi.request('mcp.server.restart', { serverId: server.id })
      await fetchServerVersion()
    } catch (error) {
      logger.warn('MCP server retry failed', { error })
      toast.errorFromException(error, { category: 'mcp', mcpServer: server })
    } finally {
      setLoadingServer(null)
    }
  }

  const refreshCatalog = useEffectEvent((kind: 'prompts' | 'resources' | 'events') => {
    if (kind === 'prompts') {
      if (activeTab === 'prompts' || wasCapabilityLoaded('prompts')) void fetchPrompts()
      return
    }
    if (kind === 'resources') {
      if (activeTab === 'resources' || wasCapabilityLoaded('resources')) void fetchResources()
      if (activeTab === 'skills') setSkillsRevision((value) => value + 1)
    }
  })
  useEffect(() => {
    if (!server.isActive) return
    const requestId = crypto.randomUUID()
    const unsubscribe = ipcApi.on('mcp.catalog.changed', (event) => {
      if (event.serverId === serverId) refreshCatalog(event.kind)
    })
    void ipcApi
      .request('mcp.catalog.observe', { serverId, requestId })
      .catch((error) => logger.warn('MCP catalog observation failed', { error }))
    return () => {
      unsubscribe()
      void ipcApi.request('mcp.request.cancel', { requestId }).catch(() => undefined)
    }
  }, [serverId, server.isActive])

  useEffect(() => {
    return () => {
      versionRequestSeqRef.current += 1
      promptsRequestSeqRef.current += 1
      resourcesRequestSeqRef.current += 1
    }
  }, [])

  useEffect(() => {
    if (!server?.isActive) {
      versionRequestSeqRef.current += 1
      promptsRequestSeqRef.current += 1
      resourcesRequestSeqRef.current += 1
      setPrompts([])
      setResources([])
      setTemplates([])
      setServerVersion(null)
      loadedCapabilityTabsRef.current = null
    }
  }, [server?.id, server?.isActive])

  useEffect(() => {
    if (!server?.isActive) return
    void fetchServerVersion()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server?.id, server?.isActive, runtimeStatus.state, runtimeStatus.lastCheckedAt])

  useEffect(() => {
    if (!server?.isActive) return
    if (activeTab !== 'tools' && activeTab !== 'prompts' && activeTab !== 'resources') return
    if (wasCapabilityLoaded(activeTab)) return

    markCapabilityLoaded(activeTab)
    if (activeTab === 'tools') void fetchTools()
    if (activeTab === 'prompts') void fetchPrompts()
    if (activeTab === 'resources') void fetchResources()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, server?.id, server?.isActive])

  // Save the form data
  const onSave = async () => {
    if (!server) return
    setLoading(true)
    try {
      const isValid = isPluginManaged ? await form.trigger(['timeout', 'longRunning']) : await form.trigger()
      if (!isValid) {
        setLoading(false)
        return
      }
      const values = form.getValues()

      const mcpServerDto: UpdateMcpServerDto = isPluginManaged
        ? {
            timeout: values.timeout || server.timeout,
            longRunning: values.longRunning ?? server.longRunning
          }
        : toUpdateMcpServerDto({
            ...server,
            ...toMcpServerFields(values),
            installSource: resolveMcpConfigInstallSource(server),
            isActive: server.isActive,
            timeout: values.timeout || server.timeout,
            // Use nullish coalescing to allow empty strings (for deletion)
            provider: values.provider ?? server.provider,
            providerUrl: values.providerUrl ?? server.providerUrl,
            logoUrl: values.logoUrl ?? server.logoUrl,
            tags: values.tags ?? server.tags
          })

      if (server.isActive) {
        try {
          const saved = await updateMcpServer({ body: mcpServerDto })
          if (saved.isActive) await ipcApi.request('mcp.server.restart', { serverId: server.id })
          toast.success(t('settings.mcp.updateSuccess'))
          form.reset(form.getValues())
          setIsFormChanged(false)
        } catch (error: unknown) {
          toast.errorFromException(error, { category: 'mcp', mcpServer: server })
        }
      } else {
        await updateMcpServer({ body: mcpServerDto })
        toast.success(t('settings.mcp.updateSuccess'))
        form.reset(form.getValues())
        setIsFormChanged(false)
      }
      setLoading(false)
    } catch (error: any) {
      setLoading(false)
      logger.error('Failed to save MCP server settings:', error)
    }
  }

  const { removeMcpServer } = useMcpServerMutations(server.id)
  const onDeleteMcpServer = useCallback(async () => {
    try {
      const confirmed = await popup.confirm({
        title: t('settings.mcp.deleteServer'),
        content: t('settings.mcp.deleteServerConfirm'),
        centered: true,
        okButtonProps: { danger: true }
      })
      if (!confirmed) return

      const removal = removeMcpServer()
      removalSucceededRef.current = removal.then(
        () => true,
        () => false
      )
      await removal
      toast.success(t('settings.mcp.deleteSuccess'))
      void navigate({ to: '/app/marketplace/mcp' })
    } catch (error: any) {
      toastAppError(t('settings.mcp.deleteError'), error, {
        source: 'mcp',
        operation: 'mcp.delete',
        recordId: server.id
      })
    }
  }, [removeMcpServer, t, navigate, server.id])

  // The popup body is a localized reason; the raw MCP error stays behind its detail entry.
  const localizedMcpFailure = (error: unknown, fallbackKey: string) => {
    const { category, i18nKey } = classifyError(serializeToastError(error))
    return t(category !== 'unknown' ? i18nKey : fallbackKey)
  }

  const onToggleActive = async (active: boolean) => {
    if (!server || server.sourcePluginEnabled === false) return
    if (hasUnsavedChanges && active) {
      await onSave()
      return
    }

    const isValid = await form.trigger()
    if (!isValid) {
      return
    }

    let serverForUpdate = server
    if (active) {
      const trustedServer = await ensureServerTrusted(server)
      if (!trustedServer) {
        return
      }
      serverForUpdate = trustedServer
    }

    setLoadingServer(serverForUpdate.id)

    try {
      if (active) {
        const saved = await updateMcpServer({ body: { isActive: true } })
        if (!saved.isActive) return
        try {
          await ipcApi.request('mcp.server.refresh_tools', { serverId: serverForUpdate.id })

          const serverId = serverForUpdate.id
          const promptsSeq = ++promptsRequestSeqRef.current
          const resourcesSeq = ++resourcesRequestSeqRef.current
          const versionSeq = ++versionRequestSeqRef.current
          const [localPrompts, localResources, localTemplates, version] = await Promise.all([
            ipcApi.request('mcp.server.list_prompts', { serverId }),
            ipcApi.request('mcp.server.list_resources', { serverId }),
            ipcApi.request('mcp.server.list_resource_templates', { serverId }).catch((error) => {
              logger.error('Failed to list MCP resource templates', error as Error)
              return undefined
            }),
            ipcApi.request('mcp.server.get_version', { serverId, connect: false })
          ])
          if (promptsRequestSeqRef.current === promptsSeq) setPrompts(localPrompts)
          if (resourcesRequestSeqRef.current === resourcesSeq) {
            setResources(localResources)
            setTemplates(localTemplates ?? [])
            if (localTemplates) markCapabilityLoaded('resources')
            else unmarkCapabilityLoaded('resources')
          }
          if (versionRequestSeqRef.current === versionSeq) setServerVersion(version)

          markCapabilityLoaded('tools')
          markCapabilityLoaded('prompts')
        } catch (error: any) {
          // Closing the connection can reject startup before the removal IPC settles.
          if (removalSucceededRef.current && (await removalSucceededRef.current)) return
          void popup.error({
            title: t('settings.mcp.startError'),
            content: localizedMcpFailure(error, 'error.diagnosis.mcp'),
            centered: true,
            cause: error,
            data: { source: 'mcp', operation: 'mcp.activate', recordId: serverForUpdate.id }
          })
        }
      } else {
        await updateMcpServer({ body: { isActive: false } })
        await ipcApi.request('mcp.server.stop', { serverId: serverForUpdate.id })
        versionRequestSeqRef.current += 1
        promptsRequestSeqRef.current += 1
        resourcesRequestSeqRef.current += 1
        setPrompts([])
        setResources([])
        setTemplates([])
        setServerVersion(null)
        loadedCapabilityTabsRef.current = null
      }
      form.setValue('isActive', active)
    } catch (error: any) {
      void popup.error({
        title: active ? t('settings.mcp.startError') : t('settings.mcp.updateError'),
        content: localizedMcpFailure(error, active ? 'error.diagnosis.mcp' : 'toast.error.unexpected'),
        centered: true,
        cause: error,
        data: { source: 'mcp', operation: active ? 'mcp.activate' : 'mcp.deactivate', recordId: server.id }
      })
    } finally {
      setLoadingServer(null)
    }
  }

  const autoEnableProtocolServer = useEffectEvent(() => {
    if (server && !server.isActive) {
      void onToggleActive(true)
    }
  })

  useEffect(() => {
    if (search.autoEnable !== 'true' || !server) return
    if (handledAutoEnableServerIdRef.current === server.id) return

    handledAutoEnableServerIdRef.current = server.id
    void navigate({
      to: '/app/marketplace/mcp/$serverId',
      params: { serverId: server.id },
      search: {},
      replace: true
    })

    autoEnableProtocolServer()
  }, [navigate, search.autoEnable, server])

  const { trigger: patchAccess } = useMutation('PATCH', '/mcp-servers/:id/tool-access', { refresh: ['/mcp-servers'] })
  const changeAccess = async (tool: McpTool, field: 'enabled' | 'autoApprove', value: boolean | null) => {
    try {
      await patchAccess({
        params: { id: server.id },
        body: { kind: 'tool', server: server.name, name: tool.name, field, value }
      })
    } catch {
      toast.error({ title: t('common.save_failed') })
    }
  }
  const authRequired = server.isActive && runtimeStatus.state === 'error' && Boolean(runtimeStatus.authRequired)
  const runtimeError = server.isActive && runtimeStatus.state === 'error' ? runtimeStatus.lastError : undefined
  const authorizing = server.isActive && runtimeStatus.state === 'connecting' && runtimeStatus.authorizing
  const authorizationUrl = authorizing ? runtimeStatus.authorizationUrl : undefined
  const browserOpenFailed = Boolean(authorizing && runtimeStatus.browserOpenFailed)
  const manualCallbackExpanded = browserOpenFailed || showManualCallback

  useEffect(() => {
    if (!authorizing) {
      setCallbackUrlInput('')
      setShowManualCallback(false)
    }
  }, [authorizing, serverId])

  const handleCopyAuthUrl = async () => {
    if (!authorizationUrl) return
    try {
      await navigator.clipboard.writeText(authorizationUrl)
      toast.success(t('settings.mcp.oauth.manualFallback.copiedAuthUrl'))
    } catch {
      toast.error(t('common.copy_failed'))
    }
  }

  const handleSubmitCallbackUrl = async () => {
    const trimmed = callbackUrlInput.trim()
    if (!trimmed || submittingCallback) return
    setSubmittingCallback(true)
    try {
      await ipcApi.request('mcp.server.submit_oauth_callback', {
        serverId: server.id,
        callbackUrl: trimmed
      })
      setCallbackUrlInput('')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('settings.mcp.oauth.manualFallback.submitCallbackError'))
    } finally {
      setSubmittingCallback(false)
    }
  }
  const runtimeStatusLabel = {
    ready: t('common.enabled'),
    disabled: t('settings.mcp.runtimeStatus.disabled', 'Disabled'),
    connecting: authorizing
      ? t('settings.mcp.runtimeStatus.authorizing')
      : t('settings.mcp.runtimeStatus.connecting', 'Connecting'),
    connected: t('settings.mcp.runtimeStatus.connected', 'Connected'),
    error: authRequired ? t('settings.mcp.runtimeStatus.authRequired') : t('settings.mcp.runtimeStatus.error', 'Error')
  }[server.isActive ? runtimeStatus.state : 'disabled']

  const fieldsProps = {
    form,
    serverType,
    onServerTypeChange: setServerType,
    registryState,
    isBuiltin: server.installSource === 'builtin' || isInMemoryBuiltinMcpServer(server),
    builtinRequiresEnv:
      (server.installSource === 'builtin' || isInMemoryBuiltinMcpServer(server)) && Boolean(server.shouldConfig)
  }

  const tabs: McpTabItem[] = [
    {
      key: 'settings',
      label: t('settings.mcp.tabs.general'),
      children: (
        <Form {...form}>
          <form
            onChange={() => setIsFormChanged(true)}
            className="flex w-full min-w-0 flex-col gap-4 pb-6 [&_[data-slot=select-trigger]]:bg-background [&_input[data-slot=form-control]]:bg-background [&_textarea[data-slot=form-control]]:bg-background"
            id="mcp-settings-form">
            {isPluginManaged && (
              <Alert
                type="info"
                showIcon
                message={t('settings.mcp.managedByPluginTitle')}
                description={pluginName && t('settings.mcp.managedByPluginDescription', { pluginName })}
                action={
                  <Button type="button" variant="outline" size="sm" onClick={handleManagePlugin}>
                    {t('settings.mcp.manageInPlugins')}
                  </Button>
                }
              />
            )}

            <fieldset disabled={isPluginManaged} className="contents">
              <McpFormSection>
                <McpIdentityFields {...fieldsProps} readOnlyName={isPluginManaged ? displayName : undefined} />
              </McpFormSection>

              <McpFormSection>
                <McpFormGrid>
                  <McpEndpointField {...fieldsProps} />
                  <McpTransportFields {...fieldsProps} />
                </McpFormGrid>
                {[
                  ...Object.entries(server.env ?? {}).map(([key, value]) => ({ path: ['env', key], value })),
                  ...Object.entries(server.headers ?? {}).map(([key, value]) => ({ path: ['headers', key], value })),
                  { path: ['base-url'], value: server.baseUrl },
                  ...(server.args ?? []).map((value, index) => ({ path: ['args', String(index)], value }))
                ].map(({ path, value }) =>
                  value && (isCredentialPlaceholder(value) || (path[0] === 'base-url' && value.includes(vaultMask))) ? (
                    <div
                      key={server.id + ':' + encodeVaultSecretKey(path)}
                      className="flex items-center justify-between gap-2">
                      <span>
                        {path[0] === 'env'
                          ? t('settings.mcp.env')
                          : path[0] === 'headers'
                            ? t('settings.mcp.headers')
                            : path[0] === 'args'
                              ? t('settings.mcp.args')
                              : t('settings.mcp.url')}{' '}
                        {path[1]}
                      </span>
                      <VaultSecretActions address={vaultAddress('mcp', server.id, ...path)} />
                    </div>
                  ) : null
                )}
              </McpFormSection>

              <McpFormSection>
                <McpOAuthFields {...fieldsProps} />
              </McpFormSection>
            </fieldset>

            <McpFormSection>
              <McpRuntimeFields {...fieldsProps} />
            </McpFormSection>
          </form>
        </Form>
      )
    }
  ]

  if (server.searchKey) {
    tabs.push({
      key: 'description',
      label: t('settings.mcp.tabs.description'),
      children: <McpDescription searchKey={server.searchKey} />
    })
  }

  if (server.isActive) {
    tabs.push({
      key: 'tools',
      label: t('settings.mcp.tabs.tools') + (tools.length > 0 ? ` (${tools.length})` : ''),
      children: (
        <>
          {runtimeError ? (
            <ErrorNotice
              variant="inline"
              className="mb-3"
              title={t('settings.mcp.runtimeStatus.unavailable', 'Server unavailable')}
              detail={
                <ErrorDetailAction
                  error={runtimeError}
                  message={t('settings.mcp.runtimeStatus.unavailable', 'Server unavailable')}
                  source="mcp"
                  operation="mcp.runtime"
                  recordId={server.id}
                />
              }
            />
          ) : null}
          {/* Cached tools stay listed after a later runtime failure. */}
          {!runtimeError || tools.length > 0 ? (
            <McpToolsSection tools={tools} server={server} searchText={toolSearchText} onChange={changeAccess} />
          ) : null}
        </>
      )
    })

    tabs.push({
      key: 'skills',
      label: t('plugins.skills'),
      children:
        activeTab === 'skills' ? (
          <McpSkillsSection key={`${server.id}:${skillsRevision}`} server={server} updateMcpServer={updateMcpServer} />
        ) : null
    })

    tabs.push(
      {
        key: 'prompts',
        label: t('settings.mcp.tabs.prompts') + (prompts.length > 0 ? ` (${prompts.length})` : ''),
        children: <McpPromptsSection prompts={prompts} />
      },
      {
        key: 'resources',
        label: t('settings.mcp.tabs.resources') + (resources.length > 0 ? ` (${resources.length})` : ''),
        children: (
          <>
            <McpResourcesSection resources={resources} />
            {templates.length > 0 ? (
              <h3 className="mt-4 text-sm font-medium">{t('settings.mcp.templates.title')}</h3>
            ) : null}
            {templates.map((template) => (
              <McpResourceTemplateView key={`${template.serverId}:${template.uriTemplate}`} template={template} />
            ))}
          </>
        )
      }
    )

    tabs.push({
      key: 'instructions',
      label: t('settings.mcp.instructions.title'),
      children:
        activeTab === 'instructions' ? (
          <McpInstructions
            key={server.id}
            serverId={server.id}
            connectionState={runtimeStatus.state}
            connectionRevision={runtimeStatus.lastCheckedAt}
          />
        ) : null
    })
  }

  tabs.push({
    key: 'logs',
    label: t('settings.mcp.logs', 'Logs'),
    children: activeTab === 'logs' ? <McpLogsTab serverId={server.id} /> : null
  })

  const activeTabValue = tabs.some((tab) => tab.key === activeTab) ? activeTab : 'settings'

  return (
    <Container>
      <SettingContainer
        theme={theme}
        className="min-w-0 overflow-hidden p-0"
        style={{ width: '100%', backgroundColor: 'transparent' }}>
        <Tabs
          value={activeTabValue}
          onValueChange={(value) => setActiveTab(value as TabKey)}
          variant="line"
          className="flex min-h-0 flex-1 flex-col bg-transparent">
          <div className="shrink-0 px-6 pt-4">
            <div className="mx-auto w-full max-w-5xl">
              <SettingTitle className="min-w-0 flex-wrap gap-2">
                <Flex className="min-w-0 flex-1 flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="-ml-2 shrink-0 rounded-full"
                    aria-label={t('common.back')}
                    title={t('common.back')}
                    onClick={() => void navigate({ to: '/app/marketplace/mcp' })}>
                    <ArrowLeft size={16} />
                  </Button>
                  <Flex className="min-w-0 flex-1 items-center gap-2">
                    <ServerName className="truncate">{displayName}</ServerName>
                    <McpRuntimeStatusBadge state={server.isActive ? runtimeStatus.state : 'disabled'}>
                      {runtimeStatusLabel}
                    </McpRuntimeStatusBadge>
                    {authorizing && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          void ipcApi
                            .request('mcp.server.cancel_authorization', { serverId: server.id })
                            .catch((error) => logger.warn('Failed to cancel MCP authorization', { error }))
                        }>
                        {t('common.cancel')}
                      </Button>
                    )}
                    {authRequired && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={loadingServer === server.id}
                        onClick={() => void authorizeServer()}>
                        {t('settings.mcp.oauth.signIn')}
                      </Button>
                    )}
                    {runtimeError && !authRequired && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={loadingServer === server.id}
                        onClick={() => void retryConnection()}>
                        {t('common.retry')}
                      </Button>
                    )}
                    {serverVersion && <VersionText>{serverVersion}</VersionText>}
                  </Flex>
                </Flex>
                <Flex className="shrink-0 items-center">
                  <Switch
                    disabled={server.sourcePluginEnabled === false}
                    checked={server.isActive}
                    key={server.id}
                    loading={loadingServer === server.id}
                    onCheckedChange={onToggleActive}
                  />
                </Flex>
              </SettingTitle>
              <SettingDivider className="mb-0" />
              <div className="mt-2 flex min-w-0 items-center justify-between gap-2">
                <SegmentedControl<TabKey>
                  value={activeTabValue}
                  options={tabs.map((tab) => ({ value: tab.key, label: tab.label }))}
                  onValueChange={setActiveTab}
                  size="sm"
                  className="max-w-full min-w-0 overflow-x-auto border-0 bg-muted/60"
                  aria-label={t('settings.mcp.title')}
                />
                {activeTabValue === 'tools' && tools.length > 0 && (
                  <div className="flex h-7 shrink-0 items-center">
                    <CollapsibleSearchBar
                      onSearch={setToolSearchText}
                      placeholder={t('common.search')}
                      label={t('common.search')}
                      maxWidth={220}
                      collapsedSize={28}
                      style={{ borderRadius: 14 }}
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
          <ScrollArea
            contentProps={{ className: 'px-6 pt-2 pb-6' }}

            className="min-h-0 flex-1">
            <div className="mx-auto w-full max-w-5xl">
              {authorizing && authorizationUrl && (
                <Alert
                  type={browserOpenFailed ? 'warning' : 'info'}
                  showIcon
                  className={cn('mb-4', !manualCallbackExpanded && 'items-center')}
                  message={
                    browserOpenFailed
                      ? t('settings.mcp.oauth.manualFallback.browserOpenFailedTitle')
                      : t('settings.mcp.oauth.manualFallback.title')
                  }
                  action={
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 shrink-0"
                        onClick={() => void handleCopyAuthUrl()}>
                        <Copy size={12} />
                        {t('settings.mcp.oauth.manualFallback.copyAuthUrl')}
                      </Button>
                      {!browserOpenFailed && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 shrink-0"
                          aria-expanded={manualCallbackExpanded}
                          onClick={() => setShowManualCallback((prev) => !prev)}>
                          {t('settings.mcp.oauth.manualFallback.pasteCallback')}
                        </Button>
                      )}
                    </div>
                  }
                  description={
                    manualCallbackExpanded ? (
                      <div className="flex flex-col gap-2 pt-1">
                        <p className="text-xs">
                          {browserOpenFailed
                            ? t('settings.mcp.oauth.manualFallback.browserOpenFailedDescription')
                            : t('settings.mcp.oauth.manualFallback.description')}
                        </p>
                        <div className="flex items-center gap-2">
                          <Input
                            value={callbackUrlInput}
                            onChange={(e) => setCallbackUrlInput(e.target.value)}
                            placeholder={t('settings.mcp.oauth.manualFallback.callbackUrlPlaceholder')}
                            className="h-8 flex-1 font-mono text-xs"
                            disabled={submittingCallback}
                          />
                          <Button
                            type="button"
                            size="sm"
                            className="h-8 shrink-0"
                            disabled={!callbackUrlInput.trim() || submittingCallback}
                            loading={submittingCallback}
                            onClick={() => void handleSubmitCallbackUrl()}>
                            {t('settings.mcp.oauth.manualFallback.submitCallback')}
                          </Button>
                        </div>
                      </div>
                    ) : undefined
                  }
                />
              )}
              {tabs.map((tab) => (
                <TabsContent key={tab.key} value={tab.key} className="mt-0 min-h-0">
                  {tab.children}
                </TabsContent>
              ))}
            </div>
          </ScrollArea>
          {activeTabValue === 'settings' && (
            <div className="flex min-h-14 shrink-0 items-center border-t border-border-subtle px-6">
              <div className="mx-auto flex w-full max-w-5xl items-center justify-between gap-3">
                {isPluginManaged ? (
                  <Button size="sm" variant="ghost" onClick={handleManagePlugin}>
                    {t('settings.mcp.manageInPlugins')}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void onDeleteMcpServer()}
                    className="-mt-1 -ml-2 rounded-full text-destructive opacity-60 hover:!bg-destructive hover:!text-destructive-foreground hover:opacity-100 focus-visible:opacity-100 active:opacity-100">
                    <DeleteIcon size={14} className="lucide-custom" />
                    {t('common.delete')}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="default"
                  onClick={onSave}
                  disabled={loading || !hasUnsavedChanges}
                  className="rounded-full">
                  <SaveIcon size={14} />
                  {t('common.save')}
                </Button>
              </div>
            </div>
          )}
        </Tabs>
      </SettingContainer>
    </Container>
  )
}

const McpSettings: React.FC<{ serverId?: string }> = ({ serverId: propServerId }) => {
  const params = useParams({ strict: false })
  const serverId = propServerId ?? params.serverId
  const { server, isLoading, updateMcpServer } = useMcpServer(serverId ?? '')

  if (!server || isLoading) {
    return null
  }

  return <McpSettingsContent key={server.id} server={server} updateMcpServer={updateMcpServer} />
}

const Container = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('flex h-full w-full min-w-0 flex-1 flex-col overflow-hidden', className)} {...props} />
)

const ServerName = ({ className, ...props }: React.ComponentPropsWithoutRef<'span'>) => (
  <span className={cn('block min-w-0 text-sm', className)} {...props} />
)

const McpFormSection = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={className} {...props} />
)

const VersionText = ({ className, ...props }: React.ComponentProps<'span'>) => (
  <span className={cn('shrink-0 text-[11px] leading-4 text-muted-foreground', className)} {...props} />
)

const McpRuntimeStatusBadge = ({
  state,
  className,
  ...props
}: { state: McpRuntimeStatus['state'] } & React.ComponentProps<'span'>) => (
  <span
    className={cn(
      'inline-flex h-4.5 items-center rounded-[9px] px-1.5 text-[11px] leading-4.5',
      state === 'connected' && 'border border-success-border bg-success-subtle text-success-subtle-foreground',
      state === 'connecting' && 'border border-warning-border bg-warning-subtle text-warning-subtle-foreground',
      state === 'error' && 'border border-error-border bg-error-subtle text-error-subtle-foreground',
      (state === 'disabled' || state === 'ready') && 'bg-muted text-muted-foreground',
      className
    )}
    {...props}
  />
)

export default McpSettings
