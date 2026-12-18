import { Blocks, Bot, Check, Code2, Import, Loader2, RefreshCw, Terminal, Wind } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  EmptyState,
  ScrollArea,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip
} from '@cherrystudio/ui'
import { GeminiCli } from '@cherrystudio/ui/icons'
import { Anthropic } from '@cherrystudio/ui/icons/providers'
import { useInvalidateCache } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import {
  ExtensionsRowAction,
  extensionsListGridClassName,
  extensionsPillTabClassName,
  extensionsPillTabsListClassName
} from '@renderer/components/extensions/ExtensionsList'
import { McpServerIcon } from '@renderer/components/extensions/McpServerIcon'
import { PluginInstallReviewDialog } from '@renderer/components/extensions/PluginInstallReviewDialog'
import { CliIcon } from '@renderer/components/icons/CliIcon'
import { SettingRowTitle, SettingsContentBody, SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { useMcpServers } from '@renderer/hooks/useMcpServer'
import { useInvalidateSkills, useSystemSkills } from '@renderer/hooks/useSkills'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { getMonogram } from '@renderer/utils/monogram'
import { cn } from '@renderer/utils/style'
import type { LocalMcpCandidate } from '@shared/ipc/schemas/mcp'
import type { LocalPluginCandidate, PluginInstallPreview } from '@shared/ipc/schemas/plugin'
import { CodeCli } from '@shared/types/codeCli'
import type { SystemSkillCandidate } from '@shared/types/skill'

const logger = loggerService.withContext('ExtensionsScanPage')

type ScanCategoryTab = 'skills' | 'mcp' | 'plugins'

const MAX_VISIBLE_SOURCE_LOGOS = 3

const SOURCE_CLI_ICON_IDS: Record<string, string> = {
  'Claude Code': CodeCli.CLAUDE_CODE,
  Codex: CodeCli.OPENAI_CODEX,
  Cursor: 'cursor',
  'GitHub Copilot': CodeCli.GITHUB_COPILOT_CLI,
  OpenCode: CodeCli.OPEN_CODE,
  OpenClaw: CodeCli.OPENCLAW,
  Qoder: CodeCli.QODER_CLI,
  'Qoder CN': CodeCli.QODER_CLI,
  'Qwen Code': CodeCli.QWEN_CODE,
  'MiniMax Code': CodeCli.MINIMAX_CODE,
  'Kimi Code': CodeCli.KIMI_CODE
}

const neutralBadgeClassName = 'shrink-0 border-0 bg-secondary px-1.5 py-px text-xs font-normal text-muted-foreground'

function renderSourceGlyph(sourceName: string): ReactNode {
  const cliId = Object.hasOwn(SOURCE_CLI_ICON_IDS, sourceName) ? SOURCE_CLI_ICON_IDS[sourceName] : undefined
  if (cliId) {
    return <CliIcon id={cliId} size={18} shape="rounded" />
  }
  if (sourceName === 'Claude Desktop') {
    return (
      <span className="inline-flex size-[18px] items-center justify-center overflow-hidden rounded-[32%] bg-muted text-foreground">
        <Anthropic className="size-3" aria-hidden />
      </span>
    )
  }
  if (sourceName === 'Gemini CLI') {
    return (
      <span className="inline-flex size-[18px] items-center justify-center overflow-hidden rounded-[32%] bg-muted text-foreground">
        <GeminiCli className="size-3.5" aria-hidden />
      </span>
    )
  }
  const FallbackIcon =
    sourceName === 'Agent Skills' || sourceName === 'Agent Plugins'
      ? Bot
      : sourceName === 'VS Code'
        ? Code2
        : sourceName === 'Windsurf'
          ? Wind
          : Terminal
  return (
    <span className="inline-flex size-[18px] items-center justify-center rounded-[32%] bg-secondary text-muted-foreground">
      <FallbackIcon className="size-3" aria-hidden />
    </span>
  )
}

function SourceToolLogo({ sourceName }: { sourceName: string }) {
  return (
    <Tooltip title={sourceName} placement="top" asChild>
      <span
        role="img"
        aria-label={sourceName}
        tabIndex={0}
        className="inline-flex shrink-0 items-center justify-center">
        {renderSourceGlyph(sourceName)}
      </span>
    </Tooltip>
  )
}

function SourceToolBadges({ sources }: { sources: readonly string[] }) {
  const unique = useMemo(() => [...new Set(sources.filter(Boolean))], [sources])
  if (unique.length === 0) return null

  const visible = unique.slice(0, MAX_VISIBLE_SOURCE_LOGOS)
  const overflowCount = unique.length - visible.length

  return (
    <div className="flex items-center gap-1">
      {visible.map((sourceName) => (
        <SourceToolLogo key={sourceName} sourceName={sourceName} />
      ))}
      {overflowCount > 0 && (
        <Tooltip title={unique.join(', ')} placement="top" asChild>
          <span tabIndex={0} className="inline-flex">
            <Badge variant="secondary" className={neutralBadgeClassName}>
              +{overflowCount}
            </Badge>
          </span>
        </Tooltip>
      )}
    </div>
  )
}

function ScanCategoryList({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div role="list" aria-label={title} className={extensionsListGridClassName}>
      {children}
    </div>
  )
}

interface ScanCandidateRowProps {
  icon: ReactNode
  title: string
  metaBadge?: ReactNode
  sources: readonly string[]
  description?: string
  detailPath?: string
  warningNote?: string
  /** Shows a faint check instead of the import action. */
  imported?: boolean
  statusBadge?: string | null
  importing: boolean
  disabled?: boolean
  importLabel: string
  onImport: () => void
}

function ScanCandidateRow({
  icon,
  title,
  metaBadge,
  sources,
  description,
  detailPath,
  warningNote,
  imported = false,
  statusBadge,
  importing,
  disabled,
  importLabel,
  onImport
}: ScanCandidateRowProps) {
  const { t } = useTranslation()
  return (
    <div
      role="listitem"
      className="group -mx-3 flex min-w-0 items-center gap-4 rounded-[14px] px-3 py-2.5 transition-colors hover:bg-accent">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <div className="mt-0.5 shrink-0">{icon}</div>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <SettingRowTitle className="truncate font-medium">{title}</SettingRowTitle>
            {metaBadge}
            <SourceToolBadges sources={sources} />
          </div>
          {description && <p className="mt-0.5 truncate text-xs text-muted-foreground">{description}</p>}
          {detailPath && <p className="mt-0.5 truncate font-mono text-[11px] text-foreground-tertiary">{detailPath}</p>}
          {warningNote && <p className="mt-0.5 text-xs text-warning">{warningNote}</p>}
        </div>
      </div>

      {imported ? (
        <Tooltip content={t('library.system_skill.imported')} asChild>
          <span
            role="img"
            aria-label={t('library.system_skill.imported')}
            className="flex size-7 shrink-0 items-center justify-center text-foreground/25 transition-colors group-hover:text-foreground/60">
            <Check className="size-4" aria-hidden />
          </span>
        </Tooltip>
      ) : statusBadge ? (
        <Badge
          variant="secondary"
          className="shrink-0 border-0 bg-secondary px-2 py-0.5 text-xs font-normal text-muted-foreground">
          {statusBadge}
        </Badge>
      ) : (
        <ExtensionsRowAction label={importLabel} disabled={importing || disabled} onClick={onImport}>
          {importing ? <Loader2 className="animate-spin" aria-hidden /> : <Import aria-hidden />}
        </ExtensionsRowAction>
      )}
    </div>
  )
}

function formatMcpSummary(candidate: LocalMcpCandidate): string | undefined {
  if (candidate.type === 'stdio') {
    const cmdLine = [candidate.command, ...(candidate.args ?? [])].filter(Boolean).join(' ')
    return cmdLine || candidate.description
  }
  return candidate.baseUrl || candidate.description
}

export function ExtensionsScanPage() {
  const { t } = useTranslation()
  const invalidateCache = useInvalidateCache()
  const invalidateSkills = useInvalidateSkills()
  const extensionsCtx = useOptionalExtensionsContext()
  const { addMcpServer } = useMcpServers()
  const {
    skills,
    loading: skillsLoading,
    error: skillsError,
    importSkill,
    importing: importingSkillIds,
    refresh: refreshSkills
  } = useSystemSkills(true)

  const [activeTab, setActiveTab] = useState<ScanCategoryTab>('skills')
  const [plugins, setPlugins] = useState<LocalPluginCandidate[]>([])
  const [pluginsLoading, setPluginsLoading] = useState(true)
  const [pluginsError, setPluginsError] = useState<string | null>(null)
  const [mcpCandidates, setMcpCandidates] = useState<LocalMcpCandidate[]>([])
  const [mcpLoading, setMcpLoading] = useState(true)
  const [mcpError, setMcpError] = useState<string | null>(null)
  const [importingPluginId, setImportingPluginId] = useState<string | null>(null)
  const [importingMcpIds, setImportingMcpIds] = useState<Set<string>>(() => new Set())
  const [pendingPluginReview, setPendingPluginReview] = useState<{
    candidate: LocalPluginCandidate
    preview: PluginInstallPreview
  } | null>(null)
  const [confirmingPluginReview, setConfirmingPluginReview] = useState(false)

  const mountedRef = useRef(true)
  const activePreviewIdRef = useRef<string | null>(null)
  const pluginPreviewInFlightRef = useRef(false)
  const confirmingPluginReviewRef = useRef(false)
  const pluginRequestSeqRef = useRef(0)
  const mcpRequestSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      const previewId = activePreviewIdRef.current
      if (previewId) {
        activePreviewIdRef.current = null
        void ipcApi.request('plugin.install.cancel', { previewId }).catch(() => undefined)
      }
    }
  }, [])

  const loadLocalPlugins = useCallback(async () => {
    const seq = ++pluginRequestSeqRef.current
    setPluginsLoading(true)
    setPluginsError(null)
    try {
      const list = await ipcApi.request('plugin.discover_local')
      if (!mountedRef.current || seq !== pluginRequestSeqRef.current) return
      setPlugins(Array.isArray(list) ? list : [])
    } catch (error) {
      if (!mountedRef.current || seq !== pluginRequestSeqRef.current) return
      const message = error instanceof Error ? error.message : String(error)
      setPlugins([])
      setPluginsError(message)
      logger.warn('Failed to discover local plugins', { error: message })
    } finally {
      if (mountedRef.current && seq === pluginRequestSeqRef.current) {
        setPluginsLoading(false)
      }
    }
  }, [])

  const loadLocalMcp = useCallback(async () => {
    const seq = ++mcpRequestSeqRef.current
    setMcpLoading(true)
    setMcpError(null)
    try {
      const list = await ipcApi.request('mcp.server.discover_local')
      if (!mountedRef.current || seq !== mcpRequestSeqRef.current) return
      setMcpCandidates(Array.isArray(list) ? list : [])
    } catch (error) {
      if (!mountedRef.current || seq !== mcpRequestSeqRef.current) return
      const message = error instanceof Error ? error.message : String(error)
      setMcpCandidates([])
      setMcpError(message)
      logger.warn('Failed to discover local MCP servers', { error: message })
    } finally {
      if (mountedRef.current && seq === mcpRequestSeqRef.current) {
        setMcpLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    void loadLocalPlugins()
    void loadLocalMcp()
  }, [loadLocalPlugins, loadLocalMcp])

  const handleRefresh = useCallback(async () => {
    await Promise.allSettled([loadLocalPlugins(), refreshSkills(), loadLocalMcp()])
  }, [loadLocalPlugins, loadLocalMcp, refreshSkills])

  const handleImportPlugin = async (plugin: LocalPluginCandidate) => {
    if (pluginPreviewInFlightRef.current || activePreviewIdRef.current !== null || confirmingPluginReviewRef.current) {
      return
    }
    pluginPreviewInFlightRef.current = true
    setImportingPluginId(plugin.id)
    try {
      const preview = await ipcApi.request('plugin.install.preview', {
        kind: 'local_dir',
        target: plugin.directoryPath
      })
      if (!mountedRef.current || activePreviewIdRef.current !== null || confirmingPluginReviewRef.current) {
        void ipcApi.request('plugin.install.cancel', { previewId: preview.previewId }).catch(() => undefined)
        return
      }
      activePreviewIdRef.current = preview.previewId
      setPendingPluginReview({ candidate: plugin, preview })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('settings.plugins.installFailed'))
    } finally {
      pluginPreviewInFlightRef.current = false
      if (mountedRef.current) {
        setImportingPluginId(null)
      }
    }
  }

  const handleCancelPluginReview = useCallback(() => {
    if (confirmingPluginReviewRef.current || !pendingPluginReview) return
    const previewId = pendingPluginReview.preview.previewId
    activePreviewIdRef.current = null
    setPendingPluginReview(null)
    void ipcApi.request('plugin.install.cancel', { previewId }).catch(() => undefined)
  }, [pendingPluginReview])

  const handleConfirmPluginReview = async () => {
    if (
      !pendingPluginReview ||
      confirmingPluginReviewRef.current ||
      activePreviewIdRef.current !== pendingPluginReview.preview.previewId
    ) {
      return
    }
    const { candidate, preview } = pendingPluginReview
    confirmingPluginReviewRef.current = true
    setConfirmingPluginReview(true)
    try {
      const installed = await ipcApi.request('plugin.install.confirm', { previewId: preview.previewId })
      if (activePreviewIdRef.current === preview.previewId) {
        activePreviewIdRef.current = null
        if (mountedRef.current) {
          setPendingPluginReview(null)
        }
      }
      await Promise.allSettled([
        invalidateCache('/mcp-servers'),
        installed.skills.length > 0 ? invalidateSkills() : Promise.resolve(),
        extensionsCtx?.refreshPluginsCatalog() ?? Promise.resolve()
      ])
      toast.success(t('extensions.scan.import_plugin_success', { name: candidate.name }))
      await loadLocalPlugins()
    } catch (error) {
      if (activePreviewIdRef.current === preview.previewId) {
        activePreviewIdRef.current = null
        if (mountedRef.current) {
          setPendingPluginReview(null)
        }
      }
      void ipcApi.request('plugin.install.cancel', { previewId: preview.previewId }).catch(() => undefined)
      toast.error(error instanceof Error ? error.message : t('settings.plugins.installFailed'))
    } finally {
      confirmingPluginReviewRef.current = false
      if (mountedRef.current) {
        setConfirmingPluginReview(false)
      }
    }
  }

  const handleImportSkill = async (skill: SystemSkillCandidate) => {
    const installed = await importSkill(skill)
    if (installed) {
      toast.success(t('library.system_skill.import_success', { name: installed.name || skill.name }))
    }
  }

  const handleImportMcp = async (candidate: LocalMcpCandidate) => {
    setImportingMcpIds((prev) => new Set(prev).add(candidate.id))
    try {
      // Never auto-activate or pre-trust external stdio/remote configs imported from local tools.
      await addMcpServer({
        name: candidate.name,
        description: candidate.description,
        type: candidate.type,
        command: candidate.command,
        args: candidate.args,
        env: candidate.env,
        cwd: candidate.cwd,
        baseUrl: candidate.baseUrl,
        headers: candidate.headers,
        ...(candidate.manualAuthEnvVars?.length ? { reference: candidate.id } : {}),
        isActive: false,
        isTrusted: false,
        installSource: 'manual',
        installedAt: Date.now()
      })
      if (candidate.manualAuthEnvVars?.length) {
        toast.warning(
          t('extensions.scan.import_mcp_manual_auth_warning', {
            name: candidate.name,
            envVars: candidate.manualAuthEnvVars.join(', ')
          })
        )
      } else {
        toast.success(t('extensions.scan.import_mcp_success', { name: candidate.name }))
      }
      await loadLocalMcp()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('settings.mcp.addError'))
    } finally {
      if (mountedRef.current) {
        setImportingMcpIds((prev) => {
          const next = new Set(prev)
          next.delete(candidate.id)
          return next
        })
      }
    }
  }

  const tabs: { key: ScanCategoryTab; label: string; count: number; loading: boolean }[] = [
    { key: 'skills', label: t('settings.skills.title'), count: skills.length, loading: skillsLoading },
    { key: 'mcp', label: t('settings.mcp.shortTitle'), count: mcpCandidates.length, loading: mcpLoading },
    { key: 'plugins', label: t('settings.plugins.title'), count: plugins.length, loading: pluginsLoading }
  ]
  const active = tabs.find((tab) => tab.key === activeTab) ?? tabs[0]

  const isRefreshing = pluginsLoading || skillsLoading || mcpLoading
  const combinedErrors = [pluginsError, skillsError, mcpError].filter(Boolean)

  return (
    <SettingsContentBody
      width="wide"
      className="min-h-0 flex-1 overflow-hidden"
      innerClassName="flex min-h-0 flex-1 flex-col">
      <SettingsPageHeader
        title={t('extensions.sources.scan_local_button')}
        description={t('extensions.scan.description')}
        className="mb-3"
        action={
          <Button
            variant="outline"
            size="sm"
            disabled={isRefreshing}
            className="h-8 gap-1.5"
            onClick={() => void handleRefresh()}>
            <RefreshCw className={cn('size-3.5', isRefreshing && 'animate-spin')} aria-hidden />
            <span>{t('common.refresh')}</span>
          </Button>
        }
      />

      {combinedErrors.length > 0 && (
        <div className="mx-4 mb-4 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {combinedErrors[0]}
        </div>
      )}

      <Tabs
        variant="line"
        value={activeTab}
        onValueChange={(value) => setActiveTab(value as ScanCategoryTab)}
        className="min-h-0 flex-1 gap-0">
        <TabsList className={cn(extensionsPillTabsListClassName, 'mx-4 mb-3')}>
          {tabs.map((tab) => (
            <TabsTrigger key={tab.key} value={tab.key} className={cn(extensionsPillTabClassName, 'gap-1.5')}>
              <span>{tab.label}</span>
              <span className="text-foreground-tertiary tabular-nums">{tab.count}</span>
            </TabsTrigger>
          ))}
        </TabsList>

        <TabsContent value={activeTab} className="mt-0 flex min-h-0 flex-col">
          <ScrollArea
            className="-mt-[3px] min-h-0 flex-1"
            contentProps={{ className: '@container px-4 pt-[3px] pb-4' }}>
            {active.loading && active.count === 0 ? (
              <div className="flex flex-col gap-3">
                <Skeleton className="h-14 w-full rounded-xl" />
                <Skeleton className="h-14 w-full rounded-xl" />
                <Skeleton className="h-14 w-full rounded-xl" />
              </div>
            ) : active.count === 0 ? (
              <EmptyState
                title={t('extensions.scan.empty_title')}
                description={t('extensions.scan.empty_description')}
                className="min-h-64"
              />
            ) : activeTab === 'plugins' ? (
              <ScanCategoryList title={t('settings.plugins.title')}>
                {plugins.map((plugin) => (
                  <ScanCandidateRow
                    key={plugin.id}
                    icon={
                      <div className="flex size-10 items-center justify-center rounded-xl border border-border-subtle bg-background text-muted-foreground">
                        <Blocks className="size-5" aria-hidden />
                      </div>
                    }
                    title={plugin.name}
                    metaBadge={
                      plugin.version && plugin.version !== '0.0.0' ? (
                        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{plugin.version}</span>
                      ) : null
                    }
                    sources={plugin.placements.map((placement) => placement.sourceName)}
                    description={plugin.description}
                    detailPath={plugin.directoryPath}
                    imported={plugin.status === 'installed'}
                    importing={importingPluginId === plugin.id}
                    disabled={importingPluginId !== null || pendingPluginReview !== null || confirmingPluginReview}
                    importLabel={t('library.system_skill.import')}
                    onImport={() => void handleImportPlugin(plugin)}
                  />
                ))}
              </ScanCategoryList>
            ) : activeTab === 'skills' ? (
              <ScanCategoryList title={t('settings.skills.title')}>
                {skills.map((skill) => {
                  return (
                    <ScanCandidateRow
                      key={skill.id}
                      icon={
                        <div className="flex size-10 items-center justify-center rounded-xl border border-border-subtle bg-background text-base font-medium text-muted-foreground">
                          {getMonogram(skill.name)}
                        </div>
                      }
                      title={skill.name}
                      sources={skill.placements.map((placement) => placement.sourceName)}
                      description={skill.description}
                      detailPath={skill.directoryPath}
                      imported={skill.status !== 'available' && skill.status !== 'conflict'}
                      statusBadge={skill.status === 'conflict' ? t('library.system_skill.conflict') : null}
                      importing={importingSkillIds.has(skill.id)}
                      importLabel={t('library.system_skill.import')}
                      onImport={() => void handleImportSkill(skill)}
                    />
                  )
                })}
              </ScanCategoryList>
            ) : (
              <ScanCategoryList title={t('settings.mcp.shortTitle')}>
                {mcpCandidates.map((candidate) => (
                  <ScanCandidateRow
                    key={candidate.id}
                    icon={<McpServerIcon server={{ name: candidate.name }} />}
                    title={candidate.name}
                    sources={candidate.placements.map((placement) => placement.sourceName)}
                    description={formatMcpSummary(candidate)}
                    detailPath={candidate.placements[0]?.configPath}
                    warningNote={
                      candidate.manualAuthEnvVars?.length
                        ? t('extensions.scan.manual_auth_required', {
                            envVars: candidate.manualAuthEnvVars.join(', ')
                          })
                        : undefined
                    }
                    imported={candidate.status === 'installed'}
                    importing={importingMcpIds.has(candidate.id)}
                    importLabel={t('library.system_skill.import')}
                    onImport={() => void handleImportMcp(candidate)}
                  />
                ))}
              </ScanCategoryList>
            )}
          </ScrollArea>
        </TabsContent>
      </Tabs>

      <PluginInstallReviewDialog
        open={Boolean(pendingPluginReview)}
        preview={pendingPluginReview?.preview ?? null}
        confirming={confirmingPluginReview}
        onConfirm={() => void handleConfirmPluginReview()}
        onCancel={handleCancelPluginReview}
      />
    </SettingsContentBody>
  )
}
