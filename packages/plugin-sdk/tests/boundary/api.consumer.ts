import type {
  AbortSignalLike,
  McpEventCatalogItem,
  McpEventSubscriptionSummary,
  McpPrompt,
  McpResource,
  McpResourceTemplate,
  McpServer,
  McpSessionOwner,
  McpSkillEntry,
  McpTaskDetail,
  McpTool
} from '@cherrystudio/plugin-sdk'
import type {
  AgentPageContext,
  AgentSessionSummary,
  CreateAgentSessionInput,
  HostApiContract,
  HostOperationCallArgs,
  HostOperationHandler,
  HostApiTransport,
  HostOperation,
  PluginApi,
  ServerPluginApi,
  WorkspaceEnvironmentProgress
} from '@cherrystudio/plugin-sdk/api'
import { createPluginApi } from '@cherrystudio/plugin-sdk/api'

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
  // @ts-expect-error Server plugins have no window notifications or external link actions.
  server.window.notify({ level: 'info', title: 'Server' })
  // @ts-expect-error Navigation requires a renderer.
  server.agent.sessions.open('s')
  // @ts-expect-error Permanent deletion requires the host confirmation flow.
  server.agent.sessions.requestDeletion('s')
  // @ts-expect-error Window commands belong to their respective domains.
  renderer.ui.openSession('s')
  renderer.window.notify({ level: 'info', title: 'Ready' })
  void renderer.window.openExternalUrl('https://example.org/')
  renderer.agent.sessions.open('s')
  return renderer.agent.sessions.requestDeletion('s')
}

export async function checkTypedTransport(transport: HostApiTransport<HostApiContract>, lifetime: AbortSignalLike) {
  const accepted: boolean = await transport.call(['agent', 'turns', 'submit'], {
    sessionId: 's',
    text: 'Review'
  })
  const session: AgentSessionSummary = await transport.call(
    ['agent', 'sessions', 'create'],
    { agentId: 'a', name: 'Review', workspaceId: 'w' },
    {
      onProgress(progress) {
        progress.stageKey satisfies string
        progress satisfies WorkspaceEnvironmentProgress
      }
    }
  )

  const agents = await transport.call(['agent', 'list'], undefined)
  const listOrGetPath = (Math.random() > 0.5 ? ['agent', 'list'] : ['agent', 'sessions', 'get']) as
    | readonly ['agent', 'list']
    | readonly ['agent', 'sessions', 'get']
  const listOrCreatePath = (Math.random() > 0.5 ? ['agent', 'list'] : ['agent', 'sessions', 'create']) as
    | readonly ['agent', 'list']
    | readonly ['agent', 'sessions', 'create']
  const listArgs: HostOperationCallArgs<HostApiContract, readonly ['agent', 'list']> = [['agent', 'list'], undefined]
  const spreadResult = await transport.call(...listArgs)
  const narrowedResult =
    listOrGetPath[1] === 'list'
      ? await transport.call(listOrGetPath, undefined)
      : await transport.call(listOrGetPath, { sessionId: 's' })

  // @ts-expect-error Union paths cannot pass undefined when a branch requires an input payload.
  void transport.call(listOrGetPath, undefined)
  // @ts-expect-error Union paths cannot pass a single branch's payload without correlating path and input.
  void transport.call(listOrGetPath, { sessionId: 's' })
  // @ts-expect-error Union paths cannot pass onProgress when a branch forbids progress reporting.
  void transport.call(listOrCreatePath, undefined, { onProgress: () => {} })

  // @ts-expect-error A dynamic path cannot select a public host operation.
  void transport.call(['agent', String('list')], undefined)
  // @ts-expect-error Undeclared operation path must fail typecheck.
  void transport.call(['agent', 'unknown'], undefined)
  // @ts-expect-error Non-leaf domain group path must fail typecheck.
  void transport.call(['agent', 'sessions'], undefined)
  // @ts-expect-error Input shape is strictly tied to the operation path.
  void transport.call(['agent', 'sessions', 'get'], { wrong: 's' })
  // @ts-expect-error Non-progress operations reject onProgress callbacks.
  void transport.call(['agent', 'list'], undefined, { onProgress: () => {} })
  // @ts-expect-error Output type is correlated with the operation path.
  const wrongOutput: string = await transport.call(['agent', 'turns', 'submit'], { sessionId: 's', text: 'hi' })
  // @ts-expect-error Provisioning requires an explicit workspaceId.
  const invalidSessionInput: CreateAgentSessionInput = {
    agentId: 'a',
    name: 'Invalid',
    provisioner: { pluginId: 'p', provisionerId: 'env', options: {} }
  }
  const serverApi = createPluginApi(transport, lifetime)
  // @ts-expect-error Server createPluginApi returns ServerPluginApi without files.
  serverApi.files
  // @ts-expect-error Server createPluginApi returns ServerPluginApi without window.
  serverApi.window

  return { accepted, session, agents, spreadResult, narrowedResult, wrongOutput, invalidSessionInput }
}

type NotesHostContract = {
  readonly read: HostOperation<{ readonly noteId: string }, { readonly title: string }>
}

export async function checkDomainExtension(
  transport: HostApiTransport<{ readonly notes: NotesHostContract }>,
  read: HostOperationHandler<NotesHostContract['read'], { readonly requestId: string }>
) {
  const note = await transport.call(['notes', 'read'], { noteId: 'n1' })
  const direct = await read({ noteId: 'n1' }, { requestId: 'r1' })
  // @ts-expect-error Unrelated paths are rejected on custom domain contracts.
  void transport.call(['notes', 'delete'], { noteId: 'n1' })
  return { title: note.title, directTitle: direct.title }
}

// Plugin code can correlate Cherry catalog entries and local work without importing desktop internals.
export function entriesForServer(
  server: McpServer,
  owner: McpSessionOwner,
  entries: Array<
    | McpTool
    | McpPrompt
    | McpResource
    | McpResourceTemplate
    | McpSkillEntry
    | McpEventCatalogItem
    | McpEventSubscriptionSummary
    | McpTaskDetail
  >
) {
  return entries.filter(
    (entry) =>
      entry.serverId === server.id &&
      (!('agentId' in entry) || (entry.agentId === owner.agentId && entry.sessionId === owner.sessionId))
  )
}

type NoKeys<T extends never> = T
export type NoServerSecrets = NoKeys<
  Extract<
    keyof McpServer,
    'headers' | 'env' | 'oauth' | 'command' | 'args' | 'isTrusted' | 'toolSettings' | 'skillPermissions'
  >
>
