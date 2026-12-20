import { Loader2 } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { loggerService } from '@logger'
import { ComposerPanelSymbol, prepareComposerQuickPanelSearch } from '@renderer/components/composer/quickPanel'
import type { ComposerToolLauncher } from '@renderer/components/composer/toolLauncher'
import { defineTool, type ToolRenderContext, TopicType } from '@renderer/components/composer/tools/types'
import { useComposerToolPanel } from '@renderer/components/composer/tools/useComposerToolPanel'
import { McpLogo } from '@renderer/components/icons/SvgIcon'
import type { QuickPanelCallBackOptions, QuickPanelListItem } from '@renderer/components/QuickPanel'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { McpPrompt } from '@shared/types/mcp'

import { collectMcpPromptArgs, McpPromptArgumentDialog, mcpPromptNeedsArgumentForm } from './mcpPromptArgumentDialog'
import { useComposerMcpCatalog } from './useComposerMcpCatalog'

export const MCP_PROMPTS_LAUNCHER_ID = 'mcp-prompts'

const logger = loggerService.withContext('mcpPromptTool')
const listPrompts = (serverId: string) => ipcApi.request('mcp.server.list_prompts', { serverId })

type McpPromptToolContext = ToolRenderContext<readonly [], readonly ['onTextChange']>

export function restoreMcpPromptConsumedQuery(options?: QuickPanelCallBackOptions): boolean {
  const inputAdapter = options?.inputAdapter
  const triggerInfo = options?.context.triggerInfo
  if (!inputAdapter || triggerInfo?.type !== 'input') return false

  const trigger = triggerInfo.originalText?.slice(0, 1) ?? ''
  inputAdapter.insertText(`${trigger}${options.searchText ?? ''}`, { tokenizeVariables: false })
  inputAdapter.focus()
  return true
}

/** Text parts of a `prompts/get` result, in order. Image / resource parts have no composer form. */
export function flattenMcpPromptMessages(result: unknown): string {
  const messages = (result as { messages?: Array<{ content?: { type?: string; text?: string } }> })?.messages
  if (!Array.isArray(messages)) return ''
  return messages
    .map((message) => (message?.content?.type === 'text' ? (message.content.text ?? '') : ''))
    .filter(Boolean)
    .join('\n\n')
}

