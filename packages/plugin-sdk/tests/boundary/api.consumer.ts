import type { AgentPageContext, PluginApi } from '@cherrystudio/plugin-sdk/api'

// Compiled with ES libraries only, without a renderer or React bindings.
export async function submitSelection({ agent, workspace }: PluginApi, selection: AgentPageContext) {
  const [target] = await workspace.list()
  const [assistant] = await agent.list()
  if (!target || !assistant) return false
  const session = await agent.sessions.create({ agentId: assistant.id, workspaceId: target.id, name: selection.id })
  return agent.turns.submit(session.id, 'Summarize', [selection])
}
