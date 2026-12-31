import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentSessionMessageHandlers } from '@data/api/handlers/agentSessionMessages'
import { agentTable } from '@data/db/schemas/agent'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { CherryAssistantSeeder } from '@data/db/seeding/seeders/cherryAssistantSeeder'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { acceptNewUserGuideSendTx, readNewUserGuideProgress } from '@data/services/newUserGuideProgress'
import type { AgentSessionTurnTerminalEvent } from '@main/ai/agentSession/AgentSessionRuntimeService'
import { readSessionHistory } from '@main/ai/agentSession/sessionHistory'
import { previewSessionTransition, resolveTurnHandover } from '@main/ai/agentSession/sessionTransition'
import { isContentRuleOn } from '@main/ai/toolApproval/contentRule'
import { BaseService } from '@main/core/lifecycle'
import { t } from '@main/i18n'
import type { NewUserGuideStepChoice } from '@shared/ai/newUserGuide'
import type { CherryMessagePart } from '@shared/data/types/message'
import { createUniqueModelId, MODEL_CAPABILITY } from '@shared/data/types/model'

import { noteFileTasksCall } from '../fileTasksOutcome'
import { NewUserGuideService } from '../NewUserGuideService'

const platform = vi.hoisted(() => ({ isWinArm64: false }))
vi.mock('@main/core/platform', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  get isWinArm64() {
    return platform.isWinArm64
  }
}))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: vi.fn() }))

const TOOL_MODEL = createUniqueModelId('demo', 'tools')
const PLAIN_MODEL = createUniqueModelId('demo', 'plain')
const SCRIPT = "bun '/skills/cherry-file-tasks/scripts/file-tasks.mjs'"

const text = (value: string): CherryMessagePart => ({ type: 'text', text: value })
/** The script exits with 1 unless the result is `ok`, and the runtime stores that as a failed call. */
const shell = (command: string, result: { ok: boolean; [key: string]: unknown }): CherryMessagePart => {
  const call = {
    type: 'dynamic-tool' as const,
    toolName: 'bash',
    toolCallId: command,
    input: { command: `${SCRIPT} ${command}` }
  }
  const output = JSON.stringify(result)
  return result.ok
    ? { ...call, state: 'output-available', output: { content: [{ type: 'text', text: output }], isError: false } }
    : {
        ...call,
        state: 'output-error',
        errorText: `${output}\n\n<harness>\n[error] Command exited with code 1\n</harness>`
      }
}
const plan = (task: 'tidy' | 'rename') =>
  shell('plan --scan 1', { ok: true, command: 'plan', plan: '1'.repeat(32), task, files: 2 })
const applied = (remaining?: number) => shell('apply --plan 1', { ok: true, command: 'apply', moved: 2, remaining })
const nothingToDo = (remaining?: number) =>
  shell(`plan --scan ${remaining}`, {
    ok: false,
    error: 'nothing_to_do',
    ...(remaining && { remaining, next: { next_round: `${SCRIPT} scan --after 1` } })
  })