const McpPromptComposerRuntime = ({ context }: { context: McpPromptToolContext }) => {
  const { actions, launcher, session, t, topicId } = context
  const interactionTopicId = topicId ?? (session?.sessionId ? buildAgentSessionTopicId(session.sessionId) : undefined)
  const { isOpen, isRootOpen, updateList } = useComposerToolPanel(ComposerPanelSymbol.McpPrompts)
  const prompts = useComposerMcpCatalog(context, isRootOpen || isOpen, listPrompts)
  const [pendingPrompt, setPendingPrompt] = useState<{
    prompt: McpPrompt
    options?: QuickPanelCallBackOptions
  } | null>(null)
  const [argValues, setArgValues] = useState<Record<string, string>>({})
  const [isSubmittingArgs, setIsSubmittingArgs] = useState(false)
  // A pick fires an IPC round trip; the composer can unmount (or the user can pick again) before it
  // lands, and neither the insert nor the toast may run against a dead runtime.
  const isMountedRef = useRef(true)
  const selectionGenerationRef = useRef(0)
  const requestIdRef = useRef<string | undefined>(undefined)

  const [activeInteractionId, setActiveInteractionId] = useState<string | null>(null)
  useIpcOn('mcp.interaction.requested', ({ sourceRequestId, requestId }) => {
    if (sourceRequestId && sourceRequestId === requestIdRef.current) setActiveInteractionId(requestId)
  })
  useIpcOn('mcp.interaction.ended', ({ requestId }) => {
    setActiveInteractionId((current) => (current === requestId ? null : current))
  })

  useLayoutEffect(() => {
    isMountedRef.current = true
    selectionGenerationRef.current++
    setPendingPrompt(null)
    setArgValues({})
    setIsSubmittingArgs(false)
    setActiveInteractionId(null)
    return () => {
      isMountedRef.current = false
      if (requestIdRef.current)
        void ipcApi
          .request('mcp.request.cancel', { requestId: requestIdRef.current })
          .catch((error) => logger.debug('MCP prompt cancellation failed', { error }))
      requestIdRef.current = undefined
    }
  }, [interactionTopicId])

  const insertPromptText = useCallback(
    (text: string, options?: QuickPanelCallBackOptions) => {
      const inputAdapter = options?.inputAdapter
      if (inputAdapter) {
        inputAdapter.insertText(text, { tokenizeVariables: false })
        inputAdapter.focus()
        return
      }
      actions.onTextChange?.((prev) => `${prev}${text}`)
    },
    [actions]
  )

  const fetchAndInsert = useCallback(
    async (prompt: McpPrompt, args: Record<string, string> | undefined, options?: QuickPanelCallBackOptions) => {
      const generation = ++selectionGenerationRef.current
      if (requestIdRef.current)
        void ipcApi
          .request('mcp.request.cancel', { requestId: requestIdRef.current })
          .catch((error) => logger.debug('MCP prompt cancellation failed', { error }))
      const requestId = crypto.randomUUID()
      requestIdRef.current = requestId
      setActiveInteractionId(null)
      try {
        const result = await ipcApi.request('mcp.server.get_prompt', {
          requestId,
          topicId: interactionTopicId,
          serverId: prompt.serverId,
          name: prompt.name,
          args
        })
        // The composer this insertion targeted may be gone (topic switch, unmount) by now.
        if (!isMountedRef.current || generation !== selectionGenerationRef.current) return
        const text = flattenMcpPromptMessages(result)
        if (!text) {
          toast.error(t('chat.input.mcp_prompts.empty'))
          return
        }
        // The server already substituted collected arguments. Keep any leftover `${...}` as text.
        insertPromptText(text, options)
        setPendingPrompt(null)
        setArgValues({})
      } catch (error) {
        if (!isMountedRef.current || generation !== selectionGenerationRef.current) return
        logger.error('Failed to get MCP prompt', error as Error, { serverId: prompt.serverId, name: prompt.name })
        toast.errorFromException(error, {
          category: 'mcp',
          mcpServer: { id: prompt.serverId, name: prompt.serverName },
          isCurrent: () => isMountedRef.current && generation === selectionGenerationRef.current
        })
      } finally {
        if (requestIdRef.current === requestId) {
          requestIdRef.current = undefined
          setActiveInteractionId(null)
          setIsSubmittingArgs(false)
        }
      }
    },
    [insertPromptText, t, interactionTopicId]
  )

  const handleSelect = useCallback(
    async (prompt: McpPrompt, options?: QuickPanelCallBackOptions) => {
      if (mcpPromptNeedsArgumentForm(prompt)) {
        setPendingPrompt({ prompt, options })
        setArgValues(Object.fromEntries((prompt.arguments ?? []).map((argument) => [argument.name, ''])))
        return
      }
      await fetchAndInsert(prompt, undefined, options)
    },
    [fetchAndInsert]
  )

  const handleArgumentSubmit = useCallback(async () => {
    if (!pendingPrompt) return
    const args = collectMcpPromptArgs(pendingPrompt.prompt, argValues)
    setIsSubmittingArgs(true)
    await fetchAndInsert(pendingPrompt.prompt, args, pendingPrompt.options)
  }, [argValues, fetchAndInsert, pendingPrompt])

  const items = useMemo<QuickPanelListItem[]>(() => {
    if (!prompts) {
      return [
        {
          id: 'mcp-prompts:loading',
          label: t('common.loading'),
          icon: <Loader2 className="animate-spin" aria-hidden />,
          disabled: true
        }
      ]
    }

    if (prompts.length === 0) {
      return [
        {
          id: 'mcp-prompts:empty',
          label: t('chat.input.mcp_prompts.empty'),
          icon: <McpLogo aria-hidden />,
          disabled: true
        }
      ]
    }

    return prompts.map((prompt) => ({
      id: `mcp-prompt:${prompt.serverId}:${prompt.name}`,
      label: prompt.name,
      description: prompt.description || prompt.serverName,
      filterText: [prompt.name, prompt.description, prompt.serverName].filter(Boolean).join(' '),
      icon: <McpLogo aria-hidden />,
      suffix: prompt.serverName,
      action: (options: QuickPanelCallBackOptions) => void handleSelect(prompt, options)
    }))
  }, [handleSelect, prompts, t])

  const isCatalogLoading = prompts === undefined
  const promptLauncher = useMemo<ComposerToolLauncher>(
    () => ({
      id: MCP_PROMPTS_LAUNCHER_ID,
      kind: 'panel',
      sources: ['root-panel'],
      order: 51,
      label: t('chat.input.mcp_prompts.title'),
      description: t('chat.input.mcp_prompts.description'),
      icon: <McpLogo aria-hidden />,
      rootSearchItems: items,
      rootSearchLoading: isCatalogLoading,
      action: ({ inputAdapter, parentPanel, queryAnchor, quickPanel, triggerInfo }) => {
        quickPanel.open({
          title: t('chat.input.mcp_prompts.title'),
          list: items,
          isLoading: isCatalogLoading,
          symbol: ComposerPanelSymbol.McpPrompts,
          parentPanel,
          ...prepareComposerQuickPanelSearch({ inputAdapter, queryAnchor, triggerInfo })
        })
      }
    }),
    [isCatalogLoading, items, t]
  )

  useEffect(() => launcher.registerLaunchers([promptLauncher]), [launcher, promptLauncher])

  useEffect(() => {
    if (!isOpen) return
    if (isCatalogLoading) updateList(items, { isLoading: true })
    else updateList(items)
  }, [isCatalogLoading, isOpen, items, updateList])

  return (
    <McpPromptArgumentDialog
      open={pendingPrompt !== null && activeInteractionId === null}
      prompt={pendingPrompt?.prompt ?? null}
      values={argValues}
      submitting={isSubmittingArgs}
      onValuesChange={(name, value) => setArgValues((current) => ({ ...current, [name]: value }))}
      onOpenChange={(open) => {
        if (open || isSubmittingArgs) return
        restoreMcpPromptConsumedQuery(pendingPrompt?.options)
        setPendingPrompt(null)
        setArgValues({})
      }}
      onSubmit={() => void handleArgumentSubmit()}
    />
  )
}

/**
 * MCP Prompt Tool
 *
 * Root-panel entry listing the prompts published by the conversation's MCP servers. Picking one
 * with arguments opens a form, then `prompts/get` runs with the collected values and the rendered
 * text is inserted. Prompts without arguments call `prompts/get` immediately.
 */
const mcpPromptTool = defineTool({
  key: 'mcp_prompts',
  label: (t) => t('chat.input.mcp_prompts.title'),
  visibleInScopes: [TopicType.Chat, TopicType.Session],
  condition: ({ session }) => !session?.agentType || AGENT_RUNTIME_CAPABILITIES[session.agentType].mcp,

  dependencies: {
    actions: ['onTextChange'] as const
  },

  composer: {
    runtime: ({ context }) => <McpPromptComposerRuntime context={context} />
  }
})

export default mcpPromptTool
