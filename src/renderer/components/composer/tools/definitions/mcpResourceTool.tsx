import { Loader2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef } from 'react'

import type { McpResource } from '@cherrystudio/protocol/domain/mcp'
import { loggerService } from '@logger'
import { ComposerPanelSymbol, prepareComposerQuickPanelSearch } from '@renderer/components/composer/quickPanel'
import type { ComposerToolLauncher } from '@renderer/components/composer/toolLauncher'
import { defineTool, type ToolRenderContext, TopicType } from '@renderer/components/composer/tools/types'
import { useComposerToolPanel } from '@renderer/components/composer/tools/useComposerToolPanel'
import { McpLogo } from '@renderer/components/icons/SvgIcon'
import type { QuickPanelCallBackOptions, QuickPanelListItem } from '@renderer/components/QuickPanel'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { isSupportedToolUse } from '@renderer/utils/assistant'
import {
  AGENT_RUNTIME_CAPABILITIES,
  resolveEffectiveLocalRuntimeCapabilities
} from '@shared/ai/agentRuntimeCapabilities'
import type { InputFor } from '@shared/ipc/types'

import { mcpResourceToComposerToken } from '../../variants/shared/composerTokens'
import { useComposerMcpCatalog } from './useComposerMcpCatalog'

export const MCP_RESOURCES_LAUNCHER_ID = 'mcp-resources'

/**
 * Above this, a picked resource becomes a chip pointing at `mcp_resource_read` instead of raw text —
 * the model reads it on demand rather than paying for it in every turn of the conversation.
 */
export const MCP_RESOURCE_INLINE_MAX_CHARS = 4000

const logger = loggerService.withContext('mcpResourceTool')
const listResources = (source: InputFor<'mcp.server.list_resources'>) =>
  ipcApi.request('mcp.server.list_resources', source)

type McpResourceToolContext = ToolRenderContext<readonly [], readonly ['onTextChange']>

const TEXT_LIKE_MIME_PATTERN = /^text\/|json|xml|yaml|markdown|csv|sql|html|javascript|typescript|x-sh/

/** A missing mimeType is treated as text: MCP servers routinely omit it for text resources. */
export function isTextLikeMcpResource(mimeType?: string): boolean {
  if (!mimeType) return true
  return TEXT_LIKE_MIME_PATTERN.test(mimeType)
}

