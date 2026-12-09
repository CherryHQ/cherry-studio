import { useMemo } from 'react'

import { useSharedCacheValue } from '@renderer/data/hooks/useCache'
import { AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY } from '@shared/ai/agentSessionSlashCommands'
import type { SlashCommand } from '@shared/ai/slashCommands'

type NormalizedSessionCommand = SlashCommand & { builtin?: boolean; aliases?: readonly string[] }

const EMPTY_SESSION_ID = '__none__'

/**
 * The live slash command catalog for an agent session, captured from the Claude Code SDK
 * (`query.supportedCommands()`) and published into the shared cache by the main process. Includes
 * custom project/user commands — not just the static builtin set. Returns `undefined` when no
 * session is selected or the runtime hasn't reported a catalog yet, so callers fall back to the
 * builtin list. The cached SDK shape (`name` without a leading slash) is normalised to the
 * composer's `{ command, description }` form here.
 *
 * Main owns this key, so this window must only ever read it — `useSharedCacheValue` never seeds
 * the schema default back (which would clobber Main's already-published catalog during the mount
 * race before the initial sync lands) and never pins the key.
 */
export function useAgentSessionSlashCommands(sessionId: string | undefined): NormalizedSessionCommand[] | undefined {
  const cached = useSharedCacheValue(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY(sessionId ?? EMPTY_SESSION_ID))

  return useMemo(() => {
    if (!sessionId || !cached || cached.length === 0) return undefined
    return cached.map((command) => ({
      command: `/${command.name}`,
      description: command.description,
      builtin: command.builtin,
      ...(command.skill && { skill: command.skill }),
      ...(command.aliases && { aliases: command.aliases }),
      ...(command.subcommands && { subcommands: command.subcommands }),
      ...(command.goalStatus && { goalStatus: command.goalStatus })
    }))
  }, [sessionId, cached])
}