describe('NewUserGuideService', () => {
  const dbh = setupTestDatabase()
  let service: NewUserGuideService
  let sessionId: string
  let isRunning: boolean
  let finishTurn: (event: Pick<AgentSessionTurnTerminalEvent, 'sessionId' | 'assistantMessageId'>) => void
  let becomeIdle: () => void

  beforeEach(async () => {
    vi.stubEnv('CS_NEW_USER_GUIDE', '1')
    BaseService.resetInstances()
    MockApplicationUtils.setService('AiStreamManager', {
      withDispatchLock: (_topicId: string, run: () => Promise<unknown>) => run()
    })
    isRunning = false
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getSessionBusyState: () => ({ busy: isRunning }),
      onTurnTerminal: (listener: (event: unknown) => void) => {
        finishTurn = (event) => listener({ ...event, boundary: 'turn' })
        return { dispose: vi.fn() }
      },
      onRuntimeIdle: (listener: (event: unknown) => void) => {
        becomeIdle = () => listener({ sessionId })
        return { dispose: vi.fn() }
      }
    })
    const model = { providerId: 'demo', supportsStreaming: true, orderKey: 'a0' }
    dbh.db.insert(userProviderTable).values({ providerId: 'demo', name: 'Demo', isEnabled: true, orderKey: 'a0' }).run()
    dbh.db
      .insert(userModelTable)
      .values([
        { ...model, id: TOOL_MODEL, modelId: 'tools', name: 'Tools', capabilities: [MODEL_CAPABILITY.FUNCTION_CALL] },
        { ...model, id: PLAIN_MODEL, modelId: 'plain', name: 'Plain', capabilities: [], orderKey: 'a1' }
      ])
      .run()
    new CherryAssistantSeeder().run(dbh.db)
    assignModel(TOOL_MODEL)
    sessionId = agentSessionService.getLatestActive()!.id
    service = new NewUserGuideService()
    await service._doInit()
  })

  afterEach(() => {
    platform.isWinArm64 = false
    MockApplicationUtils.resetServices()
    vi.unstubAllEnvs()
  })

  const assignModel = (model: string) => dbh.db.update(agentTable).set({ model }).run()
  const choicesOf = () => service.getView(sessionId)?.choices.map(({ id }) => id)
  const choose = (choice: NewUserGuideStepChoice) => service.choose(sessionId, service.getView(sessionId)!.step, choice)
  const conversation = () =>
    agentSessionMessageService
      .listSessionMessages(sessionId, { limit: 50 })
      .items.toReversed()
      .map(({ role, data }) => ({
        role,
        isGuideLine: data.guideLine === true,
        text: data.parts?.map((part) => (part.type === 'text' ? part.text : `[${part.type}]`)).join('')
      }))
  const start = async () => {
    service.prepare()
    await service.greet(sessionId)
  }
  /** What the tool gate does when it lets a direct call of the script run. */
  const recognize = (parts: CherryMessagePart[]) => {
    for (const part of parts) if (part.type === 'dynamic-tool') noteFileTasksCall(sessionId, part.toolCallId, 'report')
  }
  /** A message of the user as the send path stores it, and the reply of its run. */
  const send = (parts: CherryMessagePart[], status: 'success' | 'error' | 'paused' = 'success', recognized = parts) => {
    recognize(recognized)
    application.get('DbService').withWriteTx((tx) => acceptNewUserGuideSendTx(tx, sessionId))
    const save = (message: Parameters<typeof agentSessionMessageService.saveMessage>[0]['message']) =>
      agentSessionMessageService.saveMessage({ sessionId, message })
    save({ role: 'user', status: 'success', data: { parts: [text('Go')] } })
    const reply = save({ role: 'assistant', status, data: { parts } })
    finishTurn({ sessionId, assistantMessageId: reply.id })
  }

  describe('greeting (AC1)', () => {
    it('greets once in the first conversation of Cherry Assistant and offers four choices', async () => {
      service.prepare()
      expect(service.getView(sessionId)).toMatchObject({ phase: 'pending', choices: [] })
      expect(conversation()).toEqual([])

      await service.greet(sessionId)
      await service.greet(sessionId)

      expect(conversation()).toEqual([{ role: 'assistant', isGuideLine: true, text: t('new_user_guide.greeting') }])
      expect(choicesOf()).toEqual(['tidy', 'invoices', 'rename', 'look_around'])
    })

    it('leaves out invoices where PDF conversion is missing', async () => {
      platform.isWinArm64 = true
      await start()
      expect(choicesOf()).toEqual(['tidy', 'rename', 'look_around'])
      expect(await choose('invoices')).toBe(false)
    })

    it('stays away when the switch is off', () => {
      vi.stubEnv('CS_NEW_USER_GUIDE', '')
      service.prepare()
      expect(service.getView(sessionId)).toBeNull()
    })

    it('stays away when the assigned model cannot call tools', () => {
      assignModel(PLAIN_MODEL)
      service.prepare()
      expect(service.getView(sessionId)).toBeNull()
    })

    // The promise about file contents is kept by the approval gate of the built-in runtime only.
    it('stays away from an Agent that runs on another runtime', () => {
      dbh.db.update(agentTable).set({ type: 'claude-code' }).run()
      service.prepare()
      expect(service.getView(sessionId)).toBeNull()
    })

    it('says nothing when the model was changed to one without tools before the greeting', async () => {
      service.prepare()
      assignModel(PLAIN_MODEL)
      expect(await service.greet(sessionId)).toMatchObject({ phase: 'ended', choices: [] })
      expect(conversation()).toEqual([])
    })

    it('stays away from a conversation that is already in use', () => {
      agentSessionMessageService.saveMessage({
        sessionId,
        message: { role: 'user', status: 'success', data: { parts: [text('Hi')] } }
      })
      service.prepare()
      expect(service.getView(sessionId)).toBeNull()
    })

    it('says nothing when the user wrote before the greeting', async () => {
      service.prepare()
      agentSessionMessageService.saveMessage({
        sessionId,
        message: { role: 'user', status: 'success', data: { parts: [text('Hi')] } }
      })
      expect(await service.greet(sessionId)).toMatchObject({ phase: 'ended', choices: [] })
      expect(conversation()).toEqual([{ role: 'user', isGuideLine: false, text: 'Hi' }])
    })
  })

  describe('choices before the first send (AC2, AC4)', () => {
    it('answers a task with its preset line and offers its picker', async () => {
      await start()
      expect(await choose('invoices')).toBe(true)
      expect(conversation().slice(1)).toEqual([
        { role: 'user', isGuideLine: true, text: t('new_user_guide.choice.invoices') },
        { role: 'assistant', isGuideLine: true, text: t('new_user_guide.reply.invoices') }
      ])
      expect(choicesOf()).toEqual(['choose_invoices', 'something_else'])

      await choose('something_else')
      expect(choicesOf()).toEqual(['tidy', 'invoices', 'rename', 'look_around'])
      await choose('rename')
      expect(choicesOf()).toEqual(['choose_folder', 'something_else'])
    })

    it('ignores a second click on a step that has passed', async () => {
      await start()
      const { step } = service.getView(sessionId)!
      expect(await service.choose(sessionId, step, 'tidy')).toBe(true)
      // The same four choices are back, but another window may still show the first step.
      await choose('something_else')
      expect(await service.choose(sessionId, step, 'rename')).toBe(false)
      expect(conversation()).toHaveLength(5)
    })

    it('keeps the current choices after the app was closed midway', async () => {
      await start()
      await choose('tidy')
      BaseService.resetInstances()
      const reopened = new NewUserGuideService()
      reopened.prepare()
      expect(reopened.getView(sessionId)?.choices.map(({ id }) => id)).toEqual(['something_else'])
      expect(conversation()).toHaveLength(3)
    })

    it.each(['look_around', 'dismiss'] as const)('removes the choices for good on %s', async (choice) => {
      await start()
      await choose(choice)
      service.prepare()
      await service.greet(sessionId)
      expect(service.getView(sessionId)).toMatchObject({ phase: 'ended', choices: [], drafts: {} })
      expect(conversation()).toHaveLength(choice === 'dismiss' ? 1 : 3)
    })

    it('removes the choices when the user sends something of their own', async () => {
      await start()
      send([text('Sure.')])
      expect(service.getView(sessionId)).toMatchObject({ phase: 'ended', choices: [], isTaskSent: false })
    })

    it('does not greet again after the conversation was deleted', async () => {
      await start()
      agentSessionService.delete(sessionId)
      const { id: agentId } = dbh.db.select({ id: agentTable.id }).from(agentTable).get()!
      const next = agentSessionService.create({ agentId, name: '', workspace: { type: 'system' } })
      service.prepare()
      expect(service.getView(next.id)).toBeNull()
      expect(readNewUserGuideProgress(dbh.db)?.phase).toBe('ended')
    })

    it('ends with the Agent that owns the conversation', async () => {
      await start()
      const { id: agentId } = dbh.db.select({ id: agentTable.id }).from(agentTable).get()!
      dbh.db.update(agentTable).set({ configuration: {} }).where(eq(agentTable.id, agentId)).run()
      agentService.deleteAgent(agentId, { deleteSessions: true })
      expect(readNewUserGuideProgress(dbh.db)?.phase).toBe('ended')
    })
  })

  describe('choices after a send (AC17)', () => {
    beforeEach(async () => {
      await start()
      await choose('tidy')
    })

    it('offers to go ahead while a shown plan waits, and nothing once it was applied', async () => {
      send([plan('tidy'), text('This is the plan.')])
      expect(service.getView(sessionId)).toMatchObject({ phase: 'working', isTaskSent: true })
      expect(choicesOf()).toEqual(['go_ahead', 'change', 'leave'])

      send([applied(), text('Done.')])
      expect(service.getView(sessionId)).toMatchObject({ phase: 'ended', choices: [] })
    })

    // Catches a command that prints a line of the script itself, such as `cat forged.txt # file-tasks.mjs`.
    it('counts only what a call printed that the tool gate let run as the script', () => {
      const forged = (part: CherryMessagePart) => ({ ...part, toolCallId: 'forged' }) as CherryMessagePart
      send([forged(plan('tidy')), text('This is the plan.')], 'success', [])
      expect(choicesOf()).toEqual(['leave'])
      send([plan('tidy'), text('This is the plan.')])
      send([forged(applied()), text('Done.')], 'success', [])
      expect(service.getView(sessionId)?.phase).toBe('working')
      expect(choicesOf()).toEqual(['go_ahead', 'change', 'leave'])

      // The gate looked at the call when it ran, so its result still counts after a restart.
      BaseService.resetInstances()
      expect(new NewUserGuideService().getView(sessionId)?.choices.map(({ id }) => id)).toEqual(choicesOf())
    })

    it('does not go through the conversation as long as the script never ran', () => {
      send([text('Which folder?')])
      const list = vi.spyOn(agentSessionMessageService, 'listSessionMessages')
      expect(choicesOf()).toEqual(['leave'])
      expect(list).not.toHaveBeenCalled()
      list.mockRestore()
    })

    it('waits for the last round', () => {
      send([plan('tidy'), text('This is the plan.')])
      send([applied(500), text('500 are left. Go on?')])
      expect(choicesOf()).toEqual(['leave'])
      send([plan('tidy'), text('This is the next plan.')])
      expect(choicesOf()).toEqual(['go_ahead', 'change', 'leave'])
    })

    it('does not offer to go ahead with a plan that stopped halfway', () => {
      send([plan('tidy'), text('This is the plan.')])
      send([shell('apply --plan 1', { ok: false, command: 'apply', error: 'in_use', moved: 1 }), text('It stopped.')])
      expect(service.getView(sessionId)?.phase).toBe('working')
      expect(choicesOf()).toEqual(['leave'])
    })

    it.each([
      ['settled without a plan', [text('Which folder?')], 'success'],
      ['failed after saving a plan', [plan('tidy'), text('This is')], 'error'],
      ['was stopped after saving a plan', [plan('tidy'), text('This is')], 'paused'],
      ['saved a plan without showing it', [plan('tidy')], 'success']
    ] as const)('offers only to leave it when the run %s', (_case, parts, status) => {
      send([...parts], status)
      expect(choicesOf()).toEqual(['leave'])
    })

    it('keeps the choices of a shown plan across later messages that settle nothing', () => {
      send([plan('tidy'), text('This is the plan.')])
      for (let index = 0; index < 12; index++) send([text('It moves two files.')])
      expect(choicesOf()).toEqual(['go_ahead', 'change', 'leave'])
      send([nothingToDo(), text('That would change nothing.')])
      expect(choicesOf()).toEqual(['go_ahead', 'change', 'leave'])
    })

    it('keeps the choices of a shown plan when a second one in the same reply changes nothing', () => {
      send([plan('tidy'), nothingToDo(), text('This is the plan.')])
      expect(choicesOf()).toEqual(['go_ahead', 'change', 'leave'])
    })

    it('ends when the user leaves it for now', async () => {
      send([plan('tidy'), text('This is the plan.')])
      expect(await choose('leave')).toBe(true)
      expect(service.getView(sessionId)).toMatchObject({ phase: 'ended', choices: [] })
    })
  })

  describe('a conversation that holds only preset lines (AC5, AC6)', () => {
    const handover = (userMessageId: string) => {
      const agent = agentService.getAgent(agentSessionService.getById(sessionId).agentId!)!
      return resolveTurnHandover(dbh.db, {
        sessionId,
        userMessageId,
        agent,
        target: { kind: 'pi-durable', agentId: agent.id, agentUpdatedAt: agent.updatedAt }
      })
    }
    const save = (role: 'user' | 'assistant', value: string, status: 'success' | 'paused' | 'error' = 'success') =>
      agentSessionMessageService.saveMessage({
        sessionId,
        message: { role, status, data: { parts: [text(value)] } }
      }).id

    beforeEach(async () => {
      await start()
      await choose('tidy')
    })

    it('is still a new conversation', () => {
      expect(agentSessionMessageService.hasSessionMessages(sessionId)).toBe(false)
      expect(agentSessionMessageService.countSessionUserTurns(sessionId)).toBe(0)
      expect(() => agentSessionService.assertWorkspaceChangeAllowed(sessionId)).not.toThrow()

      save('user', 'Go')
      expect(agentSessionMessageService.hasSessionMessages(sessionId)).toBe(true)
      expect(agentSessionMessageService.countSessionUserTurns(sessionId)).toBe(1)
      expect(() => agentSessionService.assertWorkspaceChangeAllowed(sessionId)).toThrow()
    })

    it('offers no edit or fork of a preset line', async () => {
      const page = await agentSessionMessageHandlers['/agent-sessions/:sessionId/messages'].GET({
        params: { sessionId },
        query: { limit: 10 }
      })
      if (!('items' in page)) throw new Error('Expected a message page')
      expect(page.items).toHaveLength(3)
      for (const { historyActions } of page.items)
        expect(historyActions).toEqual({ fork: 'not_turn_boundary', edit: 'invalid_target' })
    })

    it('hands the preset lines to the model without a handoff notice, also when the first send is retried', async () => {
      expect(await previewSessionTransition(sessionId)).toEqual({ kind: 'none' })

      const first = save('user', 'Go')
      save('assistant', '', 'error')
      const retry = save('user', 'Go again')
      for (const id of [first, retry]) {
        const { history, handoff } = handover(id)
        expect(handoff).toBeUndefined()
        expect(history.kind).toBe('full')
        const sent = JSON.stringify(await readSessionHistory(sessionId, id))
        expect(sent).toContain(t('new_user_guide.greeting'))
        expect(sent).toContain(t('new_user_guide.choice.tidy'))
        expect(sent).toContain(t('new_user_guide.reply.tidy'))
      }
    })

    it.each(['success', 'paused'] as const)('shows the handoff again once a real reply (%s) is there', (status) => {
      save('user', 'Go')
      save('assistant', 'Done.', status)
      expect(handover(save('user', 'And now?')).handoff).toBeDefined()
    })

    it('keeps the marker when a preset line is written again', () => {
      const line = agentSessionMessageService.listSessionMessages(sessionId, { limit: 1 }).items[0]
      agentSessionMessageService.updateSessionMessage(sessionId, line.id, { data: { parts: [text('Changed')] } })
      expect(agentSessionMessageService.getSessionMessage(sessionId, line.id).data.guideLine).toBe(true)
      expect(agentSessionMessageService.hasSessionMessages(sessionId)).toBe(false)
    })
  })

  describe('the content rule (AC19)', () => {
    const accept = () => application.get('DbService').withWriteTx((tx) => acceptNewUserGuideSendTx(tx, sessionId))
    const sheet = shell('sheet --id 1', { ok: true, command: 'sheet', file: '/tmp/Invoices.xlsx' })

    // Each path ends with a send, which may carry any text: rewritten, without the chip, or a kept old draft.
    it.each<[string, NewUserGuideStepChoice[]]>([
      ['tidy', ['tidy']],
      ['rename', ['rename']],
      ['tidy, then invoices', ['tidy', 'something_else', 'invoices']],
      ['tidy, then ×', ['tidy', 'dismiss']],
      ['tidy, then a look around', ['tidy', 'something_else', 'look_around']]
    ])('is on before the first model request after %s', async (_path, choices) => {
      await start()
      for (const choice of choices) await choose(choice)
      // Work can also start without a send, for example a goal.
      expect(isContentRuleOn(sessionId)).toBe(true)
      accept()
      expect(isContentRuleOn(sessionId)).toBe(true)
      expect(isContentRuleOn('another-session')).toBe(false)
    })

    it.each<[string, NewUserGuideStepChoice[]]>([
      ['only invoices were picked', ['invoices']],
      ['no task was picked', ['look_around']],
      ['the guide was closed at once', ['dismiss']]
    ])('stays off when %s', async (_path, choices) => {
      await start()
      for (const choice of choices) await choose(choice)
      accept()
      expect(isContentRuleOn(sessionId)).toBe(false)
    })

    it('outlasts everything that does not finish the task', async () => {
      await start()
      await choose('tidy')
      send([plan('tidy'), text('This is')], 'error')
      expect(isContentRuleOn(sessionId)).toBe(true)
      send([plan('tidy'), text('This is')], 'paused')
      expect(isContentRuleOn(sessionId)).toBe(true)
      send([plan('tidy'), text('This is the plan.')])
      expect(isContentRuleOn(sessionId)).toBe(true)
      send([shell('apply --plan 1', { ok: false, command: 'apply', error: 'in_use' }), text('It stopped.')])
      expect(isContentRuleOn(sessionId)).toBe(true)
      send([applied(500), text('500 are left. Go on?')])
      expect(isContentRuleOn(sessionId)).toBe(true)

      BaseService.resetInstances()
      new NewUserGuideService().prepare()
      expect(isContentRuleOn(sessionId)).toBe(true)
    })

    it.each([
      ['the last round was applied', applied()],
      ['the invoice sheet was delivered', sheet]
    ])('ends once the run settled in which %s', async (_case, part) => {
      await start()
      await choose('tidy')
      accept()
      const reply = agentSessionMessageService.saveMessage({
        sessionId,
        message: { role: 'assistant', status: 'success', data: { parts: [part, text('Done.')] } }
      })
      expect(isContentRuleOn(sessionId)).toBe(true)
      // Another tool, or a command that the user allowed once, can print the same text.
      finishTurn({ sessionId, assistantMessageId: reply.id })
      expect(isContentRuleOn(sessionId)).toBe(true)

      recognize([part])
      finishTurn({ sessionId, assistantMessageId: reply.id })
      expect(isContentRuleOn(sessionId)).toBe(false)
    })

    it.each([
      ['the last round has nothing to change', [nothingToDo(), text('Nothing else to change.')]],
      ['a round is passed over before it', [nothingToDo(300), nothingToDo(), text('Nothing else to change.')]],
      ['the round before it is in the same reply', [applied(300), nothingToDo(), text('Nothing else to change.')]]
    ])('ends after an applied round when %s', async (_case, parts) => {
      await start()
      await choose('tidy')
      send([applied(500), text('500 are left. Go on?')])
      send([plan('tidy'), text('This is the next plan.')])
      expect(isContentRuleOn(sessionId)).toBe(true)
      send(parts)
      expect(service.getView(sessionId)).toMatchObject({ phase: 'ended', choices: [] })
      expect(isContentRuleOn(sessionId)).toBe(false)
    })

    const undone = shell('undo --plan 1', { ok: true, command: 'undo', restored: 2 })
    it.each<[string, () => void]>([
      ['no file was changed yet', () => send([nothingToDo(), text('Nothing to change.')])],
      ['more files are left', () => send([applied(500), nothingToDo(300), text('Go on?')])],
      ['the last round stopped halfway', () => send([applied(500), nothingToDo(), text('Noth')], 'paused')],
      [
        'the round before it did not finish',
        () => send([shell('apply', { ok: false, command: 'apply', remaining: 500 }), nothingToDo(), text('Done.')])
      ],
      ['the files were put back', () => send([applied(500), undone, nothingToDo(), text('Nothing to change.')])],
      [
        'another command printed it',
        () => send([applied(500), nothingToDo(), text('Nothing to change.')], 'success', [applied(500)])
      ]
    ])('stays on when a round has nothing to change but %s', async (_case, run) => {
      await start()
      await choose('tidy')
      run()
      expect(isContentRuleOn(sessionId)).toBe(true)
      expect(choicesOf()).toEqual(['leave'])
    })

    it('outlasts a finished run whose background subagent is still going', async () => {
      await start()
      await choose('tidy')
      isRunning = true
      send([applied(), text('Done.')])
      expect(isContentRuleOn(sessionId)).toBe(true)
      isRunning = false
      becomeIdle()
      expect(isContentRuleOn(sessionId)).toBe(false)
    })

    it.each(['leave', 'dismiss'] as const)('ends on %s after a run, but not while one is going', async (choice) => {
      await start()
      await choose('tidy')
      send([plan('tidy'), text('This is the plan.')])
      isRunning = true
      expect(await choose(choice)).toBe(false)
      expect(isContentRuleOn(sessionId)).toBe(true)
      isRunning = false
      expect(await choose(choice)).toBe(true)
      expect(isContentRuleOn(sessionId)).toBe(false)
      accept()
      expect(isContentRuleOn(sessionId)).toBe(false)
    })

    it('ends with the conversation', async () => {
      await start()
      await choose('tidy')
      accept()
      agentSessionService.delete(sessionId)
      expect(isContentRuleOn(sessionId)).toBe(false)
    })
  })

  it('starts the task when the prefilled text is sent after the choices were closed', async () => {
    await start()
    await choose('rename')
    await choose('dismiss')
    send([plan('rename'), text('Old and new names.')])
    expect(service.getView(sessionId)).toMatchObject({ phase: 'working', isTaskSent: true })
    expect(choicesOf()).toEqual(['go_ahead', 'change', 'leave'])
  })
})
