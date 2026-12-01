import { useCallback, useMemo, useRef } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import type {
  CliProviderConfig,
  CodeCliConfigs,
  CodeCliId,
  CodeCliToolState
} from '@shared/data/preference/preferenceTypes'
import { CodeCli } from '@shared/types/codeCli'
import { Sequencer } from '@shared/utils/async'

const logger = loggerService.withContext('useCodeCli')

const PREFERENCE_KEY = 'feature.code_cli.configs'
const DEFAULT_TOOL = CodeCli.CLAUDE_CODE

const EMPTY_TOOL_STATE: CodeCliToolState = { providers: {}, current: null }

function getToolState(toolId: CodeCliId, configs: CodeCliConfigs): CodeCliToolState {
  const state = configs[toolId] ?? EMPTY_TOOL_STATE

  // Dev profiles written before `modelId: UniqueModelId | null` may hold the
  // legacy '' sentinel; normalize on read (this is the preference's only read
  // choke point) so the next write self-heals. No migration needed.
  const legacyIds = Object.keys(state.providers).filter((id) => {
    // Stored preferences may still contain the empty-string sentinel that predates branded model IDs.
    const stored: { modelId: string | null } = state.providers[id]

    return stored.modelId === ''
  })

  if (legacyIds.length === 0) return state
  const providers = { ...state.providers }

  for (const id of legacyIds) {
    providers[id] = { ...providers[id], modelId: null }
  }

  return { ...state, providers }
}

export const useCodeCli = (selectedCliTool: CodeCli = DEFAULT_TOOL) => {
  const [configs, setConfigs] = usePreference(PREFERENCE_KEY)

  // Mirror configs in a ref so sequential writes read the freshest value.
  // A write queue serialises patchToolState calls so two concurrent writes
  // never clobber each other (setConfigs takes a plain value, not an updater).
  const configsRef = useRef(configs)
  configsRef.current = configs
  const writeQueueRef = useRef(new Sequencer())

  const currentToolState = useMemo(() => getToolState(selectedCliTool, configs), [selectedCliTool, configs])

  const currentProviderId = currentToolState.current

  const currentProviderConfig = useMemo(
    () => (currentProviderId ? (currentToolState.providers[currentProviderId] ?? null) : null),
    [currentToolState, currentProviderId]
  )
  const providerConfigs = currentToolState.providers

  const patchToolState = useCallback(
    (toolId: CodeCliId, patch: (prev: CodeCliToolState) => CodeCliToolState): Promise<void> => {
      return writeQueueRef.current.queue(async () => {
        const latest = configsRef.current
        const prev = getToolState(toolId, latest)
        const next = { ...latest, [toolId]: patch(prev) }
        configsRef.current = next
        await setConfigs(next)
      })
    },
    [setConfigs]
  )

  const upsertProviderConfig = useCallback(
    async (
      providerId: string,
      partial: Pick<CliProviderConfig, 'modelId'> & Partial<CliProviderConfig>
    ): Promise<string> => {
      const toolId = selectedCliTool
      const existing = getToolState(toolId, configsRef.current).providers[providerId]
      const nextConfig = 'config' in partial ? partial.config : existing?.config
      const next: CliProviderConfig = { modelId: partial.modelId }

      if (nextConfig !== undefined) next.config = nextConfig

      if (partial.sortIndex !== undefined || existing?.sortIndex !== undefined)
        next.sortIndex = partial.sortIndex ?? existing?.sortIndex
      await patchToolState(toolId, (prev) => ({
        ...prev,
        providers: { ...prev.providers, [providerId]: next }
      }))
      logger.info('Upserted CLI provider config', { toolId, providerId })

      return providerId
    },
    [patchToolState, selectedCliTool]
  )

  const deleteProviderConfig = useCallback(
    async (providerId: string) => {
      const toolId = selectedCliTool
      await patchToolState(toolId, (prev) => {
        const nextProviders = { ...prev.providers }
        delete nextProviders[providerId]

        return {
          ...prev,
          providers: nextProviders,
          current: prev.current === providerId ? null : prev.current
        }
      })
    },
    [patchToolState, selectedCliTool]
  )

  const setCurrentProvider = useCallback(
    async (providerId: string | null) => {
      const toolId = selectedCliTool
      await patchToolState(toolId, (prev) => ({ ...prev, current: providerId }))
    },
    [patchToolState, selectedCliTool]
  )

  return {
    selectedCliTool,
    currentToolState,
    currentProviderId,
    currentProviderConfig,
    providerConfigs,
    upsertProviderConfig,
    deleteProviderConfig,
    setCurrentProvider
  }
}
