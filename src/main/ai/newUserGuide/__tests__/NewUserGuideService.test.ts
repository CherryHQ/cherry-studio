import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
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
import { LATEST_PRIVACY_POLICY_VERSION } from '@shared/utils/constants'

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
  const fetchConfig = vi.fn<typeof fetch>()

  beforeEach(async () => {
    // Nothing has to be set or reached for the guide to start.
    vi.stubEnv('CS_NEW_USER_GUIDE', undefined)
    vi.stubGlobal('fetch', fetchConfig.mockReset().mockRejectedValue(new TypeError('fetch failed')))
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
    vi.unstubAllGlobals()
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
    await service.prepare()
    await service.greet(sessionId)
  }
  const restart = async () => {
    BaseService.resetInstances()
    service = new NewUserGuideService()
    await service._doInit()
  }
  /** What the tool gate does when it lets a direct call of the script run. */
  const recognize = (parts: CherryMessagePart[]) => {
    for (const part of parts) if (part.type === 'dynamic-tool') noteFileTasksCall(sessionId, part.toolCallId, 'report')
  }
  /** What the send path does once it has stored the message. */
  const accept = () => {
    if (application.get('DbService').withWriteTx((tx) => acceptNewUserGuideSendTx(tx, sessionId)))
      service.reportFirstSend(sessionId)
  }
  /** A message of the user as the send path stores it, and the reply of its run. */
  const send = (parts: CherryMessagePart[], status: 'success' | 'error' | 'paused' = 'success', recognized = parts) => {
    recognize(recognized)
    accept()
    finish(parts, status)
  }
  const finish = (parts: CherryMessagePart[], status: 'success' | 'error' | 'paused' = 'success') => {
    const save = (message: Parameters<typeof agentSessionMessageService.saveMessage>[0]['message']) =>
      agentSessionMessageService.saveMessage({ sessionId, message })
    save({ role: 'user', status: 'success', data: { parts: [text('Go')] } })
    const reply = save({ role: 'assistant', status, data: { parts } })
    finishTurn({ sessionId, assistantMessageId: reply.id })
  }

  describe('greeting (AC1)', () => {
    it('greets once in the first conversation of Cherry Assistant and offers four choices', async () => {
      await service.prepare()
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

    it('stays away when it is turned off', async () => {
      vi.stubEnv('CS_NEW_USER_GUIDE', '0')
      await service.prepare()
      expect(service.getView(sessionId)).toBeNull()
    })

    it('stays away when the assigned model cannot call tools', async () => {
      assignModel(PLAIN_MODEL)
      await service.prepare()
      expect(service.getView(sessionId)).toBeNull()
    })

    // The promise about file contents is kept by the approval gate of the built-in runtime only.
    it('stays away from an Agent that runs on another runtime', async () => {
      dbh.db.update(agentTable).set({ type: 'claude-code' }).run()
      await service.prepare()
      expect(service.getView(sessionId)).toBeNull()
    })

    it('says nothing when the model was changed to one without tools before the greeting', async () => {
      await service.prepare()
      assignModel(PLAIN_MODEL)
      expect(await service.greet(sessionId)).toMatchObject({ phase: 'ended', choices: [] })
      expect(conversation()).toEqual([])
    })

    it('stays away from a conversation that is already in use', async () => {
      agentSessionMessageService.saveMessage({
        sessionId,
        message: { role: 'user', status: 'success', data: { parts: [text('Hi')] } }
      })
      await service.prepare()
      expect(service.getView(sessionId)).toBeNull()
    })

    it('says nothing when the user wrote before the greeting', async () => {
      await service.prepare()
      agentSessionMessageService.saveMessage({
        sessionId,
        message: { role: 'user', status: 'success', data: { parts: [text('Hi')] } }
      })
      expect(await service.greet(sessionId)).toMatchObject({ phase: 'ended', choices: [] })
      expect(conversation()).toEqual([{ role: 'user', isGuideLine: false, text: 'Hi' }])
    })
  })

  // A line that changes in English keeps its old translations until somebody replaces them.
  describe('preset lines in every language', () => {
    const locales = Object.entries(
      import.meta.glob<Record<string, string>>('../../../i18n/locales/*.json', { eager: true, import: 'default' })
    ).map(([path, lines]) => ({ locale: path.replace(/^.*\/|\.json$/g, ''), lines }))

    it.each(locales)('introduces the assistant and splits the task replies in $locale', ({ lines }) => {
      for (const kind of ['', '_tidy', '_invoices', '_rename', '_invoices_rename'])
        expect(lines[`new_user_guide.greeting${kind}`]).toContain('Cherry Assistant')
      for (const task of ['tidy', 'invoices', 'rename'])
        expect(lines[`new_user_guide.reply.${task}`].split('\n\n')).toHaveLength(3)
    })
  })

  describe('the remote switch', () => {
    /** What the public community configuration says about the guide. */
    const configure = (guide: unknown) =>
      fetchConfig.mockResolvedValue(Response.json({ configs: { new_user_guide: guide } }))

    it('turns the whole guide off', async () => {
      configure({ enabled: false })
      await start()
      expect(service.getView(sessionId)).toBeNull()
      expect(conversation()).toEqual([])
    })

    it.each([
      { off: 'tidy', left: ['invoices', 'rename', 'look_around'] },
      { off: 'invoices', left: ['tidy', 'rename', 'look_around'] },
      { off: 'rename', left: ['tidy', 'invoices', 'look_around'] }
    ] as const)('turns $off off on its own', async ({ off, left }) => {
      configure({ tasks: { [off]: false } })
      await start()
      expect(choicesOf()).toEqual(left)
      expect(service.getView(sessionId)?.drafts).not.toHaveProperty(off)
      expect(await choose(off)).toBe(false)
    })

    const INTRO = "Hi, I'm Cherry Assistant, your helper in Cherry Studio."
    const FILES = "When something needs doing with your files, just tell me, and I'll do it right on your computer."
    const DOWNLOADS = `${INTRO} ${FILES} Shall we tidy your Downloads folder first?`
    it.each([
      {
        off: [],
        says: `${INTRO} Tidying folders, making spreadsheets, renaming files in bulk: just tell me, and I'll do it right on your computer. Shall we tidy your Downloads folder first?`
      },
      { off: ['invoices'], says: DOWNLOADS },
      { off: ['rename'], says: DOWNLOADS },
      { off: ['invoices', 'rename'], says: DOWNLOADS },
      {
        off: ['tidy'],
        says: `${INTRO} Turning invoices into a sheet or renaming a batch of files: just tell me, and I'll do it right on your computer. Which one first?`
      },
      { off: ['tidy', 'rename'], says: `${INTRO} ${FILES} Do you have invoices to put in a sheet?` },
      { off: ['tidy', 'invoices'], says: `${INTRO} ${FILES} Do you have a batch of files to rename?` }
    ])('introduces itself and names only tasks that are there when $off is off', async ({ off, says }) => {
      configure({ tasks: Object.fromEntries(off.map((task) => [task, false])) })
      await start()
      expect(conversation().map((line) => line.text)).toEqual([says])
    })

    it.each([
      { tasks: {}, says: DOWNLOADS },
      { tasks: { tidy: false }, says: `${INTRO} ${FILES} Do you have a batch of files to rename?` }
    ])('does not mention invoices where PDF conversion is missing: $tasks', async ({ tasks, says }) => {
      platform.isWinArm64 = true
      configure({ tasks })
      await start()
      expect(conversation()[0].text).toBe(says)
    })

    it.each([
      { task: 'tidy', off: ['invoices', 'rename'], left: [] },
      { task: 'invoices', off: ['tidy', 'rename'], left: ['choose_invoices'] },
      { task: 'rename', off: ['tidy', 'invoices'], left: ['choose_folder'] }
    ] as const)('offers nothing else when only $task is on', async ({ task, off, left }) => {
      configure({ tasks: Object.fromEntries(off.map((name) => [name, false])) })
      await start()
      expect(await choose(task)).toBe(true)
      expect(choicesOf()).toEqual(left)
      expect(await choose('something_else')).toBe(false)
      expect(conversation()).toHaveLength(3)
    })

    it('does not greet when none of the tasks is left on this computer', async () => {
      platform.isWinArm64 = true
      configure({ enabled: true, tasks: { tidy: false, rename: false } })
      await start()
      expect(service.getView(sessionId)).toBeNull()
    })

    it.each([
      ['is offline', () => Promise.reject(new TypeError('fetch failed'))],
      ['gets an error', () => Promise.resolve(new Response(null, { status: 503 }))],
      ['gets something else', () => Promise.resolve(new Response('<html>'))],
      ['finds no entry', () => Promise.resolve(Response.json({ configs: { experiments: {} } }))],
      [
        'cannot understand the entry',
        () => Promise.resolve(Response.json({ configs: { new_user_guide: { enabled: 'no', tasks: [0] } } }))
      ],
      ['finds null', () => Promise.resolve(Response.json({ configs: { new_user_guide: null } }))]
    ])('leaves everything on when the app %s', async (_case, respond) => {
      fetchConfig.mockImplementation(respond)
      await start()
      expect(conversation()).toHaveLength(1)
      expect(choicesOf()).toEqual(['tidy', 'invoices', 'rename', 'look_around'])
    })

    it('greets after two seconds at most when the server never answers', async () => {
      fetchConfig.mockImplementation(
        (_url, init) =>
          new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))
      )
      await Promise.race([
        start(),
        new Promise((_resolve, reject) => setTimeout(() => reject(new Error('still waiting')), 2500))
      ])
      expect(choicesOf()).toEqual(['tidy', 'invoices', 'rename', 'look_around'])
    })

    it('needs no consent to usage data', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.privacy.data_collection.enabled', false)
      configure({ enabled: false })
      await start()
      expect(service.getView(sessionId)).toBeNull()
      MockMainPreferenceServiceUtils.resetMocks()
    })

    it('is asked again when the app starts with a guide that waits for its first send', async () => {
      await start()
      await choose('rename')
      configure({ tasks: { rename: false } })
      await restart()
      const { broadcast } = application.get('IpcApiService')
      vi.mocked(broadcast).mockClear()
      await vi.waitFor(() => expect(choicesOf()).toEqual(['tidy', 'invoices', 'look_around']))
      expect(broadcast).toHaveBeenCalledWith('ai.agent.guide.changed', { sessionId })
      expect(service.getView(sessionId)?.task).toBeUndefined()

      configure({ enabled: false })
      await restart()
      await vi.waitFor(() => expect(choicesOf()).toEqual([]))
      // The user has read that file contents are not sent without asking.
      expect(isContentRuleOn(sessionId)).toBe(true)
    })

    it('does not greet when it was turned off before the greeting', async () => {
      await service.prepare()
      configure({ enabled: false })
      await restart()
      expect(await service.greet(sessionId)).toMatchObject({ phase: 'ended', choices: [] })
      expect(conversation()).toEqual([])
    })

    it('leaves a task alone that was already sent', async () => {
      await start()
      await choose('tidy')
      send([plan('tidy'), text('This is the plan.')])
      configure({ enabled: false })
      await restart()
      expect(choicesOf()).toEqual(['go_ahead', 'change', 'leave'])
    })

    // Catches a task that comes back with the next message, whatever that message says.
    it.each<[string, NewUserGuideStepChoice[], object]>([
      ['the whole guide', ['invoices'], { phase: 'ended', choices: [] }],
      ['the whole guide, after ×', ['invoices', 'dismiss'], { phase: 'ended', choices: [] }],
      // The user has read that file contents are not sent without asking, and needs a way to end that.
      [
        'a promise about file contents',
        ['rename'],
        { phase: 'working', choices: [expect.objectContaining({ id: 'leave' })] }
      ]
    ])('does not start a task that was turned off before its first send: %s', async (_case, choices, view) => {
      await start()
      for (const choice of choices) await choose(choice)
      configure({ enabled: false })
      await restart()
      await vi.waitFor(() => expect(readNewUserGuideProgress(dbh.db)?.task).toBeUndefined())
      send([text('What can you do?')])
      expect(service.getView(sessionId)).toMatchObject(view)
      expect(isContentRuleOn(sessionId)).toBe(choices.includes('rename'))
    })

    it.each<[string, NewUserGuideStepChoice[]]>([
      ['before the greeting', []],
      ['after a pick', ['rename']]
    ])('is not asked when the guide is turned off on this computer, also %s', async (_case, choices) => {
      vi.stubEnv('CS_NEW_USER_GUIDE', '0')
      await start()
      expect(service.getView(sessionId)).toBeNull()
      expect(fetchConfig).not.toHaveBeenCalled()

      vi.stubEnv('CS_NEW_USER_GUIDE', undefined)
      await service.prepare()
      if (choices.length) await service.greet(sessionId)
      for (const choice of choices) await choose(choice)
      const before = conversation()
      fetchConfig.mockClear()
      vi.stubEnv('CS_NEW_USER_GUIDE', '0')
      await restart()
      expect(await service.greet(sessionId)).toMatchObject({ choices: [], drafts: {} })
      expect(service.getView(sessionId)?.task).toBeUndefined()
      expect(conversation()).toEqual(before)
      expect(fetchConfig).not.toHaveBeenCalled()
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
      await reopened.prepare()
      expect(reopened.getView(sessionId)?.choices.map(({ id }) => id)).toEqual(['something_else'])
      expect(conversation()).toHaveLength(3)
    })

    it.each(['look_around', 'dismiss'] as const)('removes the choices for good on %s', async (choice) => {
      await start()
      await choose(choice)
      await service.prepare()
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
      await service.prepare()
      expect(service.getView(next.id)).toBeNull()
      expect(readNewUserGuideProgress(dbh.db)?.phase).toBe('ended')
    })

    // Catches a task that the user never sent, but that counts as sent once the conversation was closed.
    it.each([[[]], [['tidy']]] as const)('starts nothing after a restore (picked: %j)', async (picks) => {
      await start()
      for (const pick of picks) await choose(pick)
      agentSessionService.delete(sessionId)
      agentSessionService.restore(sessionId)
      send([text('Sure.')])
      expect(service.getView(sessionId)).toMatchObject({ phase: 'ended', choices: [], isTaskSent: false })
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
        // The history is JSON in a JSON text, so a line break in a preset line arrives escaped.
        const sent = JSON.stringify(await readSessionHistory(sessionId, id)).replace(/\\+n/g, '\n')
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
      await new NewUserGuideService().prepare()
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

  describe('usage events (AC15)', () => {
    const events = vi.fn()
    const consent = (isGiven: boolean) => {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.privacy.data_collection.enabled', isGiven)
      MockMainPreferenceServiceUtils.setPreferenceValue('app.privacy.policy_version', LATEST_PRIVACY_POLICY_VERSION)
    }
    const reported = () => events.mock.calls.map(([event]) => event)
    /** What the tool gate does when the user answers the card of a direct call of the script. */
    const answer = (isApproved: boolean, command = 'apply') =>
      service.reportCardAnswer(sessionId, `${SCRIPT} ${command} --plan 1`, isApproved)
    const undone = shell('undo --plan 1', { ok: true, command: 'undo', put_back: 2 })

    beforeEach(() => {
      events.mockReset().mockResolvedValue(undefined)
      MockApplicationUtils.setService('AnalyticsService', { trackNewUserGuide: events })
      consent(true)
    })
    afterEach(() => MockMainPreferenceServiceUtils.resetMocks())

    it('says which choices were made and which steps happened, in order and nothing else', async () => {
      await start()
      await choose('rename')
      service.reportAction(sessionId, 'choose_folder')
      send([plan('rename'), text('Old and new names of report.pdf.')])
      service.reportAction(sessionId, 'change')
      answer(false)
      send([text('I stopped.')])
      send([plan('rename'), text('The new names.')])
      service.reportAction(sessionId, 'go_ahead')
      answer(true)
      send([applied(), text('Done.')])
      answer(true, 'undo')
      send([undone, text('Everything is back.')])

      expect(reported()).toEqual([
        { step: 'greeting_shown' },
        { choice: 'rename' },
        { choice: 'choose_folder' },
        { step: 'first_send' },
        { step: 'plan_shown' },
        { choice: 'change' },
        { step: 'card_denied' },
        { choice: 'go_ahead' },
        { step: 'card_approved' },
        { step: 'result_delivered' },
        { step: 'undone' }
      ])
    })

    // The number of rounds would tell how many files the user has.
    it('sends each of them once, also after a restart', async () => {
      await start()
      await choose('tidy')
      await choose('something_else')
      await choose('tidy')
      send([plan('tidy'), text('Round one.')])
      answer(true)
      send([applied(500), plan('tidy'), text('Round two.')])
      const before = reported().length
      await restart()
      answer(true)
      send([applied(200), plan('tidy'), text('Round three.')])
      expect(reported()).toHaveLength(before)
      const names = reported().map((event) => event.choice ?? event.step)
      expect(new Set(names).size).toBe(names.length)
    })

    it('reports × and "leave it for now", and later work in the conversation only when it undoes', async () => {
      await start()
      await choose('tidy')
      await choose('dismiss')
      send([plan('tidy'), text('This is the plan.')])
      await choose('leave')
      expect(reported()).toEqual(expect.arrayContaining([{ step: 'closed' }, { choice: 'leave' }]))
      const before = reported().length
      answer(true)
      send([applied(), text('Done after all.')])
      expect(reported()).toHaveLength(before)
      send([undone, text('Back.')])
      expect(reported().slice(before)).toEqual([{ step: 'undone' }])
    })

    it.each([true, false])('goes by the consent when a card is answered (approved: %s)', async (isApproved) => {
      await start()
      await choose('tidy')
      send([plan('tidy'), text('This is the plan.')])
      consent(false)
      answer(isApproved)
      consent(true)
      const before = reported().length
      send([applied(), text('Done.')])
      expect(reported().slice(before)).toEqual([{ step: 'result_delivered' }])
    })

    it('says nothing about a card of an undo, or one before the task was sent', async () => {
      await start()
      await choose('tidy')
      const before = reported().length
      answer(true)
      expect(reported()).toHaveLength(before)
      accept()
      answer(true, 'undo')
      answer(false, 'undo')
      expect(reported().slice(before)).toEqual([{ step: 'first_send' }])
    })

    it('takes a last round without changes for the end of the task that was applied before', async () => {
      await start()
      await choose('tidy')
      send([nothingToDo(), text('Nothing to change.')])
      send([applied(500), text('500 are left. Go on?')])
      expect(reported()).not.toContainEqual({ step: 'result_delivered' })
      send([nothingToDo(), text('Nothing else to change.')])
      expect(reported().at(-1)).toEqual({ step: 'result_delivered' })
    })

    it('takes an undo between two rounds for no result and no end of the task', async () => {
      await start()
      await choose('tidy')
      send([applied(500), plan('tidy'), text('Round two.')])
      send([undone, text('Put back.')])
      expect(reported()).toContainEqual({ step: 'undone' })
      expect(reported()).not.toContainEqual({ step: 'result_delivered' })
      expect(service.getView(sessionId)?.phase).toBe('working')
    })

    it('says nothing about a call that did not run as the script', async () => {
      await start()
      await choose('tidy')
      const before = reported().length
      const parts = [plan('tidy'), undone, applied(), text('Done.')]
      send(parts, 'success', [])
      expect(reported().slice(before)).toEqual([{ step: 'first_send' }])
    })

    it.each([['tidy'], []] as const)(
      'never makes up for a first send that was made without consent (picked: %s)',
      async (...picked) => {
        await start()
        for (const task of picked) await choose(task)
        const before = reported()
        consent(false)
        send([text('Which folder?')])
        await choose('dismiss')
        consent(true)
        send([text('Something else entirely.')])
        expect(reported()).toEqual(before)
      }
    )

    it('reports no first send for a conversation that came back from the trash', async () => {
      await start()
      const before = reported().length
      agentSessionService.delete(sessionId)
      agentSessionService.restore(sessionId)
      send([text('Sure.')])
      expect(reported()).toHaveLength(before)
    })

    it('goes by the consent at the first send, not at the end of its run', async () => {
      await start()
      consent(false)
      accept()
      consent(true)
      finish([text('Done.')])
      expect(reported()).toEqual([{ step: 'greeting_shown' }])
    })

    it('reports the first send of a user who closed the guide without picking a task', async () => {
      await start()
      await choose('dismiss')
      send([text('Hello.')])
      send([text('Hello again.')])
      expect(reported()).toEqual([{ step: 'greeting_shown' }, { step: 'closed' }, { step: 'first_send' }])
    })

    it('reads a reply only while it can still tell something', async () => {
      const read = vi.spyOn(agentSessionMessageService, 'getSessionMessage')
      const readsOf = (parts: CherryMessagePart[]) => {
        read.mockClear()
        send(parts)
        return read.mock.calls.length
      }
      await start()
      await choose('tidy')
      consent(false)
      expect(readsOf([plan('tidy'), text('This is the plan.')])).toBe(0)
      consent(true)
      expect(readsOf([applied(), text('Done.')])).toBe(1)
      expect(service.getView(sessionId)?.phase).toBe('ended')

      expect(readsOf([text('Something else entirely.')])).toBe(0)
      expect(readsOf([undone, text('Back.')])).toBe(1)
      expect(reported()).toContainEqual({ step: 'undone' })
      expect(readsOf([{ ...undone, toolCallId: 'again' } as CherryMessagePart, text('Back again.')])).toBe(0)
      read.mockRestore()
    })

    it('ignores a user who was never greeted', async () => {
      await service.prepare()
      send([plan('tidy'), text('The user wrote first.')])
      expect(reported()).toEqual([])
    })

    it('ignores choices that are not on offer, that came too late or that belong to another conversation', async () => {
      await start()
      const { step } = service.getView(sessionId)!
      await choose('rename')
      const before = reported().length
      expect(await service.choose(sessionId, step, 'tidy')).toBe(false)
      service.reportAction(sessionId, 'go_ahead')
      service.reportAction('another-session', 'choose_folder')
      expect(reported()).toHaveLength(before)
    })

    it('sends and records nothing without consent', async () => {
      consent(false)
      await start()
      await choose('tidy')
      send([plan('tidy'), text('This is the plan.')])
      service.reportAction(sessionId, 'go_ahead')
      expect(reported()).toEqual([])
      expect(readNewUserGuideProgress(dbh.db)?.reported).toBeUndefined()
    })

    it('does not make a visible choice stale or break the guide when an event fails', async () => {
      events.mockImplementation(() => {
        throw new Error('unavailable')
      })
      await start()
      const { step } = service.getView(sessionId)!
      expect(await service.choose(sessionId, step, 'rename')).toBe(true)
      const next = service.getView(sessionId)!.step
      service.reportAction(sessionId, 'choose_folder')
      expect(events).toHaveBeenLastCalledWith({ choice: 'choose_folder' })
      expect(service.getView(sessionId)!.step).toBe(next)
    })
  })

  it('names the task whose text belongs in the composer until it is sent or put aside', async () => {
    await start()
    expect(service.getView(sessionId)?.task).toBeUndefined()
    await choose('tidy')
    expect(service.getView(sessionId)?.task).toBe('tidy')
    await choose('something_else')
    expect(service.getView(sessionId)?.task).toBeUndefined()
    await choose('rename')
    send([text('Which folder?')])
    expect(service.getView(sessionId)?.task).toBeUndefined()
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
