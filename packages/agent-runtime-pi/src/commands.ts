import type { RpcClient, RpcCommand, RpcResponse } from '@earendil-works/pi-coding-agent'

export type PiImage = NonNullable<Extract<RpcCommand, { type: 'prompt' }>['images']>[number]
type Method<K extends string> = K extends `${infer First}_${infer Rest}` ? `${First}${Capitalize<Method<Rest>>}` : K
type Result<T> = T extends { data: infer D } ? D : void
type Response<K> = Result<Extract<RpcResponse, { command: K; success: true }>>

// The wire command supports excludeFromContext, which RpcClient.bash omits.
type Args<K extends RpcCommand['type']> = K extends 'bash'
  ? [command: string, excludeFromContext?: Extract<RpcCommand, { type: 'bash' }>['excludeFromContext']]
  : Parameters<RpcClient[Method<K>]>
export type PiCommands = { [K in RpcCommand['type']]: (...args: Args<K>) => Promise<Response<K>> }

export function commands(request: (command: RpcCommand) => Promise<unknown>): PiCommands {
  function send<T extends RpcCommand['type']>(command: RpcCommand & { type: T }) {
    return request(command) as Promise<Response<T>>
  }
  return {
    prompt: (message, images, streamingBehavior) => send({ type: 'prompt', message, images, streamingBehavior }),
    steer: (message, images) => send({ type: 'steer', message, images }),
    follow_up: (message, images) => send({ type: 'follow_up', message, images }),
    abort: () => send({ type: 'abort' }),
    clear_queue: () => send({ type: 'clear_queue' }),
    new_session: (parentSession) => send({ type: 'new_session', parentSession }),
    get_state: () => send({ type: 'get_state' }),
    set_model: (provider, modelId) => send({ type: 'set_model', provider, modelId }),
    cycle_model: () => send({ type: 'cycle_model' }),
    get_available_models: () => send({ type: 'get_available_models' }),
    set_thinking_level: (level) => send({ type: 'set_thinking_level', level }),
    cycle_thinking_level: () => send({ type: 'cycle_thinking_level' }),
    get_available_thinking_levels: () => send({ type: 'get_available_thinking_levels' }),
    set_steering_mode: (mode) => send({ type: 'set_steering_mode', mode }),
    set_follow_up_mode: (mode) => send({ type: 'set_follow_up_mode', mode }),
    compact: (customInstructions) => send({ type: 'compact', customInstructions }),
    set_auto_compaction: (enabled) => send({ type: 'set_auto_compaction', enabled }),
    set_auto_retry: (enabled) => send({ type: 'set_auto_retry', enabled }),
    abort_retry: () => send({ type: 'abort_retry' }),
    bash: (command, excludeFromContext) => send({ type: 'bash', command, excludeFromContext }),
    abort_bash: () => send({ type: 'abort_bash' }),
    get_session_stats: () => send({ type: 'get_session_stats' }),
    export_html: (outputPath) => send({ type: 'export_html', outputPath }),
    switch_session: (sessionPath) => send({ type: 'switch_session', sessionPath }),
    fork: (entryId) => send({ type: 'fork', entryId }),
    clone: () => send({ type: 'clone' }),
    get_fork_messages: () => send({ type: 'get_fork_messages' }),
    get_entries: (since) => send({ type: 'get_entries', since }),
    get_tree: () => send({ type: 'get_tree' }),
    get_last_assistant_text: () => send({ type: 'get_last_assistant_text' }),
    set_session_name: (name) => send({ type: 'set_session_name', name }),
    get_messages: () => send({ type: 'get_messages' }),
    get_commands: () => send({ type: 'get_commands' })
  }
}
