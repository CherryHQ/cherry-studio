import type { TFunction } from 'i18next'
import { Check, Globe2, Loader2, Settings2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { loggerService } from '@logger'
import { ComposerPanelSymbol, prepareComposerQuickPanelSearch } from '@renderer/components/composer/quickPanel'
import type { ComposerToolFooterAction, ComposerToolLauncher } from '@renderer/components/composer/toolLauncher'
import { isMcpToolbarActive } from '@renderer/components/composer/tools/definitions/mcpToolbarState'
import { defineTool, type ToolRenderContext, TopicType } from '@renderer/components/composer/tools/types'
import { useComposerToolPanel } from '@renderer/components/composer/tools/useComposerToolPanel'
import { McpLogo } from '@renderer/components/icons/SvgIcon'
import type { QuickPanelListItem } from '@renderer/components/QuickPanel'
import { openResourceEditDialog } from '@renderer/components/resourceCatalog/dialogs/ResourceEditDialogEventHost'
import { useAgent } from '@renderer/hooks/agent/useAgent'
import { useAgentMutationsById } from '@renderer/hooks/resourceCatalog'
import { useMcpRuntimeStatusMap } from '@renderer/hooks/useMcpRuntimeStatus'
import { useMcpServers } from '@renderer/hooks/useMcpServer'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import type { ResourceEditDialogTarget } from '@renderer/types/resourceCatalog'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import {
  AGENT_RUNTIME_CAPABILITIES,
  resolveEffectiveLocalRuntimeCapabilities
} from '@shared/ai/agentRuntimeCapabilities'
import type { McpRuntimeStatus } from '@shared/data/cache/cacheValueTypes'
import type { McpServer } from '@shared/data/types/mcpServer'

export const MCP_STATUS_LAUNCHER_ID = 'mcp-status'

const logger = loggerService.withContext('mcpStatusTool')

type McpStatusToolContext = ToolRenderContext<readonly [], readonly []>
type McpStatusAgent = { mcps?: string[] } | undefined
const MCP_RUNTIME_STATUS_LABEL_KEYS: Record<McpRuntimeStatus['state'], string> = {
  ready: 'common.enabled',
  connected: 'settings.mcp.runtimeStatus.connected',
  connecting: 'settings.mcp.runtimeStatus.connecting',
  disabled: 'settings.mcp.runtimeStatus.disabled',
  error: 'settings.mcp.runtimeStatus.error'
}

interface BuildMcpStatusItemsOptions {
  agent?: McpStatusAgent
  canEditBindings?: boolean
  mcpServers: readonly McpServer[]
  mcpStatuses: Record<string, McpRuntimeStatus | undefined>
  onToggleBinding?: (id: string, enabled: boolean) => void
  pendingServerId?: string | null
  scope: TopicType.Session
  t: TFunction
}

interface UpdateMcpBindingOptions {
  agent?: McpStatusAgent
  enabled: boolean
  scope: TopicType.Session
  serverId: string
  updateAgent: (patch: { mcps: string[] }) => Promise<unknown>
}

function getMcpStatusLabel(t: TFunction, state: McpRuntimeStatus['state']) {
  return t(MCP_RUNTIME_STATUS_LABEL_KEYS[state], state)
}

function createEmptyMcpStatusItem(label: string): QuickPanelListItem {
  return {
    id: 'mcp-status-empty',
    label,
    icon: <McpLogo aria-hidden />,
    disabled: true
  }
}

function createMcpStatusItem(
  server: McpServer,
  status: McpRuntimeStatus | undefined,
  t: TFunction
): QuickPanelListItem {
  const state = server?.isActive ? (status?.state ?? 'connecting') : 'disabled'
  const description = getMcpStatusLabel(t, state)

  return {
    id: `mcp-status:${server.id}`,
    label: server.name,
    description,
    filterText: [server.name, server.description, description].filter(Boolean).join(' '),
    icon: <McpLogo aria-hidden />
  }
}

function buildBindingServerItems(
  servers: readonly McpServer[],
  boundIds: ReadonlySet<string>,
  mcpStatuses: Record<string, McpRuntimeStatus | undefined>,
  t: TFunction,
  options: Pick<BuildMcpStatusItemsOptions, 'canEditBindings' | 'onToggleBinding' | 'pendingServerId'>
) {
  return servers.map((server) => {
    const item = createMcpStatusItem(server, mcpStatuses[server.id], t)
    const isBound = boundIds.has(server.id)
    const isSaving = options.pendingServerId === server.id
    const hasPendingSave = options.pendingServerId != null
    const canToggle = Boolean(
      options.canEditBindings && options.onToggleBinding && !hasPendingSave && (server.isActive || isBound)
    )
    const handleToggle = (enabled: boolean) => {
      if (!canToggle) return
      options.onToggleBinding?.(server.id, enabled)
    }

    return {
      ...item,
      action: canToggle ? () => handleToggle(!isBound) : undefined,
      disabled: !canToggle,
      isSelected: isBound,
      keepOpenOnAction: true,
      suffix: isSaving ? (
        <span role="status" aria-label={t('common.loading', 'Loading...')}>
          <Loader2 className="animate-spin" aria-hidden />
        </span>
      ) : isBound ? (
        <>
          <span className="sr-only">{t('common.selected', 'Selected')}</span>
          <Check aria-hidden />
        </>
      ) : undefined
    } satisfies QuickPanelListItem
  })
}

function nextBindingIds(ids: readonly string[], serverId: string, enabled: boolean) {
  return enabled ? Array.from(new Set([...ids, serverId])) : ids.filter((id) => id !== serverId)
}

export async function updateMcpBinding({
  agent,
  enabled,
  scope,
  serverId,
  updateAgent
}: UpdateMcpBindingOptions): Promise<boolean> {
  if (scope !== TopicType.Session || !agent) return false
  await updateAgent({ mcps: nextBindingIds(agent.mcps ?? [], serverId, enabled) })
  return true
}

export function buildMcpStatusItems({
  agent,
  canEditBindings,
  mcpServers,
  mcpStatuses,
  onToggleBinding,
  pendingServerId,
  scope,
  t
}: BuildMcpStatusItemsOptions): QuickPanelListItem[] {
  if (scope !== TopicType.Session || mcpServers.length === 0) {
    return [createEmptyMcpStatusItem(t('settings.quickPanel.mcp.agentEmpty', 'No MCP servers configured'))]
  }
  return buildBindingServerItems(mcpServers, new Set(agent?.mcps ?? []), mcpStatuses, t, {
    canEditBindings,
    onToggleBinding,
    pendingServerId
  })
}

export function resolveMcpConfigTarget(options: {
  scope: TopicType.Session
  agentId?: string
}): ResourceEditDialogTarget | null {
  if (options.scope !== TopicType.Session || !options.agentId) return null
  return { kind: 'agent', id: options.agentId, initialTab: 'tools.mcp' }
}

export function buildMcpConfigFooterItem(
  target: ResourceEditDialogTarget | null,
  t: TFunction
): ComposerToolFooterAction | null {
  if (!target) return null
  const ariaLabel = t('settings.quickPanel.mcp.manageCurrentAgent')
  return {
    id: 'mcp-status:open-config',
    hideWhenSearching: true,
    panelSymbol: ComposerPanelSymbol.McpStatus,
    order: 10,
    label: t('settings.quickPanel.scope.currentAgent'),
    ariaLabel,
    tooltip: ariaLabel,
    icon: <Settings2 />,
    action: () => openResourceEditDialog(target)
  }
}

export function buildMcpGlobalConfigFooterItem(t: TFunction): ComposerToolFooterAction {
  const ariaLabel = t('settings.quickPanel.mcp.manageGlobal')
  return {
    id: 'mcp-status:open-global-config',
    hideWhenSearching: true,
    panelSymbol: ComposerPanelSymbol.McpStatus,
    order: 20,
    label: t('settings.quickPanel.scope.global'),
    ariaLabel,
    tooltip: ariaLabel,
    icon: <Globe2 />,
    action: () => openRoute('/app/marketplace/mcp')
  }
}

export function createMcpStatusLauncher(
  items: QuickPanelListItem[],
  t: TFunction,
  editable = false,
  onOpen?: () => void,
  active = false
): ComposerToolLauncher {
  return {
    id: MCP_STATUS_LAUNCHER_ID,
    kind: 'panel',
    sources: ['root-panel'],
    order: 50,
    label: 'MCP',
    active,
    // The panel stays reachable even when MCP is disabled — it surfaces the disabled state alongside
    // the "Configure MCP servers" footer, which is exactly the moment the user needs to open config.
    description: t('settings.quickPanel.mcp.description', 'View configured MCP server status'),
    icon: <McpLogo aria-hidden />,
    action: ({ inputAdapter, parentPanel, queryAnchor, quickPanel, triggerInfo }) => {
      onOpen?.()
      quickPanel.open({
        title: 'MCP',
        footerTitle: editable ? undefined : t('settings.mcp.shortTitle'),
        list: items,
        symbol: ComposerPanelSymbol.McpStatus,
        parentPanel,
        ...prepareComposerQuickPanelSearch({ inputAdapter, queryAnchor, triggerInfo }),
        // A toolbar filter can be the start of a draft. Only consume an explicit input command.
        consumeQueryOnDismiss: triggerInfo?.type === 'input',
        readOnly: !editable
      })
    }
  }
}

export const McpStatusComposerRuntime = ({ context }: { context: McpStatusToolContext }) => {
  const { launcher, scope, session, t } = context
  const { isOpen, updateList } = useComposerToolPanel(ComposerPanelSymbol.McpStatus)
  const [dataRequested, setDataRequested] = useState(false)
  const { mcpServers, isLoading: isMcpServersLoading } = useMcpServers(undefined, { enabled: dataRequested })
  const mcpStatuses = useMcpRuntimeStatusMap(mcpServers)
  const { agent } = useAgent(scope === TopicType.Session ? (session?.agentId ?? null) : null)
  const { updateAgent } = useAgentMutationsById(session?.agentId ?? '')
  const [pendingServerId, setPendingServerId] = useState<string | null>(null)
  const bindingMutationInFlightRef = useRef(false)
  const bindingPanelEditable = scope === TopicType.Session
  const canEditBindings = scope === TopicType.Session && Boolean(session?.agentId && agent)

  const handleToggleBinding = useCallback(
    async (serverId: string, enabled: boolean) => {
      if (bindingMutationInFlightRef.current || scope !== TopicType.Session) return

      bindingMutationInFlightRef.current = true
      setPendingServerId(serverId)
      try {
        await updateMcpBinding({
          agent,
          enabled,
          scope: TopicType.Session,
          serverId,
          updateAgent
        })
      } catch (error) {
        logger.error('Failed to update MCP binding from the composer', error as Error, { scope, serverId })
        toast.error(formatErrorMessageWithPrefix(error, t('common.save_failed')))
      } finally {
        bindingMutationInFlightRef.current = false
        setPendingServerId(null)
      }
    },
    [agent, scope, t, updateAgent]
  )

  const configTarget = useMemo<ResourceEditDialogTarget | null>(
    () =>
      scope === TopicType.Session
        ? resolveMcpConfigTarget({ scope: TopicType.Session, agentId: session?.agentId })
        : null,
    [scope, session?.agentId]
  )

  const items = useMemo(() => {
    if (dataRequested && isMcpServersLoading && mcpServers.length === 0) {
      return [
        {
          id: 'mcp-status-loading',
          label: t('common.loading', 'Loading...'),
          icon: <Loader2 className="animate-spin" aria-hidden />,
          disabled: true
        }
      ]
    }
    return buildMcpStatusItems({
      agent,
      canEditBindings,
      mcpServers,
      mcpStatuses,
      onToggleBinding: bindingPanelEditable ? handleToggleBinding : undefined,
      pendingServerId,
      scope: TopicType.Session,
      t
    })
  }, [
    agent,
    bindingPanelEditable,
    canEditBindings,
    dataRequested,
    handleToggleBinding,
    isMcpServersLoading,
    mcpServers,
    mcpStatuses,
    pendingServerId,
    t
  ])

  const footerActions = useMemo(() => {
    const currentAction = buildMcpConfigFooterItem(configTarget, t)
    return currentAction ? [currentAction, buildMcpGlobalConfigFooterItem(t)] : [buildMcpGlobalConfigFooterItem(t)]
  }, [configTarget, t])

  const toolbarActive = useMemo(() => isMcpToolbarActive({ scope: TopicType.Session, agent }), [agent])

  const mcpStatusLauncher = useMemo(
    () => createMcpStatusLauncher(items, t, bindingPanelEditable, () => setDataRequested(true), toolbarActive),
    [bindingPanelEditable, items, t, toolbarActive]
  )

  useEffect(
    () => launcher.registerLaunchers([mcpStatusLauncher], footerActions),
    [footerActions, launcher, mcpStatusLauncher]
  )

  useEffect(() => {
    if (isOpen) updateList(items)
  }, [isOpen, items, updateList])

  return null
}

const mcpStatusTool = defineTool({
  key: 'mcp_status',
  label: 'MCP',
  visibleInScopes: [TopicType.Chat, TopicType.Session],
  condition: ({ session }) =>
    !session?.agentType ||
    (AGENT_RUNTIME_CAPABILITIES[session.agentType].mcp &&
      (session.agentType !== 'local' ||
        resolveEffectiveLocalRuntimeCapabilities(session.localPermission).supportsSessionMcp)),
  composer: {
    runtime: ({ context }) => <McpStatusComposerRuntime context={context} />
  }
})

export default mcpStatusTool
