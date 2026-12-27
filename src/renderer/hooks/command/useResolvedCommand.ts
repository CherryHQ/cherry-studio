import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { usePreference } from '@data/hooks/usePreference'
import { resolveCommandDisplayState } from '@renderer/utils/command'
import { isMac, platform } from '@renderer/utils/platform'
import type { ResolvedCommandState, SupportedPlatform } from '@shared/types/command'
import { type CommandId, extractReferencedKeys, findCommandDefinition, findKeybindingRule } from '@shared/utils/command'

import { useCommandContextReader } from './useCommandContext'
import { useCommandRuntime } from './useCommandRuntime'

export function useResolvedCommand(command: CommandId): ResolvedCommandState & { execute: () => void } {
  const { t } = useTranslation()
  const runtime = useCommandRuntime()
  const definition = findCommandDefinition(command)
  const context = useCommandContextReader(extractReferencedKeys(definition?.enablement))
  const rule = findKeybindingRule(command)
  const [preference] = usePreference(rule?.preferenceKey ?? 'shortcut.topic.create')

  return useMemo(() => {
    const state = resolveCommandDisplayState(command, {
      definition,
      preference,
      context,
      hasHandler: runtime.hasHandler,
      translate: t,
      isMac,
      platform: platform as SupportedPlatform
    })

    return {
      id: command,
      ...state,
      execute: () => runtime.execute(command)
    }
  }, [command, context, definition, preference, runtime, t])
}
