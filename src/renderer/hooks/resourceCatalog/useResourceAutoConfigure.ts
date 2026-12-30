import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { useBuiltinMcpCatalog } from '@renderer/hooks/useBuiltinMcpCatalog'
import { useKnowledgeBases } from '@renderer/hooks/useKnowledgeBase'
import { useInstalledSkills } from '@renderer/hooks/useSkills'
import { getBuiltInMcpServerDescriptionLabelKey } from '@renderer/i18n/label'
import { fetchGenerate } from '@renderer/utils/aiGeneration'
import {
  type AutoConfigCatalogs,
  type AutoConfigDraft,
  type AutoConfigKind,
  buildAutoConfigInput,
  getFeaturedMcpName,
  parseAutoConfigDraft,
  readAutoConfigProgress,
  RESOURCE_AUTO_CONFIG_SYSTEM_PROMPT,
  toFeaturedMcpId
} from '@renderer/utils/resourceCatalog'
import { resolveEffectiveLocalRuntimeCapabilities } from '@shared/ai/agentRuntimeCapabilities'
import type { LocalAgentBrowserControlMode } from '@shared/ai/localAgent'
import type { AgentType } from '@shared/data/types/agent'
import { canSelectMcpServer } from '@shared/utils/mcp'

/** What a streaming auto create has produced so far, named for display. */
export type AutoConfigProgressView = {
  prompt: string
  promptDone: boolean
  /** MCP servers and the permission mode (Agent) or web search (Assistant) picked so far. */
  tools: { done: boolean; picks: string[] }
  /** Agent only. */
  skills: { done: boolean; picks: string[] }
}

const EMPTY_CATALOGS: AutoConfigCatalogs = {
  skills: [],
  knowledgeBases: [],
  mcpServers: []
}

/**
 * Runs the creator skill against what the user actually has installed, plus the featured MCP
 * servers that need no configuration. Generation uses the default model (as prompt polishing
 * does); agent-only models may not serve one-shot text.
 */
export function useResourceAutoConfigure(kind: AutoConfigKind) {
  const { t } = useTranslation()
  const { skills, loading: skillsLoading } = useInstalledSkills(undefined, { enabled: kind === 'agent' })
  const { bases, isLoading: basesLoading } = useKnowledgeBases()
  const mcpCatalog = useBuiltinMcpCatalog()
  const { mcpServers, featured, isLoading: mcpLoading } = mcpCatalog

  const installedMcpCatalog = useMemo(
    () =>
      mcpServers
        .filter((server) => server.isActive && canSelectMcpServer(server, 'auto'))
        .map(({ id, name, description }) => ({ id, name, description })),
    [mcpServers]
  )

  const catalogs = useMemo<AutoConfigCatalogs>(
    () => ({
      skills: skills
        .filter((skill) => skill.source !== 'builtin' && skill.isGlobalEnabled)
        .map(({ id, name, description }) => ({ id, name, description })),
      knowledgeBases: bases.map(({ id, name }) => ({ id, name })),
      mcpServers: [
        ...installedMcpCatalog,
        ...featured.map((preset) => ({
          id: toFeaturedMcpId(preset.name),
          name: preset.name,
          description: t(getBuiltInMcpServerDescriptionLabelKey(preset.name))
        }))
      ]
    }),
    [bases, featured, installedMcpCatalog, skills, t]
  )

  const localSkills = useMemo(
    () =>
      skills.filter(
        (skill) =>
          skill.source !== 'builtin' &&
          skill.isGlobalEnabled &&
          (skill.folderName ?? '').toLowerCase() !== 'cherry-computer'
      ),
    [skills]
  )

  const generate = useCallback(
    async ({
      signal,
      ...request
    }: {
      agentType: AgentType
      localRuntime?: { presetId?: string; browserControl?: LocalAgentBrowserControlMode } | null
      purpose: string
      name: string
      signal: AbortSignal
      onProgress?: (progress: AutoConfigProgressView) => void
    }): Promise<AutoConfigDraft | null> => {
      const { onProgress, ...input } = request
      const isLocal = kind === 'agent' && input.agentType === 'local'
      const localCaps =
        isLocal && input.localRuntime != null ? resolveEffectiveLocalRuntimeCapabilities(input.localRuntime) : undefined
      const requestCatalogs: AutoConfigCatalogs = !isLocal
        ? catalogs
        : localCaps && !localCaps.supportsSessionMcp
          ? EMPTY_CATALOGS
          : {
              skills: localSkills
                .filter(
                  (skill) =>
                    (localCaps?.supportsBrowserMcp ?? true) ||
                    (skill.folderName ?? '').toLowerCase() !== 'cherry-browser'
                )
                .map(({ id, name, description }) => ({ id, name, description })),
              knowledgeBases: catalogs.knowledgeBases,
              mcpServers: installedMcpCatalog
            }
      const nameOf = (items: { id: string; name: string }[], ids: string[]) =>
        ids.flatMap((id) => items.find((item) => item.id === id)?.name ?? [])
      let streamed = ''
      const text = await fetchGenerate({
        prompt: RESOURCE_AUTO_CONFIG_SYSTEM_PROMPT,
        content: buildAutoConfigInput({
          kind,
          agentType: input.agentType,
          catalogs: requestCatalogs,
          purpose: input.purpose,
          name: input.name
        }),
        throwOnError: true,
        signal,
        utilityTask: true,
        onTextDelta: onProgress
          ? (delta) => {
              streamed += delta
              const { prompt, promptDone, tools, skills } = readAutoConfigProgress(streamed, kind)
              onProgress({
                prompt,
                promptDone,
                tools: {
                  done: tools.done,
                  picks: [
                    ...nameOf(requestCatalogs.mcpServers, tools.mcpServerIds),
                    ...(tools.enableWebSearch ? [t('library.config.dialogs.create.result.web_search')] : [])
                  ]
                },
                skills: { done: skills.done, picks: nameOf(requestCatalogs.skills, skills.skillIds) }
              })
            }
          : undefined
      })
      return parseAutoConfigDraft(text, { kind, catalogs: requestCatalogs })
    },
    [catalogs, installedMcpCatalog, kind, localSkills, t]
  )

  /** Installs the featured servers among `ids` and returns the IDs with their real server IDs; throws on a failed install. */
  const installFeaturedMcpServers = async (ids: string[]): Promise<string[]> => {
    const resolved: string[] = []
    for (const id of ids) {
      const name = getFeaturedMcpName(id)
      const preset = name ? mcpCatalog.presets.find((item) => item.name === name) : undefined
      resolved.push(preset ? (await mcpCatalog.installFeatured(preset)).id : id)
    }
    return resolved
  }

  return { ready: !skillsLoading && !basesLoading && !mcpLoading, generate, installFeaturedMcpServers }
}
