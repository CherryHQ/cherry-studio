import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import type * as Os from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Options, SDKResultSuccess } from '@anthropic-ai/claude-agent-sdk'
import { expect, it, vi } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'

import { createClaudeCodeRuntime } from '../src'
import * as archive from '../src/archive'
import { confirmed, inputId, observe, textOf } from './nativeFixture'
import { assistantMessage, wireProcess } from './wireFixture'

vi.mock('../src/archive', { spy: true })

const home = vi.hoisted(() => ({ dir: '' }))
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof Os>()),
  homedir: () => home.dir
}))

async function spawnEnvironment(
  configDir: (home: string) => string,
  env: Options['env'] | ((home: string) => Options['env']) = {}
) {
  home.dir = await mkdtemp(join(tmpdir(), 'cherry-claude-home-'))
  const { process, exit } = wireProcess()
  let spawned: Options['env'] | undefined
  const runtime = createClaudeCodeRuntime({ backendId: runtimeId<'backend'>('env'), configDir: configDir(home.dir) })
  try {
    const root = confirmed(
      await runtime.create({
        cwd: home.dir,
        env: typeof env === 'function' ? env(home.dir) : env,
        spawnClaudeCodeProcess: (options) => {
          spawned = options.env
          return process
        }
      })
    )
    await root.input!.steer!.submit({ inputId: inputId(), text: 'Spawn' })
    await expect.poll(() => spawned).toBeDefined()
    return spawned!
  } finally {
    exit()
    await runtime.shutdown()
    await rm(home.dir, { recursive: true, force: true })
  }
}

it('leaves the CLI default config dir implicit so a macOS `claude /login` stays readable', async () => {
  const env = await spawnEnvironment((home) => join(home, '.claude'), {
    CLAUDE_CONFIG_DIR: undefined,
    PATH: '/usr/bin'
  })
  expect(env).not.toHaveProperty('CLAUDE_CONFIG_DIR')
  expect(env.PATH).toBe('/usr/bin')
})

it('preserves an explicitly selected account even when its config path is the default directory', async () => {
  const env = await spawnEnvironment(
    (home) => join(home, '.claude'),
    (home) => ({ CLAUDE_CONFIG_DIR: join(home, '.claude') })
  )
  expect(env.CLAUDE_CONFIG_DIR).toBe(join(home.dir, '.claude'))
})

it('points the CLI at a non-default config dir', async () => {
  const env = await spawnEnvironment((home) => join(home, 'agents', 'claude'))
  expect(env.CLAUDE_CONFIG_DIR).toMatch(/agents[\\/]claude$/)
})
function success(sessionId: string, inputUuid: string): SDKResultSuccess {
  return {
    type: 'result',
    subtype: 'success',
    uuid: randomUUID(),
    session_id: sessionId,
    user_message_uuid: inputUuid,
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: false,
    num_turns: 1,
    result: '',
    stop_reason: 'end_turn',
    total_cost_usd: 0,
    usage: {
      input_tokens: 1,
      output_tokens: 1,
      output_tokens_details: { thinking_tokens: 0 },
      fallback_credit: null,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
      iterations: [],
      server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
      service_tier: 'standard',
      inference_geo: 'us',
      speed: 'standard'
    },
    modelUsage: {},
    permission_denials: []
  }
}

it.each(['missing', 'mismatched', 'confirmed'] as const)(
  'bounds manual compaction with a %s receipt and a pending summary if confirmed',
  async (receipt) => {
    const directory = await mkdtemp(join(tmpdir(), 'cherry-claude-compact-'))
    const wire = wireProcess(undefined, [{ name: 'compact', builtin: true, description: '', argumentHint: '' }])
    const runtime = createClaudeCodeRuntime({ backendId: runtimeId<'backend'>('compact'), configDir: directory })
    const boundaryId = randomUUID()
    const summary = Promise.withResolvers<archive.NativeArchive | null>()
    const readArchive = vi.mocked(archive.readArchive)
    const realReadArchive = readArchive.getMockImplementation()!
    readArchive.mockImplementation((configDir, cwd, sessionId, id) =>
      id === boundaryId ? summary.promise : realReadArchive(configDir, cwd, sessionId, id)
    )
    try {
      const root = confirmed(
        await runtime.create({ cwd: directory, env: {}, spawnClaudeCodeProcess: () => wire.process })
      )
      const view = await observe(root)
      const sessionId = root.claude.sessionId
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      const compaction = vi.fn()
      const startedAt = Date.now()
      void root.compact!().then(compaction)
      await expect.poll(() => wire.inputs.map(({ message }) => message.content)).toEqual(['/compact'])
      const commandUuid = wire.inputs[0].uuid!
      wire.send({
        type: 'command_lifecycle',
        state: 'started',
        uuid: randomUUID(),
        command_uuid: commandUuid,
        session_id: sessionId
      })
      wire.send({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: boundaryId,
        session_id: sessionId,
        compact_metadata: { trigger: 'manual', pre_tokens: 1 }
      })
      wire.send(assistantMessage(sessionId, [{ type: 'text', text: 'Internal summary', citations: null }]))
      if (receipt !== 'missing') wire.send(success(sessionId, receipt === 'confirmed' ? commandUuid : randomUUID()))
      if (receipt === 'confirmed')
        await expect.poll(() => readArchive.mock.calls.some(([, , , id]) => id === boundaryId)).toBe(true)
      await vi.advanceTimersByTimeAsync(startedAt + 299_999 - Date.now())
      expect(compaction.mock.calls).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(compaction.mock.calls).toEqual([
        [
          receipt === 'confirmed'
            ? { status: 'confirmed', value: undefined }
            : {
                status: 'unknown',
                error: {
                  operation: 'compact',
                  code: 'compaction-timeout',
                  message: 'Claude Code compact: compaction-timeout'
                }
              }
        ]
      ])
      expect(wire.inputs.map(({ message }) => message.content)).toEqual(['/compact'])
      expect(view.snapshot.inputs).toEqual([])
      expect(view.snapshot.messages).toEqual([])
      expect(view.snapshot.activity.state).not.toBe('active')

      if (receipt === 'confirmed') {
        const followUp = inputId()
        await root.input!.followUp!.submit({ inputId: followUp, text: 'After compaction' })
        await expect.poll(() => wire.inputs[1]?.uuid).toBeDefined()
        const uuid = wire.inputs[1].uuid!
        wire.send(
          assistantMessage(sessionId, [{ type: 'text', text: 'Follow-up reply', citations: null }], {
            user_message_uuid: uuid
          })
        )
        wire.send(success(sessionId, uuid))
        await expect
          .poll(() => view.snapshot.inputs.find(({ inputId }) => inputId === followUp)?.outcome)
          .toBe('completed')
        expect(textOf(view.snapshot)).toEqual(['Follow-up reply'])
        summary.resolve({ messages: [], children: [], entries: [], compactionSummary: 'Late summary' })
        await vi.advanceTimersByTimeAsync(0)
        expect(compaction.mock.calls).toEqual([[{ status: 'confirmed', value: undefined }]])
        expect(textOf(view.snapshot)).toEqual(['Follow-up reply'])
      }
    } finally {
      vi.useRealTimers()
      summary.resolve(null)
      readArchive.mockReset()
      wire.exit()
      await runtime.shutdown()
      await rm(directory, { recursive: true, force: true })
    }
  }
)
