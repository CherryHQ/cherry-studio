import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'

import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import type { CreateAgentSessionMessageDto } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryMessagePart } from '@shared/data/types/message'

import { findShownFileTasksPlan } from '../shownFileTasksPlan'

const SESSION_ID = 'session'
const FIRST = '1'.repeat(32)
const SECOND = '2'.repeat(32)

const text = (value: string): CherryMessagePart => ({ type: 'text', text: value })

/** The shape in which the Pi runtime stores a finished shell call. */
const shell = (command: string, output: string): CherryMessagePart => ({
  type: 'dynamic-tool',
  toolName: 'bash',
  toolCallId: `call-${command}-${output}`,
  state: 'output-available',
  input: { command },
  output: { content: [{ type: 'text', text: output }], isError: false }
})
const PLAN_CALL = "bun '/skills/cherry-file-tasks/scripts/file-tasks.mjs' plan --scan 0123abcd"
const LINE = `{"ok":true,"command":"plan","plan":"${FIRST}"}`
const planned = (id: string) =>
  shell(
    PLAN_CALL,
    `{"ok":true,"command":"plan","plan":"${id}","task":"tidy","files":2}\n\nFiles to move: 2.\n\n{"next":{}}`
  )

const find = () => findShownFileTasksPlan(SESSION_ID, async (command) => command === PLAN_CALL)

describe('findShownFileTasksPlan', () => {
  const dbh = setupTestDatabase()

  beforeEach(async () => {
    await dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace', name: 'workspace', path: '/tmp/workspace', type: 'user', orderKey: 'a0' })
    await dbh.db.insert(agentSessionTable).values({
      id: SESSION_ID,
      name: 'Session',
      workspaceId: 'workspace',
      orderKey: 'a0',
      createdAt: 0,
      lastActivityAt: 0,
      updatedAt: 0
    })
  })

  const save = (message: CreateAgentSessionMessageDto) =>
    agentSessionMessageService.saveMessage({ sessionId: SESSION_ID, message })

  /** One message of the user and the run that answers it. */
  function exchange(
    parts: CherryMessagePart[],
    status: CreateAgentSessionMessageDto['status'] = 'success',
    data: Omit<CreateAgentSessionMessageDto['data'], 'parts'> = {}
  ): string {
    const user = save({ role: 'user', status: 'success', data: { parts: [text('Go ahead')], ...data } })
    const reply = save({ role: 'assistant', status, data: { parts } })
    agentSessionMessageService.linkReply(SESSION_ID, [user.id], reply.id)
    return reply.id
  }

  it('finds the plan that a finished run ended with, across any number of later messages', async () => {
    exchange([planned(FIRST), text('This is the plan.')])
    expect(await find()).toBeUndefined()
    for (let index = 0; index < 25; index++) exchange([text('Sure.')])
    expect(await find()).toBe(FIRST)
  })

  it('takes the newer of two shown plans', async () => {
    exchange([planned(FIRST), text('This is the plan.')])
    exchange([planned(SECOND), text('This is the new plan.')])
    exchange([], 'pending')
    expect(await find()).toBe(SECOND)
  })

  it('leaves out a plan that was saved after the latest message of the user', async () => {
    exchange([planned(FIRST), text('This is the plan.')])
    exchange([planned(SECOND), text('I changed the plan.')], 'pending')
    expect(await find()).toBe(FIRST)
  })

  it.each(['error', 'paused'] as const)('leaves out a plan from a run that ended as %s', async (status) => {
    exchange([planned(FIRST), text('This is the plan.')])
    exchange([planned(SECOND), text('This is the')], status)
    exchange([], 'pending')
    expect(await find()).toBe(FIRST)
  })

  it('counts no plan when the run saved its last one without saying anything after it', async () => {
    exchange([planned(FIRST), text('This is the plan.'), planned(SECOND)])
    exchange([], 'pending')
    expect(await find()).toBeUndefined()
  })

  it('does not take a message sent while the run was going as an answer to its plan', async () => {
    const run = exchange([planned(FIRST), text('This is the plan.')])
    const during = save({ role: 'user', status: 'success', data: { parts: [text('Skip the PDFs')] } })
    agentSessionMessageService.linkReply(SESSION_ID, [during.id], run)
    expect(await find()).toBeUndefined()
  })

  it('does not take a message from another session or from background work as the answer of the user', async () => {
    exchange([planned(FIRST), text('This is the plan.')])
    exchange([], 'pending', { wakeupKind: 'mcp-task' })
    expect(await find()).toBeUndefined()

    const delivered = save({ role: 'user', status: 'success', data: { parts: [text('Go ahead')] } })
    const address = { agentId: 'agent', sessionId: 'other' }
    const snapshot = { agentName: 'Agent', sessionName: 'Other' }
    dbh.db
      .update(agentSessionMessageTable)
      .set({
        delivery: {
          version: 1,
          sender: address,
          receiver: { agentId: 'agent', sessionId: SESSION_ID },
          senderSnapshot: snapshot,
          receiverSnapshot: snapshot,
          replyPolicy: 'none',
          sourceMessageId: null,
          outcome: null,
          error: null,
          statusAt: new Date(0).toISOString()
        },
        deliveryStatus: 'consumed'
      })
      .where(eq(agentSessionMessageTable.id, delivered.id))
      .run()
    expect(agentSessionMessageService.getSessionMessage(SESSION_ID, delivered.id).delivery).toBeTruthy()
    expect(await find()).toBeUndefined()
  })

  // Catches a model that prints the line itself, so that a plan nobody saw could be applied.
  it.each([
    ['a shell command that is not a call of the script', shell(`cat notes.txt # ${PLAN_CALL}`, LINE)],
    ['another tool that takes a command', { ...shell(PLAN_CALL, LINE), toolName: 'write' } as CherryMessagePart],
    ['the reply', text(LINE)]
  ])('does not take the line from %s', async (_, part) => {
    exchange([part, text('This is the plan.')])
    exchange([], 'pending')
    expect(await find()).toBeUndefined()
  })
})
