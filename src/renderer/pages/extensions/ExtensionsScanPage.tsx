import {
  Bot,
  ChevronDown,
  ChevronUp,
  Code2,
  Import,
  Loader2,
  Puzzle,
  RefreshCw,
  Server,
  Sparkles,
  Terminal,
  Wind
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  EmptyState,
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
import { PluginInstallReviewDialog } from '@renderer/components/extensions/PluginInstallReviewDialog'
import { CliIcon } from '@renderer/components/icons/CliIcon'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/components/settingsLayoutStyles'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { useMcpServers } from '@renderer/hooks/useMcpServer'
import { useInvalidateSkills, useSystemSkills } from '@renderer/hooks/useSkills'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { LocalMcpCandidate } from '@shared/ipc/schemas/mcp'
import type { LocalPluginCandidate, PluginInstallPreview } from '@shared/ipc/schemas/plugin'
import { CodeCli } from '@shared/types/codeCli'
import type { SystemSkillCandidate } from '@shared/types/skill'

const logger = loggerService.withContext('ExtensionsScanPage')

type ScanCategoryTab = 'all' | 'plugins' | 'skills' | 'mcp'

const emptyTitleByTab = {
  all: 'extensions.scan.empty_title',
  plugins: 'settings.plugins.emptyTitle',
  skills: 'library.skill_marketplace.no_results_title',
  mcp: 'settings.mcp.sync.noServersAvailable'
} as const satisfies Record<ScanCategoryTab, string>

const ALL_TAB_INITIAL_VISIBLE = 2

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

const countBadgeClassName =
  'border-0 bg-secondary px-1.5 py-0 text-[11px] font-normal text-muted-foreground tabular-nums'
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

function ScanCategorySection({
  title,
  count,
  showHeader,
  collapsible,
  expanded,
  showMoreLabel,
  showLessLabel,
  onToggleExpand,
  children
}: {
  title: string
  count: number
  showHeader: boolean
  collapsible: boolean
  expanded: boolean
  showMoreLabel: string
  showLessLabel: string
  onToggleExpand?: () => void
  children: ReactNode
}) {
  return (
    <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, 'px-0')}>
      {showHeader && (
        <div className="mb-1 flex items-center justify-between gap-2">
          <div
            role="heading"
            aria-level={2}
            aria-label={title}
            className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground select-none">
            <span>{title}</span>
            <span className="text-foreground-tertiary tabular-nums">({count})</span>
          </div>
          {collapsible && expanded && onToggleExpand && (
            <Button
              variant="ghost"
              size="sm"
              className="-mr-2 h-6 gap-1 px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
              onClick={onToggleExpand}>
              <ChevronUp className="size-3.5" aria-hidden />
              <span>{showLessLabel}</span>
            </Button>
          )}
        </div>
      )}
      <div role="list" aria-label={title} className="[&>div:last-child_[role=separator]]:hidden">
        {children}
      </div>
      {collapsible && onToggleExpand && (
        <div className="pt-1">
          <Button
            variant="ghost"
            size="sm"
            className="-ml-2 h-7 gap-1 px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
            onClick={onToggleExpand}>
            {expanded ? (
              <>
                <ChevronUp className="size-3.5" aria-hidden />
                <span>{showLessLabel}</span>
              </>
            ) : (
              <>
                <ChevronDown className="size-3.5" aria-hidden />
                <span>{showMoreLabel}</span>
              </>
            )}
          </Button>
        </div>
      )}
    </SettingGroup>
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
  statusBadge,
  importing,
  disabled,
  importLabel,
  onImport
}: ScanCandidateRowProps) {
  return (
    <div role="listitem">
      <SettingRow className="flex-nowrap gap-4 py-1.5">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg border border-border-subtle bg-background-soft text-muted-foreground">
            {icon}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <SettingRowTitle className="truncate font-medium">{title}</SettingRowTitle>
              {metaBadge}
              <SourceToolBadges sources={sources} />
            </div>
            {description && <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">{description}</p>}
            {detailPath && (
              <p className="mt-0.5 truncate font-mono text-[11px] text-foreground-tertiary">{detailPath}</p>
            )}
            {warningNote && <p className="mt-0.5 text-xs text-warning">{warningNote}</p>}
          </div>
        </div>

        {statusBadge ? (
          <Badge
            variant="secondary"
            className="shrink-0 border-0 bg-secondary px-2 py-0.5 text-xs font-normal text-muted-foreground">
            {statusBadge}
          </Badge>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={importing || disabled}
            className="h-8 shrink-0 gap-1.5"
            onClick={onImport}>
            {importing ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
            ) : (
              <Import className="size-3.5" aria-hidden />
            )}
            <span>{importLabel}</span>
          </Button>
        )}
      </SettingRow>
      <SettingDivider className={settingsFlatDividerClassName} />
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

  const [activeTab, setActiveTab] = useState<ScanCategoryTab>('all')
  const [expandedSections, setExpandedSections] = useState<Record<'plugins' | 'skills' | 'mcp', boolean>>({
    plugins: false,
    skills: false,
    mcp: false
  })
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

  const totalCount = plugins.length + skills.length + mcpCandidates.length
  const showPlugins = (activeTab === 'all' || activeTab === 'plugins') && plugins.length > 0
  const showSkills = (activeTab === 'all' || activeTab === 'skills') && skills.length > 0
  const showMcp = (activeTab === 'all' || activeTab === 'mcp') && mcpCandidates.length > 0
  const visibleSectionCount = Number(showPlugins) + Number(showSkills) + Number(showMcp)
  const showSectionHeaders = activeTab === 'all' && visibleSectionCount > 1
  const toggleSection = (key: 'plugins' | 'skills' | 'mcp') =>
    setExpandedSections((prev) => ({ ...prev, [key]: !prev[key] }))
  const visiblePlugins =
    showSectionHeaders && !expandedSections.plugins ? plugins.slice(0, ALL_TAB_INITIAL_VISIBLE) : plugins
  const visibleSkills =
    showSectionHeaders && !expandedSections.skills ? skills.slice(0, ALL_TAB_INITIAL_VISIBLE) : skills
  const visibleMcp =
    showSectionHeaders && !expandedSections.mcp ? mcpCandidates.slice(0, ALL_TAB_INITIAL_VISIBLE) : mcpCandidates

  const activeTabLoading =
    activeTab === 'all'
      ? pluginsLoading || skillsLoading || mcpLoading
      : activeTab === 'plugins'
        ? pluginsLoading
        : activeTab === 'skills'
          ? skillsLoading
          : mcpLoading

  const visibleCount =
    activeTab === 'all'
      ? totalCount
      : activeTab === 'plugins'
        ? plugins.length
        : activeTab === 'skills'
          ? skills.length
          : mcpCandidates.length

  const isRefreshing = pluginsLoading || skillsLoading || mcpLoading
  const combinedErrors = [pluginsError, skillsError, mcpError].filter(Boolean)

  return (
    <SettingsContentColumn>
      <SettingsPageHeader
        title={t('extensions.sources.scan_local_button')}
        description={t('extensions.scan.description')}
        className="mb-5"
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

      <div className="px-4">
        <Tabs variant="line" value={activeTab} onValueChange={(value) => setActiveTab(value as ScanCategoryTab)}>
          <TabsList className="w-full border-b border-border-subtle">
            <TabsTrigger value="all" className="gap-1.5">
              <span>{t('common.all')}</span>
              <Badge variant="secondary" className={countBadgeClassName}>
                {totalCount}
              </Badge>
            </TabsTrigger>
            <TabsTrigger value="plugins" className="gap-1.5">
              <span>{t('settings.plugins.title')}</span>
              <Badge variant="secondary" className={countBadgeClassName}>
                {plugins.length}
              </Badge>
            </TabsTrigger>
            <TabsTrigger value="skills" className="gap-1.5">
              <span>{t('settings.skills.title')}</span>
              <Badge variant="secondary" className={countBadgeClassName}>
                {skills.length}
              </Badge>
            </TabsTrigger>
            <TabsTrigger value="mcp" className="gap-1.5">
              <span>{t('settings.mcp.shortTitle')}</span>
              <Badge variant="secondary" className={countBadgeClassName}>
                {mcpCandidates.length}
              </Badge>
            </TabsTrigger>
          </TabsList>

          <TabsContent
            value={activeTab}
            className={cn('flex flex-col', showSectionHeaders ? 'mt-4 gap-4' : 'mt-2 gap-6')}>
            {activeTabLoading && visibleCount === 0 ? (
              <div className="flex flex-col gap-3">
                <Skeleton className="h-14 w-full rounded-xl" />
                <Skeleton className="h-14 w-full rounded-xl" />
                <Skeleton className="h-14 w-full rounded-xl" />
              </div>
            ) : visibleCount === 0 ? (
              <EmptyState
                title={t(emptyTitleByTab[activeTab])}
                description={activeTab === 'all' ? t('extensions.scan.empty_description') : undefined}
                className="min-h-64"
              />
            ) : (
              <>
                {showPlugins && (
                  <ScanCategorySection
                    title={t('settings.plugins.title')}
                    count={plugins.length}
                    showHeader={showSectionHeaders}
                    collapsible={showSectionHeaders && plugins.length > ALL_TAB_INITIAL_VISIBLE}
                    expanded={expandedSections.plugins}
                    showMoreLabel={t('settings.plugins.showMore', { count: plugins.length - ALL_TAB_INITIAL_VISIBLE })}
                    showLessLabel={t('settings.plugins.showLess')}
                    onToggleExpand={() => toggleSection('plugins')}>
                    {visiblePlugins.map((plugin) => (
                      <ScanCandidateRow
                        key={plugin.id}
                        icon={<Puzzle className="size-4" aria-hidden />}
                        title={plugin.name}
                        metaBadge={
                          plugin.version && plugin.version !== '0.0.0' ? (
                            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                              {plugin.version}
                            </span>
                          ) : null
                        }
                        sources={plugin.placements.map((placement) => placement.sourceName)}
                        description={plugin.description}
                        detailPath={plugin.directoryPath}
                        statusBadge={plugin.status === 'installed' ? t('library.system_skill.imported') : null}
                        importing={importingPluginId === plugin.id}
                        disabled={importingPluginId !== null || pendingPluginReview !== null || confirmingPluginReview}
                        importLabel={t('library.system_skill.import')}
                        onImport={() => void handleImportPlugin(plugin)}
                      />
                    ))}
                  </ScanCategorySection>
                )}

                {showSkills && (
                  <ScanCategorySection
                    title={t('settings.skills.title')}
                    count={skills.length}
                    showHeader={showSectionHeaders}
                    collapsible={showSectionHeaders && skills.length > ALL_TAB_INITIAL_VISIBLE}
                    expanded={expandedSections.skills}
                    showMoreLabel={t('settings.plugins.showMore', { count: skills.length - ALL_TAB_INITIAL_VISIBLE })}
                    showLessLabel={t('settings.plugins.showLess')}
                    onToggleExpand={() => toggleSection('skills')}>
                    {visibleSkills.map((skill) => {
                      const statusLabel =
                        skill.status === 'conflict'
                          ? t('library.system_skill.conflict')
                          : skill.status !== 'available'
                            ? t('library.system_skill.imported')
                            : null
                      return (
                        <ScanCandidateRow
                          key={skill.id}
                          icon={<Sparkles className="size-4" aria-hidden />}
                          title={skill.name}
                          sources={skill.placements.map((placement) => placement.sourceName)}
                          description={skill.description}
                          detailPath={skill.directoryPath}
                          statusBadge={statusLabel}
                          importing={importingSkillIds.has(skill.id)}
                          importLabel={t('library.system_skill.import')}
                          onImport={() => void handleImportSkill(skill)}
                        />
                      )
                    })}
                  </ScanCategorySection>
                )}

                {showMcp && (
                  <ScanCategorySection
                    title={t('settings.mcp.shortTitle')}
                    count={mcpCandidates.length}
                    showHeader={showSectionHeaders}
                    collapsible={showSectionHeaders && mcpCandidates.length > ALL_TAB_INITIAL_VISIBLE}
                    expanded={expandedSections.mcp}
                    showMoreLabel={t('settings.plugins.showMore', {
                      count: mcpCandidates.length - ALL_TAB_INITIAL_VISIBLE
                    })}
                    showLessLabel={t('settings.plugins.showLess')}
                    onToggleExpand={() => toggleSection('mcp')}>
                    {visibleMcp.map((candidate) => (
                      <ScanCandidateRow
                        key={candidate.id}
                        icon={<Server className="size-4" aria-hidden />}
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
                        statusBadge={candidate.status === 'installed' ? t('library.system_skill.imported') : null}
                        importing={importingMcpIds.has(candidate.id)}
                        importLabel={t('library.system_skill.import')}
                        onImport={() => void handleImportMcp(candidate)}
                      />
                    ))}
                  </ScanCategorySection>
                )}
              </>
            )}
          </TabsContent>
        </Tabs>
      </div>

      <PluginInstallReviewDialog
        open={Boolean(pendingPluginReview)}
        preview={pendingPluginReview?.preview ?? null}
        confirming={confirmingPluginReview}
        onConfirm={() => void handleConfirmPluginReview()}
        onCancel={handleCancelPluginReview}
      />
    </SettingsContentColumn>
  )
}