export const McpResourceComposerRuntime = ({ context }: { context: McpResourceToolContext }) => {
  const { actions, launcher, model, scope, session, t } = context
  const { isOpen, isRootOpen, updateList } = useComposerToolPanel(ComposerPanelSymbol.McpResources)
  const { items: resources, owner } = useComposerMcpCatalog(context, isRootOpen || isOpen, listResources)
  // A pick fires an IPC read; the composer can unmount (or the user can pick again) before it lands,
  // and neither the insert nor the toast may run against a dead runtime.
  const isMountedRef = useRef(true)
  const selectionGenerationRef = useRef(0)
  const requestIdRef = useRef<string | undefined>(undefined)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      if (requestIdRef.current)
        void ipcApi
          .request('mcp.request.cancel', { requestId: requestIdRef.current })
          .catch((error) => logger.debug('MCP resource cancellation failed', { error }))
    }
  }, [])

  const insertReferenceToken = useCallback(
    (resource: McpResource, options?: QuickPanelCallBackOptions) => {
      const isSession = scope === TopicType.Session
      const canRead = isSession
        ? session?.agentType && AGENT_RUNTIME_CAPABILITIES[session.agentType].mcpResourceRead
        : isSupportedToolUse(model)
      if (!canRead) {
        toast.error(t('chat.input.mcp_resources.reader_unavailable'))
        return
      }
      const inputAdapter = options?.inputAdapter
      const token = mcpResourceToComposerToken(resource, {
        reader: isSession ? 'runtime' : 'mcp_resource_read'
      })
      if (inputAdapter?.insertToken) {
        inputAdapter.insertToken(token)
        inputAdapter.focus()
        return
      }
      // Composers without a token-capable adapter (plain textarea) still get the sentence.
      actions.onTextChange?.((prev) => `${prev}${token.promptText ?? ''}`)
    },
    [actions, model, scope, session?.agentType, t]
  )

  const insertText = useCallback(
    (text: string, options?: QuickPanelCallBackOptions) => {
      const inputAdapter = options?.inputAdapter
      if (inputAdapter) {
        inputAdapter.insertText(text)
        inputAdapter.focus()
        return
      }
      actions.onTextChange?.((prev) => `${prev}${text}`)
    },
    [actions]
  )

  const handleSelect = useCallback(
    async (resource: McpResource, options?: QuickPanelCallBackOptions) => {
      const generation = ++selectionGenerationRef.current
      if (requestIdRef.current)
        void ipcApi
          .request('mcp.request.cancel', { requestId: requestIdRef.current })
          .catch((error) => logger.debug('MCP resource cancellation failed', { error }))
      const requestId = crypto.randomUUID()
      requestIdRef.current = requestId
      const endPendingEdit = options?.inputAdapter?.beginPendingEdit?.()
      try {
        // A declared binary type cannot be inlined. Insert the deferred read immediately instead of
        // downloading the blob once for classification and again when the runtime reads it.
        if (!isTextLikeMcpResource(resource.mimeType)) return insertReferenceToken(resource, options)
        // Capped main-side: only the inline budget crosses IPC, plus the metadata needed to decide
        // between inlining and attaching a reference.
        const preview = await ipcApi.request('mcp.server.read_resource_preview', {
          requestId,
          topicId: session?.sessionId,
          ...(owner && { owner }),
          serverId: resource.serverId,
          uri: resource.uri,
          maxChars: MCP_RESOURCE_INLINE_MAX_CHARS
        })
        // The composer this pick targeted may be gone (topic switch, unmount) by now.
        if (!isMountedRef.current || generation !== selectionGenerationRef.current) return

        if (preview.text && preview.totalChars <= MCP_RESOURCE_INLINE_MAX_CHARS) {
          insertText(preview.text, options)
          return
        }
        insertReferenceToken(resource, options)
      } catch (error) {
        if (!isMountedRef.current || generation !== selectionGenerationRef.current) return
        logger.error('Failed to read MCP resource', error as Error, {
          serverId: resource.serverId,
          uri: resource.uri
        })
        toast.errorFromException(error, {
          category: 'mcp',
          mcpServer: { id: resource.serverId, name: resource.serverName },
          isCurrent: () => isMountedRef.current && generation === selectionGenerationRef.current
        })
      } finally {
        endPendingEdit?.()
        if (requestIdRef.current === requestId) requestIdRef.current = undefined
      }
    },
    [insertReferenceToken, insertText, session?.sessionId, owner]
  )

  const items = useMemo<QuickPanelListItem[]>(() => {
    if (!resources) {
      return [
        {
          id: 'mcp-resources:loading',
          label: t('common.loading'),
          icon: <Loader2 className="animate-spin" aria-hidden />,
          disabled: true
        }
      ]
    }

    if (resources.length === 0) {
      return [
        {
          id: 'mcp-resources:empty',
          label: t('chat.input.mcp_resources.empty'),
          icon: <McpLogo aria-hidden />,
          disabled: true
        }
      ]
    }

    return resources.map((resource) => {
      const isBinary = !isTextLikeMcpResource(resource.mimeType)
      return {
        id: `mcp-resource:${resource.serverId}:${resource.uri}`,
        label: resource.name || resource.uri,
        description: resource.description || (isBinary ? resource.mimeType : undefined) || resource.uri,
        filterText: [resource.name, resource.uri, resource.description, resource.serverName].filter(Boolean).join(' '),
        icon: <McpLogo aria-hidden />,
        suffix: resource.serverName,
        action: (options: QuickPanelCallBackOptions) => void handleSelect(resource, options)
      }
    })
  }, [handleSelect, resources, t])

  const isCatalogLoading = resources === undefined
  const resourceLauncher = useMemo<ComposerToolLauncher>(
    () => ({
      id: MCP_RESOURCES_LAUNCHER_ID,
      kind: 'panel',
      sources: ['root-panel'],
      order: 52,
      label: t('chat.input.mcp_resources.title'),
      description: t('chat.input.mcp_resources.description'),
      icon: <McpLogo aria-hidden />,
      rootSearchItems: items,
      rootSearchLoading: isCatalogLoading,
      action: ({ inputAdapter, parentPanel, queryAnchor, quickPanel, triggerInfo }) => {
        quickPanel.open({
          title: t('chat.input.mcp_resources.title'),
          list: items,
          isLoading: isCatalogLoading,
          symbol: ComposerPanelSymbol.McpResources,
          parentPanel,
          ...prepareComposerQuickPanelSearch({ inputAdapter, queryAnchor, triggerInfo })
        })
      }
    }),
    [isCatalogLoading, items, t]
  )

  useEffect(() => launcher.registerLaunchers([resourceLauncher]), [launcher, resourceLauncher])

  useEffect(() => {
    if (!isOpen) return
    if (isCatalogLoading) updateList(items, { isLoading: true })
    else updateList(items)
  }, [isCatalogLoading, isOpen, items, updateList])

  return null
}

/**
 * MCP Resource Tool
 *
 * Root-panel entry listing the resources published by the conversation's MCP servers. Small text
 * resources are inlined. Larger and binary resources require a reader in the current runtime.
 */
const mcpResourceTool = defineTool({
  key: 'mcp_resources',
  label: (t) => t('chat.input.mcp_resources.title'),
  visibleInScopes: [TopicType.Chat, TopicType.Session],
  condition: ({ session }) =>
    !session?.agentType ||
    (AGENT_RUNTIME_CAPABILITIES[session.agentType].mcp &&
      (session.agentType !== 'local' ||
        resolveEffectiveLocalRuntimeCapabilities(session.localPermission).supportsSessionMcp)),

  dependencies: {
    actions: ['onTextChange'] as const
  },

  composer: {
    runtime: ({ context }) => <McpResourceComposerRuntime context={context} />
  }
})

export default mcpResourceTool
