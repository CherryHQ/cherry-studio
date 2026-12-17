import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import type {
  SDKAssistantMessage,
  SDKControlGetContextUsageResponse,
  SDKControlSetPermissionModeResponse,
  SDKMessage,
  SDKUserMessage,
  SpawnedProcess
} from '@anthropic-ai/claude-agent-sdk'

import { runtimeId } from '@cherrystudio/agent-runtime'

import { createClaudeCodeRuntime, type ClaudeCodeRuntimeOptions } from '../src'
import { confirmed, inputId, observe } from './nativeFixture'

export function assistantMessage(
  sessionId: string,
  content: SDKAssistantMessage['message']['content'],
  extras: Partial<SDKAssistantMessage> = {}
): SDKAssistantMessage {
  return {
    type: 'assistant',
    uuid: randomUUID(),
    session_id: sessionId,
    parent_tool_use_id: null,
    message: {
      id: 'msg_wire',
      type: 'message',
      role: 'assistant',
      model: 'test',
      content,
      container: null,
      context_management: null,
      diagnostics: null,
      stop_details: null,
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        output_tokens_details: null,
        fallback_credit: null,
        cache_creation: null,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        inference_geo: null,
        iterations: null,
        server_tool_use: null,
        service_tier: null,
        speed: null
      }
    },
    ...extras
  }
}

/** Controlled subprocess transport consumed by the real native SDK. */
export function wireProcess(
  contextUsage?: () => Promise<SDKControlGetContextUsageResponse>,
  modeResponse?: SDKControlSetPermissionModeResponse
) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const process = new EventEmitter() as EventEmitter & SpawnedProcess
  let exited = false
  Object.assign(process, {
    stdin,
    stdout,
    kill: () => {
      exit()
      return true
    }
  })
  Object.defineProperty(process, 'exitCode', { get: () => (exited ? 0 : null) })
  Object.defineProperty(process, 'killed', { get: () => exited })
  function exit() {
    if (exited) return
    exited = true
    stdout.end()
    process.emit('exit', 0, null)
  }
  stdin.on('finish', exit)
  const inputs: SDKUserMessage[] = []
  let initialSettings: unknown
  let buffer = ''
  stdin.on('data', (chunk) => {
    buffer += chunk.toString()
    while (buffer.includes('\n')) {
      const index = buffer.indexOf('\n')
      const frame = JSON.parse(buffer.slice(0, index))
      buffer = buffer.slice(index + 1)
      if (frame.type === 'user') inputs.push(frame)
      if (frame.type === 'control_request') {
        if (frame.request.subtype === 'initialize') initialSettings = frame.request.settings
        if (frame.request.subtype === 'get_context_usage' && contextUsage) {
          void contextUsage().then(
            (response) =>
              stdout.write(
                JSON.stringify({
                  type: 'control_response',
                  response: { subtype: 'success', request_id: frame.request_id, response }
                }) + '\n'
              ),
            (error) =>
              stdout.write(
                JSON.stringify({
                  type: 'control_response',
                  response: { subtype: 'error', request_id: frame.request_id, error: String(error) }
                }) + '\n'
              )
          )
          continue
        }
        stdout.write(
          JSON.stringify({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: frame.request_id,
              response:
                frame.request.subtype === 'set_permission_mode'
                  ? (modeResponse ?? { mode: frame.request.mode })
                  : {
                      settings_applied: frame.request.settings !== undefined,
                      mcp_servers_applied: frame.request.mcpServers !== undefined,
                      commands: [],
                      models: [
                        {
                          value: 'sonnet',
                          displayName: 'Sonnet',
                          description: '',
                          supportedEffortLevels: ['low', 'medium', 'high']
                        }
                      ],
                      agents: []
                    }
            }
          }) + '\n'
        )
      }
    }
  })
  return {
    process,
    inputs,
    get initialSettings() {
      return initialSettings
    },
    exit,
    send: (message: SDKMessage) => stdout.write(JSON.stringify(message) + '\n'),
    fail: (error: Error) => stdout.destroy(error)
  }
}

/** Replays native wire races through the real SDK transport and the public adapter. */
export async function wireFixture(
  options: {
    modeResponse?: SDKControlSetPermissionModeResponse
    contextUsage?: () => Promise<SDKControlGetContextUsageResponse>
    contextWindow?: ClaudeCodeRuntimeOptions['contextWindow']
    model?: string
    includePartialMessages?: boolean
  } = {}
) {
  const directory = await mkdtemp(join(tmpdir(), 'cherry-claude-wire-'))
  const { process, send, exit } = wireProcess(options.contextUsage, options.modeResponse)
  const failures: unknown[] = []
  const runtime = createClaudeCodeRuntime({
    backendId: runtimeId<'backend'>('wire'),
    configDir: directory,
    contextWindow: options.contextWindow,
    onError: (error) => failures.push(error)
  })
  const root = confirmed(
    await runtime.create({
      cwd: directory,
      env: {},
      model: options.model,
      includePartialMessages: options.includePartialMessages,
      spawnClaudeCodeProcess: () => process
    })
  )
  const view = await observe(root)
  await root.input!.steer!.submit({ inputId: inputId(), text: 'Start wire replay' })
  const sessionId = root.claude.sessionId
  return {
    root,
    runtime,
    view,
    sessionId,
    send,
    failures,
    assistant(text: string, extras: Partial<SDKAssistantMessage> = {}): SDKAssistantMessage {
      return assistantMessage(sessionId, [{ type: 'text', text, citations: null }], extras)
    },
    async close() {
      exit()
      await runtime.shutdown()
      await rm(directory, { recursive: true, force: true })
    }
  }
}
