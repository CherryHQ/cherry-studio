import { application } from '@application'
import type { remoteDesktopRequestSchemas } from '@shared/ipc/schemas/remoteDesktop'
import type { IpcHandlersFor } from '@shared/ipc/types'

const service = () => application.get('RemoteDesktopClientService')
export const remoteDesktopHandlers: IpcHandlersFor<typeof remoteDesktopRequestSchemas> = {
  'remote_desktop.list': () => service().list(),
  'remote_desktop.pair_start': (input) => service().pair(input),
  'remote_desktop.pair_cancel': async () => service().cancel(),
  'remote_desktop.rename': ({ connectionId, name }) => service().rename(connectionId, name),
  'remote_desktop.session_subscribe': (input, { senderId }) => service().subscribe(input, senderId),
  'remote_desktop.session_unsubscribe': async (input, { senderId }) => service().unsubscribe(input.viewId, senderId),
  'remote_desktop.upload_file': ({ connectionId }) => service().agent(connectionId).upload(),
  'remote_desktop.connect': async ({ connectionId }) => service().connect(connectionId),
  'remote_desktop.disconnect': async ({ connectionId }) => service().disconnect(connectionId),
  'remote_desktop.remove': ({ connectionId }) => service().remove(connectionId),
  'remote_desktop.agents_list': ({ connectionId, params }) =>
    service().agent(connectionId).rpc.request('agent.agents.list', params),
  'remote_desktop.avatar_read': ({ connectionId, params }) => service().agent(connectionId).avatar(params),
  'remote_desktop.models_list': ({ connectionId, params }) =>
    service().agent(connectionId).rpc.request('agent.models.list', params),
  'remote_desktop.workspaces_list': ({ connectionId, params }) =>
    service().agent(connectionId).rpc.request('agent.workspaces.list', params),
  'remote_desktop.sessions_list': ({ connectionId, params }) =>
    service().agent(connectionId).rpc.request('agent.sessions.list', params),
  'remote_desktop.session_get': ({ connectionId, params }) =>
    service().agent(connectionId).rpc.request('agent.sessions.get', params),
  'remote_desktop.commands_get': ({ connectionId, params }) => service().receipt(connectionId, params.commandId),
  'remote_desktop.session_create': ({ connectionId, params }) =>
    service().command(connectionId, 'agent.sessions.create', params),
  'remote_desktop.messages_list': ({ connectionId, params }) => service().agent(connectionId).messages(params),
  'remote_desktop.parts_list': ({ connectionId, params }) =>
    service().agent(connectionId).rpc.request('agent.parts.list', params),
  'remote_desktop.content_read': ({ connectionId, params }) =>
    service().agent(connectionId).rpc.request('agent.content.read', params),
  'remote_desktop.message_send': ({ connectionId, params }) =>
    service().command(connectionId, 'agent.messages.send', params),
  'remote_desktop.execution_cancel': ({ connectionId, params }) =>
    service().command(connectionId, 'agent.executions.cancel', params),
  'remote_desktop.interactions_list': ({ connectionId, params }) =>
    service().agent(connectionId).rpc.request('agent.interactions.list', params),
  'remote_desktop.interaction_get': ({ connectionId, params }) =>
    service().agent(connectionId).rpc.request('agent.interactions.get', params),
  'remote_desktop.interaction_respond': ({ connectionId, params }) =>
    service().command(connectionId, 'agent.interactions.respond', params)
}
