import { useAgent } from '@renderer/hooks/agent/useAgent'
import { useSession } from '@renderer/hooks/agent/useSession'
import { getPrimarySessionWorkdir } from '@renderer/utils/chat/sessionListHelpers'

export function useGlobalSearchSessionContext(sessionId: string) {
  const { session } = useSession(sessionId)
  const { agent } = useAgent(session?.agentId ?? null)
  const path = session ? getPrimarySessionWorkdir(session) : null
  return {
    name: agent?.name,
    workspaceName: path ? session?.workspace.name : undefined,
    path: path ?? undefined
  }
}
