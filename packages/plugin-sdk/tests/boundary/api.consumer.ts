import type { AgentPageContext, PluginApi, ServerPluginApi } from '@cherrystudio/plugin-sdk/api'

// Compiled with ES libraries only, without a renderer or React bindings.
export async function submitSelection({ agent, workspace }: ServerPluginApi, selection: AgentPageContext) {
  const [target] = await workspace.list()
  const [assistant] = await agent.list()
  if (!target || !assistant) return false
  const session = await agent.sessions.create({ agentId: assistant.id, workspaceId: target.id, name: selection.id })
  return agent.turns.submit(session.id, 'Summarize', [selection])
}

export function checkWindowCommands(server: ServerPluginApi, renderer: PluginApi) {
  // @ts-expect-error Server plugins have no directory picker.
  server.files.pickDirectory()
  // @ts-expect-error Navigation requires a renderer.
  server.agent.sessions.open('s')
  // @ts-expect-error Permanent deletion requires the host confirmation flow.
  server.agent.sessions.requestDeletion('s')
  // @ts-expect-error Window commands belong to their respective domains.
  renderer.ui.openSession('s')
  renderer.agent.sessions.open('s')
  return renderer.agent.sessions.requestDeletion('s')
}
