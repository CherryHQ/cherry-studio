import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { runtimeId, type InputId, type SubmitResult } from '@cherrystudio/agent-runtime'
import { BaseService } from '@main/core/lifecycle'
import type { LocalAgentConfiguration } from '@shared/ai/localAgent'

import { localLaunch } from '../../__tests__/fixtures/localLaunch'
import type { AgentRuntimeEvent, AgentRuntimeUserInput } from '../../types'
import { AcpConnection } from '../AcpConnection'

vi.mock('../../../agentSession/localContext', () => ({
  localContext: () => ({ id: 'local-context', runtimeKind: 'local', localProviderId: 'local-backend' }),
  localBindingMatches: () => true,
  computeLocalAgentProfileSignature: () => '',
  bindLocalContext: (id: string, nativeThreadId: string) => ({
    id,
    runtimeKind: 'local',
    localProviderId: 'local-backend',
    nativeThreadId
  })
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({ FileManager: { read: vi.fn(), getPhysicalPath: vi.fn() } })
})

function userInput(id: string, text: string): AgentRuntimeUserInput {
  return {
    message: {
      id,
      role: 'user',
      status: 'success',
      data: { parts: [{ type: 'text', text }] }
    }
  } as unknown as AgentRuntimeUserInput
}

const ANTIGRAVITY_STEER_FIXTURE = `
import readline from 'node:readline'

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const mode = process.argv[2] ?? 'complete'
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n')
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } })

let firstPromptId
let secondPromptId
let sessionId = 'agy-session-1'

rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {},
        agentInfo: { name: 'Antigravity ACP Server', version: '1.6.4' }
      }
    })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId } })
  } else if (msg.method === 'session/prompt') {
    if (firstPromptId === undefined) {
      firstPromptId = msg.id
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Before steer' } })
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-before',
        kind: 'execute',
        title: 'sleep 4',
        status: 'in_progress'
      })
      update(sessionId, {
        sessionUpdate: 'plan',
        entries: [{ content: 'Old step', priority: 'medium', status: 'in_progress' }]
      })
    } else {
      secondPromptId = msg.id
      // Real agy 1.6.4 settles the superseded prompt immediately while keeping the steered turn active.
      send({ id: firstPromptId, result: { stopReason: 'end_turn' } })
      if (mode === 'complete') {
        setTimeout(() => {
          update(sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-before',
            status: 'completed',
            rawOutput: { stdout: 'done' }
          })
          update(sessionId, {
            sessionUpdate: 'plan',
            entries: [{ content: 'New step', priority: 'high', status: 'in_progress' }]
          })
          update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'After steer' } })
          send({ id: secondPromptId, result: { stopReason: 'end_turn' } })
        }, 25)
      }
    }
  } else if (msg.method === 'session/cancel') {
    const activeId = secondPromptId ?? firstPromptId
    if (activeId !== undefined) send({ id: activeId, result: { stopReason: 'cancelled' } })
  }
})
`

describe('AcpConnection mid-turn steer placement', () => {
  let cwd: string
  let scriptPath: string
  const connections: AcpConnection[] = []

  beforeEach(async () => {
    BaseService.resetInstances()
    cwd = await mkdtemp(path.join(tmpdir(), 'acp-steer-placement-'))
    scriptPath = path.join(cwd, 'fake-agy-acp.mjs')
    await writeFile(scriptPath, ANTIGRAVITY_STEER_FIXTURE, 'utf8')
    vi.mocked(application.getPath).mockReturnValue(cwd)
  })

  afterEach(async () => {
    await Promise.all(connections.splice(0).map((connection) => connection.close()))
    MockApplicationUtils.resetServices()
    await rm(cwd, { recursive: true, force: true })
  })

  async function startAntigravity(mode: 'complete' | 'interrupt') {
    const config: LocalAgentConfiguration = {
      presetId: 'antigravity-acp',
      enabled: true,
      executableOverride: process.execPath,
      args: [scriptPath, mode],
      env: {}
    }
    const launch = localLaunch(config, 'test-provider')
    const connection = new AcpConnection('session-agy', 'agent-agy', launch.config, launch.target, false)
    connections.push(connection)
    const events: AgentRuntimeEvent[] = []
    const drained = (async () => {
      for await (const event of connection.events) events.push(event)
    })()
    await connection.start(cwd)
    return {
      connection,
      events,
      closeAndDrain: async () => {
        await connection.close()
        await drained
      }
    }
  }

  it('places Antigravity mid-turn steers on the timeline, keeps late pre-steer tool results on the prior source, and streams post-steer output on a new source', async () => {
    const { connection, events, closeAndDrain } = await startAntigravity('complete')
    const turn = connection.send(userInput('u1', 'Initial task'))

    await vi.waitFor(() => {
      expect(
        events.some(
          (event) =>
            event.type === 'message.parts' &&
            event.changes.some((change) => change.type === 'put' && change.value.type === 'data-agent-plan')
        )
      ).toBe(true)
    })

    const initialProjection = events.find((event) => event.type === 'message-projection')
    expect(initialProjection?.type).toBe('message-projection')
    const preSteerSourceId =
      initialProjection?.type === 'message-projection' ? initialProjection.projection.messages[0]?.id : undefined
    expect(preSteerSourceId).toBeDefined()

    const steerId = runtimeId<'input'>('u2')
    const receipt = await connection.threadInput!.steer!.submit({
      inputId: steerId,
      message: userInput('u2', '创建PR').message,
      systemReminder: true
    })
    expect(receipt).toEqual({
      status: 'acknowledged',
      inputId: steerId,
      facts: ['accepted', 'placed']
    })

    await turn
    await closeAndDrain()

    const inputStateIndex = events.findIndex(
      (event) =>
        event.type === 'input-state' &&
        event.contextId === 'local-context' &&
        event.input.inputId === steerId &&
        event.input.facts.includes('placed')
    )
    const boundaryIndex = events.findIndex(
      (event) => event.type === 'steer-boundary' && event.inputIds.includes(steerId)
    )
    const postSteerProjectionIndex = events.findIndex(
      (event, index) => index > boundaryIndex && event.type === 'message-projection'
    )
    expect(inputStateIndex).toBeGreaterThan(-1)
    expect(boundaryIndex).toBeGreaterThan(inputStateIndex)
    expect(postSteerProjectionIndex).toBeGreaterThan(boundaryIndex)

    const postSteerProjection = events[postSteerProjectionIndex]
    const postSteerSourceId =
      postSteerProjection?.type === 'message-projection' ? postSteerProjection.projection.messages[0]?.id : undefined
    expect(postSteerSourceId).toBeDefined()
    expect(postSteerSourceId).not.toBe(preSteerSourceId)

    // Pre-steer tool completion stays attached to the pre-steer source (preserving its timeline position).
    const completedToolEvent = events.find(
      (event) =>
        event.type === 'message.parts' &&
        event.changes.some(
          (change) =>
            change.type === 'put' &&
            change.value.type === 'dynamic-tool' &&
            change.value.toolCallId === 'tool-before' &&
            change.value.state === 'output-available'
        )
    )
    expect(completedToolEvent?.type === 'message.parts' ? completedToolEvent.ref.id : undefined).toBe(preSteerSourceId)

    // Post-steer plan and text stream onto the new source opened after the steer boundary.
    const postSteerTextEvent = events.find(
      (event) =>
        event.type === 'message.parts' &&
        event.changes.some((change) => change.type === 'append' && change.text === 'After steer')
    )
    expect(postSteerTextEvent?.type === 'message.parts' ? postSteerTextEvent.ref.id : undefined).toBe(postSteerSourceId)

    const postSteerPlanEvent = events.find(
      (event, index) =>
        index > postSteerProjectionIndex &&
        event.type === 'message.parts' &&
        event.changes.some((change) => change.type === 'put' && change.value.type === 'data-agent-plan')
    )
    expect(postSteerPlanEvent?.type === 'message.parts' ? postSteerPlanEvent.ref.id : undefined).toBe(postSteerSourceId)
  })

  it('keeps the steered input placed on the timeline even when the turn is immediately interrupted', async () => {
    const { connection, events, closeAndDrain } = await startAntigravity('interrupt')
    const turn = connection.send(userInput('u1', 'Initial task'))

    await vi.waitFor(() => {
      expect(
        events.some(
          (event) =>
            event.type === 'message.parts' &&
            event.changes.some((change) => change.type === 'append' && change.text === 'Before steer')
        )
      ).toBe(true)
    })

    const steerId = runtimeId<'input'>('u2')
    const receipt = await connection.threadInput!.steer!.submit({
      inputId: steerId,
      message: userInput('u2', '创建PR').message,
      systemReminder: true
    })
    expect(receipt).toEqual({
      status: 'acknowledged',
      inputId: steerId,
      facts: ['accepted', 'placed']
    })

    await closeAndDrain()
    await turn.catch(() => {})

    const inputStateIndex = events.findIndex(
      (event) => event.type === 'input-state' && event.input.inputId === steerId && event.input.facts.includes('placed')
    )
    const boundaryIndex = events.findIndex(
      (event) => event.type === 'steer-boundary' && event.inputIds.includes(steerId)
    )
    const turnCompleteIndex = events.findIndex((event) => event.type === 'turn-complete')
    expect(inputStateIndex).toBeGreaterThan(-1)
    expect(boundaryIndex).toBeGreaterThan(inputStateIndex)
    expect(turnCompleteIndex).toBeGreaterThan(boundaryIndex)
    expect(events[turnCompleteIndex]).toEqual({ type: 'turn-complete', status: 'paused' })
  })

  it('strips placed from the receipt when the active turn ends before placement can be emitted', async () => {
    const { connection, events, closeAndDrain } = await startAntigravity('interrupt')
    const turn = connection.send(userInput('u1', 'Initial task'))

    await vi.waitFor(() => {
      expect(
        events.some(
          (event) =>
            event.type === 'message.parts' &&
            event.changes.some((change) => change.type === 'append' && change.text === 'Before steer')
        )
      ).toBe(true)
    })

    const steerEntered = Promise.withResolvers<void>()
    const steerGate = Promise.withResolvers<void>()
    const originalSteer = (
      connection as unknown as {
        session: { acp: { steer: { submit: (input: { inputId: InputId }) => Promise<SubmitResult> } } }
      }
    ).session.acp.steer
    vi.spyOn(originalSteer, 'submit').mockImplementation(async ({ inputId }) => {
      steerEntered.resolve()
      await steerGate.promise
      return { status: 'acknowledged', inputId, facts: ['accepted', 'placed'] }
    })

    const steerId = runtimeId<'input'>('u-raced')
    const steerPromise = connection.threadInput!.steer!.submit({
      inputId: steerId,
      message: userInput('u-raced', 'late steer').message,
      systemReminder: true
    })

    await steerEntered.promise
    await closeAndDrain()
    await turn.catch(() => {})
    steerGate.resolve()

    await expect(steerPromise).resolves.toEqual({
      status: 'acknowledged',
      inputId: steerId,
      facts: ['accepted']
    })
    expect(events.some((event) => event.type === 'steer-boundary')).toBe(false)
    expect(events.some((event) => event.type === 'input-state' && event.input.inputId === steerId)).toBe(false)
  })
})
