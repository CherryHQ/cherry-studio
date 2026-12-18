import { useNavigate } from '@tanstack/react-router'
import { createContext, type PropsWithChildren, use, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { SkillMarketplaceDialog } from '@renderer/components/resourceCatalog/dialogs/skill'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { useMcpServers } from '@renderer/hooks/useMcpServer'
import { useSkillLauncher } from '@renderer/hooks/useSkillLauncher'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { createMcpServersSequentially } from '@renderer/utils/mcpServerDraft'
import type { CreateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'
import { isBrowserMcpServer } from '@shared/utils/mcp'
import { isPluginManagedSkill, isStandaloneSkillWrapperPlugin, isTruePlugin } from '@shared/utils/pluginClassification'

import { AddCustomMcpDialog, type CustomMcpDialogTab } from './AddCustomMcpDialog'
import { AddSubscriptionDialog } from './AddSubscriptionDialog'
import {
  InstallExtensionDialog,
  type InstallExtensionScope,
  type InstallExtensionSourceTab
} from './InstallExtensionDialog'

export interface ExtensionsInstallPackageOptions {
  scope?: InstallExtensionScope
  tab?: InstallExtensionSourceTab
  file?: File | null
  target?: string
}

export interface ExtensionsCustomMcpOptions {
  tab?: CustomMcpDialogTab
  json?: string
}

export interface ExtensionsAddSourceOptions {
  returnFocusTo?: HTMLElement | null
  fallbackFocusTo?: HTMLElement | null
}

export interface RecentExtensionItem {
  id: string
  entityId: string
  kind: 'plugin' | 'skill' | 'mcp'
  name: string
  /** Where a skill was installed from; drives the repository avatar. */
  sourceUrl?: string | null
  timestamp: number
}

export type PluginsCatalogStatus = 'loading' | 'ready' | 'error'

export interface ExtensionsContextValue {
  pluginsCatalog: readonly PluginCatalogItem[]
  pluginsCatalogStatus: PluginsCatalogStatus
  pluginsCatalogError: Error | null
  truePluginIds: ReadonlySet<string>
  standaloneSkillWrapperIds: ReadonlySet<string>
  localStandaloneSkillWrapperIds: ReadonlySet<string>
  refreshPluginsCatalog: () => Promise<void>
  counts: {
    plugins: number
    skills: number
    agents: number
    mcp: number
  }
  recentInstalls: readonly RecentExtensionItem[]
  openInstallPackage: (opts?: ExtensionsInstallPackageOptions) => void
  openAddCustomMcp: (opts?: ExtensionsCustomMcpOptions) => void
  openCreateSkill: () => void
  openLocalScan: () => void
  openAddSource: (opts?: ExtensionsAddSourceOptions) => void
  openSkillMarketplaceDialog: () => void
}

const ExtensionsContext = createContext<ExtensionsContextValue | null>(null)

export function ExtensionsProvider({ children }: PropsWithChildren) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const launchSkill = useSkillLauncher()
  const { data: skills = [], refetch: refetchSkills } = useQuery('/skills')
  const { data: agentsPage } = useQuery('/agents', { query: { limit: 1 } })
  const { mcpServers, addMcpServer, importMcpServers } = useMcpServers()

  const [pluginsCatalog, setPluginsCatalog] = useState<readonly PluginCatalogItem[]>([])
  const [pluginsCatalogStatus, setPluginsCatalogStatus] = useState<PluginsCatalogStatus>('loading')
  const [pluginsCatalogError, setPluginsCatalogError] = useState<Error | null>(null)
  const knownPluginIdsRef = useRef<Set<string>>(new Set())
  const catalogRequestIdRef = useRef(0)

  const [installDialogOpen, setInstallDialogOpen] = useState(false)
  const [installDialogOpts, setInstallDialogOpts] = useState<ExtensionsInstallPackageOptions>({})

  const [mcpDialogOpen, setMcpDialogOpen] = useState(false)
  const [mcpDialogOpts, setMcpDialogOpts] = useState<ExtensionsCustomMcpOptions>({})

  const [skillMarketplaceOpen, setSkillMarketplaceOpen] = useState(false)
  const [addSourceOpen, setAddSourceOpen] = useState(false)

  const addSourceFocusRef = useRef<{
    primary: HTMLElement | null
    fallback: HTMLElement | null
    added: boolean
  } | null>(null)

  const refreshPluginsCatalog = useCallback(async () => {
    const requestId = ++catalogRequestIdRef.current
    setPluginsCatalogError(null)
    setPluginsCatalogStatus((prev) => (prev === 'error' ? 'loading' : prev))
    try {
      const list = await ipcApi.request('plugin.catalog')
      if (requestId !== catalogRequestIdRef.current) return
      const next = Array.isArray(list) ? list : []
      knownPluginIdsRef.current = new Set(next.map((item) => item.id))
      setPluginsCatalog(next)
      setPluginsCatalogError(null)
      setPluginsCatalogStatus('ready')
    } catch (error) {
      if (requestId !== catalogRequestIdRef.current) return
      knownPluginIdsRef.current = new Set()
      setPluginsCatalog([])
      setPluginsCatalogError(error instanceof Error ? error : new Error(String(error)))
      setPluginsCatalogStatus('error')
    }
  }, [])

  useEffect(() => {
    void refreshPluginsCatalog()
  }, [refreshPluginsCatalog])

  useIpcOn('plugin.state_changed', (summary) => {
    void refetchSkills()
    if (summary.installState === 'uninstalled') {
      knownPluginIdsRef.current.delete(summary.id)
      setPluginsCatalog((prev) => prev.filter((item) => item.id !== summary.id))
      return
    }
    if (knownPluginIdsRef.current.has(summary.id)) {
      setPluginsCatalog((prev) => prev.map((item) => (item.id === summary.id ? { ...item, ...summary } : item)))
    }
    // Always re-fetch catalog membership (skills, mcpServers, manifestSource) on state transitions.
    void refreshPluginsCatalog()
  })

  useDataChange('/skills', () => {
    void refetchSkills()
  })

  const nonBrowserMcpServers = useMemo(() => mcpServers.filter((server) => !isBrowserMcpServer(server)), [mcpServers])
  const truePlugins = useMemo(() => pluginsCatalog.filter(isTruePlugin), [pluginsCatalog])
  const truePluginIds = useMemo(() => new Set(truePlugins.map((plugin) => plugin.id)), [truePlugins])
  const { standaloneSkillWrapperIds, localStandaloneSkillWrapperIds } = useMemo(() => {
    const liveSkillCountByPlugin = new Map<string, number>()
    for (const skill of skills) {
      if (!skill.sourcePluginId) continue
      liveSkillCountByPlugin.set(skill.sourcePluginId, (liveSkillCountByPlugin.get(skill.sourcePluginId) ?? 0) + 1)
    }
    const ids = new Set<string>()
    const localIds = new Set<string>()
    for (const plugin of pluginsCatalog) {
      if (isStandaloneSkillWrapperPlugin(plugin) && (liveSkillCountByPlugin.get(plugin.id) ?? 0) <= 1) {
        ids.add(plugin.id)
        if (plugin.source === 'local') localIds.add(plugin.id)
      }
    }
    return { standaloneSkillWrapperIds: ids, localStandaloneSkillWrapperIds: localIds }
  }, [pluginsCatalog, skills])

  const counts = useMemo(
    () => ({
      plugins: truePlugins.length,
      skills: skills.length,
      agents: agentsPage?.total ?? 0,
      mcp: nonBrowserMcpServers.length
    }),
    [truePlugins.length, skills.length, agentsPage?.total, nonBrowserMcpServers.length]
  )

  const recentInstalls = useMemo<RecentExtensionItem[]>(() => {
    const items: RecentExtensionItem[] = []

    for (const plugin of truePlugins) {
      if (plugin.builtin) continue
      const timestamp = plugin.installedAt ?? plugin.updatedAt ?? 0
      if (timestamp <= 0) continue
      items.push({
        id: `plugin:${plugin.id}`,
        entityId: plugin.id,
        kind: 'plugin',
        name: plugin.display?.displayName ?? plugin.id,
        timestamp
      })
    }

    for (const skill of skills) {
      if (
        skill.source === 'builtin' ||
        isPluginManagedSkill(skill, { standaloneWrapperIds: standaloneSkillWrapperIds })
      )
        continue
      const timestamp = Date.parse(skill.createdAt) || 0
      if (timestamp <= 0) continue
      items.push({
        id: `skill:${skill.id}`,
        entityId: skill.id,
        kind: 'skill',
        name: skill.name,
        sourceUrl: skill.sourceUrl,
        timestamp
      })
    }

    for (const server of nonBrowserMcpServers) {
      if (server.installSource === 'builtin' || server.sourcePluginId) continue
      const timestamp = server.installedAt ?? (server.createdAt ? Date.parse(server.createdAt) || 0 : 0)
      if (timestamp <= 0) continue
      items.push({
        id: `mcp:${server.id}`,
        entityId: server.id,
        kind: 'mcp',
        name: server.name,
        timestamp
      })
    }

    return items.sort((a, b) => b.timestamp - a.timestamp).slice(0, 5)
  }, [nonBrowserMcpServers, skills, standaloneSkillWrapperIds, truePlugins])

  const openInstallPackage = useCallback((opts: ExtensionsInstallPackageOptions = {}) => {
    setInstallDialogOpts(opts)
    setInstallDialogOpen(true)
  }, [])

  const openAddCustomMcp = useCallback((opts: ExtensionsCustomMcpOptions = {}) => {
    setMcpDialogOpts(opts)
    setMcpDialogOpen(true)
  }, [])

  const openCreateSkill = useCallback(() => {
    const creator = skills.find((skill) => skill.source === 'builtin' && skill.folderName === 'skill-creator')
    if (!creator) {
      toast.error(t('settings.skills.creatorUnavailable'))
      return
    }
    void launchSkill(creator)
  }, [launchSkill, skills, t])

  const openLocalScan = useCallback(() => {
    void navigate({ to: '/app/marketplace/scan' })
  }, [navigate])

  const openAddSource = useCallback(({ returnFocusTo, fallbackFocusTo }: ExtensionsAddSourceOptions = {}) => {
    const active = document.activeElement
    addSourceFocusRef.current = {
      primary:
        returnFocusTo instanceof HTMLElement
          ? returnFocusTo
          : active instanceof HTMLElement && active !== document.body
            ? active
            : null,
      fallback: fallbackFocusTo instanceof HTMLElement ? fallbackFocusTo : null,
      added: false
    }
    setAddSourceOpen(true)
  }, [])

  const returnAddSourceFocus = useCallback(() => {
    const focus = addSourceFocusRef.current
    addSourceFocusRef.current = null
    if (!focus) return

    // The empty-state action can disappear after the dialog has already closed.
    const { primary, fallback, added } = focus
    if (fallback?.isConnected && (added || !primary?.isConnected)) fallback.focus()
    else if (primary?.isConnected) primary.focus()
  }, [])

  const openSkillMarketplaceDialog = useCallback(() => {
    setSkillMarketplaceOpen(true)
  }, [])

  const handleCreateMcpServers = useCallback(
    (dtos: CreateMcpServerDto[]) => createMcpServersSequentially(dtos, addMcpServer),
    [addMcpServer]
  )

  const value = useMemo<ExtensionsContextValue>(
    () => ({
      pluginsCatalog,
      pluginsCatalogStatus,
      pluginsCatalogError,
      truePluginIds,
      standaloneSkillWrapperIds,
      localStandaloneSkillWrapperIds,
      refreshPluginsCatalog,
      counts,
      recentInstalls,
      openInstallPackage,
      openAddCustomMcp,
      openCreateSkill,
      openLocalScan,
      openAddSource,
      openSkillMarketplaceDialog
    }),
    [
      pluginsCatalog,
      pluginsCatalogStatus,
      pluginsCatalogError,
      truePluginIds,
      standaloneSkillWrapperIds,
      localStandaloneSkillWrapperIds,
      refreshPluginsCatalog,
      counts,
      recentInstalls,
      openInstallPackage,
      openAddCustomMcp,
      openCreateSkill,
      openLocalScan,
      openAddSource,
      openSkillMarketplaceDialog
    ]
  )

  return (
    <ExtensionsContext value={value}>
      {children}

      <InstallExtensionDialog
        open={installDialogOpen}
        onOpenChange={setInstallDialogOpen}
        scope={installDialogOpts.scope}
        initialTab={installDialogOpts.tab}
        initialFile={installDialogOpts.file}
        initialTarget={installDialogOpts.target}
        onInstalled={() => {
          void refreshPluginsCatalog()
        }}
        onHandoffMcpJson={(jsonContent) => {
          openAddCustomMcp({ tab: 'json', json: jsonContent })
        }}
        onOpenSkillRegistries={() => {
          openSkillMarketplaceDialog()
        }}
      />

      <AddCustomMcpDialog
        open={mcpDialogOpen}
        onOpenChange={setMcpDialogOpen}
        initialTab={mcpDialogOpts.tab}
        initialJson={mcpDialogOpts.json}
        onCreateServers={handleCreateMcpServers}
        onImportServers={importMcpServers}
        onCreated={(servers, opts) => {
          const first = servers[0]
          if (opts?.openDetail && first) {
            void navigate({ to: '/app/marketplace/mcp/$serverId', params: { serverId: first.id } })
          }
        }}
        onHandoffArchive={(file) => {
          openInstallPackage({ tab: 'zip', file })
        }}
      />

      <SkillMarketplaceDialog open={skillMarketplaceOpen} onOpenChange={setSkillMarketplaceOpen} settingsLayout />

      <AddSubscriptionDialog
        open={addSourceOpen}
        onClose={() => setAddSourceOpen(false)}
        onAdded={() => {
          if (addSourceFocusRef.current) addSourceFocusRef.current.added = true
          setAddSourceOpen(false)
          toast.success(t('extensions.sources.added_success'))
        }}
        onReturnFocus={returnAddSourceFocus}
      />
    </ExtensionsContext>
  )
}

export function useExtensionsContext(): ExtensionsContextValue {
  const ctx = use(ExtensionsContext)
  if (!ctx) {
    throw new Error('useExtensionsContext must be used within ExtensionsProvider')
  }
  return ctx
}

export function useOptionalExtensionsContext(): ExtensionsContextValue | null {
  return use(ExtensionsContext)
}
