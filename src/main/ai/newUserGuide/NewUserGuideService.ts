import * as z from 'zod'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import type { DbOrTx } from '@data/db/types'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { modelService } from '@data/services/ModelService'
import {
  isNewUserGuideOver,
  type NewUserGuideProgress,
  readNewUserGuideProgress,
  recordNewUserGuideEventTx,
  writeNewUserGuideProgressTx
} from '@data/services/newUserGuideProgress'
import { providerService } from '@data/services/ProviderService'
import { loggerService } from '@logger'
import { saveMessagesTxWithoutToolMedia } from '@main/ai/agentSession/persistence/AgentSessionMessageWriter'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { isWinArm64 } from '@main/core/platform'
import { t } from '@main/i18n'
import { hasAnalyticsConsent } from '@main/services/analytics/config'
import { getCommunityConfigs } from '@main/services/communityConfig'
import { isAgentModelSelectable } from '@shared/ai/agentRuntimeCapabilities'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import {
  NEW_USER_GUIDE_TASKS,
  type NewUserGuideAction,
  type NewUserGuideChoice,
  type NewUserGuideEvent,
  type NewUserGuideStepChoice,
  type NewUserGuideTask,
  type NewUserGuideView
} from '@shared/ai/newUserGuide'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { isFunctionCallingModel } from '@shared/utils/model'

import { fileTasksStepsOf, readFileTasksOutcome } from './fileTasksOutcome'

const logger = loggerService.withContext('NewUserGuideService')

const SKILL = 'cherry-file-tasks'

const LABELS: Record<NewUserGuideChoice, () => string> = {
  tidy: () => t('new_user_guide.choice.tidy'),
  invoices: () => t('new_user_guide.choice.invoices'),
  rename: () => t('new_user_guide.choice.rename'),
  look_around: () => t('new_user_guide.choice.look_around'),
  something_else: () => t('new_user_guide.choice.something_else'),
  choose_invoices: () => t('new_user_guide.choice.choose_invoices'),
  choose_folder: () => t('new_user_guide.choice.choose_folder'),
  go_ahead: () => t('new_user_guide.choice.go_ahead'),
  change: () => t('new_user_guide.choice.change'),
  leave: () => t('new_user_guide.choice.leave')
}

const DRAFTS: Record<NewUserGuideTask, () => string> = {
  tidy: () => t('new_user_guide.draft.tidy'),
  invoices: () => t('new_user_guide.draft.invoices'),
  rename: () => t('new_user_guide.draft.rename')
}

const REPLIES: Record<Exclude<NewUserGuideStepChoice, 'leave' | 'dismiss'>, () => string> = {
  tidy: () => t('new_user_guide.reply.tidy'),
  invoices: () => t('new_user_guide.reply.invoices'),
  rename: () => t('new_user_guide.reply.rename'),
  look_around: () => t('new_user_guide.reply.look_around'),
  something_else: () => t('new_user_guide.reply.something_else')
}

/** Tells the card of `apply` from the one of `undo`. The tool gate has made sure that the script itself runs. */
const APPLY_COMMAND = /file-tasks\.mjs['"]?\s+apply\b/

/** On by default. `CS_NEW_USER_GUIDE=0` keeps the guide from starting and from going on before its first send. */
const isGuideEnabled = () => process.env.CS_NEW_USER_GUIDE !== '0'

const remoteConfigSchema = z
  .object({ enabled: z.unknown().optional(), tasks: z.record(z.string(), z.unknown()).catch({}) })
  .catch({ tasks: {} })

/**
 * The tasks that `new_user_guide` of the public community configuration leaves on, for example
 * `{ "enabled": true, "tasks": { "rename": false } }`. Only an explicit `false` turns something off.
 */
function readEnabledTasks(config: unknown): readonly NewUserGuideTask[] {
  const { enabled, tasks } = remoteConfigSchema.parse(config)
  return enabled === false ? [] : NEW_USER_GUIDE_TASKS.filter((task) => tasks[task] !== false)
}

/** Owns the preset conversation that greets a user who signed in to Cherry Cloud during onboarding. */
@Injectable('NewUserGuideService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['AgentSessionRuntimeService'])
export class NewUserGuideService extends BaseService {
  /** All of them until the remote configuration says otherwise, so a network problem never hides the guide. */
  private enabledTasks: readonly NewUserGuideTask[] = NEW_USER_GUIDE_TASKS
  private configRead?: Promise<void>

  protected onInit(): void {
    const runtime = application.get('AgentSessionRuntimeService')
    this.registerDisposable(
      runtime.onTurnTerminal(({ assistantMessageId, boundary, sessionId }) => {
        if (boundary === 'turn') this.settle(sessionId, assistantMessageId)
      })
    )
    this.registerDisposable(runtime.onRuntimeIdle(({ sessionId }) => this.settle(sessionId)))
  }

  /** A guide that was left before its first send may show tasks that have been turned off since. */
  protected onReady(): void {
    const progress = readNewUserGuideProgress(application.get('DbService').getDb())
    if (!progress || progress.isTaskSent || (progress.phase === 'ended' && !progress.task)) return
    void this.readRemoteConfig()
      .then(() => this.dropTurnedOffTasks(progress.sessionId))
      .catch((error) => logger.warn('A task that was turned off could not be dropped', error as Error))
  }

  /** The next message of the user, whatever it says, would start the task that was picked last. */
  private async dropTurnedOffTasks(sessionId: string): Promise<void> {
    const offered = this.offeredTasks()
    if (offered.length === NEW_USER_GUIDE_TASKS.length) return
    await this.change(sessionId, (tx, progress) => {
      if (progress.task && !progress.isTaskSent && !offered.includes(progress.task))
        writeNewUserGuideProgressTx(tx, { ...progress, task: undefined, menu: 'tasks' })
      return true
    })
  }

  /** Reads it once until the app is closed and never fails, so the greeting waits for one answer at most. */
  private async readRemoteConfig(): Promise<void> {
    if (!isGuideEnabled()) return
    await (this.configRead ??= getCommunityConfigs()
      .then((configs) => {
        this.enabledTasks = readEnabledTasks(configs.new_user_guide)
      })
      .catch((error) => logger.warn('The remote switch of the new-user guide could not be read', error as Error)))
  }

  // PDF conversion is not available on Windows on ARM.
  private offeredTasks(): NewUserGuideTask[] {
    if (!isGuideEnabled()) return []
    return this.enabledTasks.filter((task) => task !== 'invoices' || !isWinArm64)
  }

  /** Onboarding ended with a Cherry Cloud sign-in: greet the user in Cherry Assistant's first conversation. */
  async prepare(): Promise<void> {
    await this.readRemoteConfig()
    if (!this.offeredTasks().length) return
    const db = application.get('DbService').getDb()
    const agent = agentService.findBuiltinAgentByRoleTx(db, BUILTIN_AGENT_ROLE.ASSISTANT)
    const session = agent && agentSessionService.getLatestActive({ agentId: agent.id })
    if (!session || !canUseTools(agentService.getAgent(agent.id))) return
    const isPrepared = application.get('DbService').withWriteTx((tx) => {
      if (readNewUserGuideProgress(tx) || agentSessionMessageService.hasSessionMessages(session.id)) return false
      writeNewUserGuideProgressTx(tx, {
        phase: 'pending',
        sessionId: session.id,
        menu: 'tasks',
        promisedNoContents: false,
        isTaskSent: false
      })
      return true
    })
    if (isPrepared) this.notifyChanged(session.id)
  }

  getView(sessionId: string): NewUserGuideView | null {
    const progress = readNewUserGuideProgress(application.get('DbService').getDb())
    if (progress?.sessionId !== sessionId) return null
    const offered = this.offeredTasks()
    return {
      phase: progress.phase,
      step: progress.step,
      choices: choicesOf(progress, offered).map((id) => ({ id, label: labelOf(id, progress) })),
      drafts: progress.phase === 'talking' ? Object.fromEntries(offered.map((task) => [task, DRAFTS[task]()])) : {},
      skill: { name: t('new_user_guide.skill'), filename: SKILL, builtinRole: BUILTIN_AGENT_ROLE.ASSISTANT },
      ...(progress.phase === 'talking' && progress.menu === 'task' && progress.task && offered.includes(progress.task)
        ? { task: progress.task }
        : {}),
      isTaskSent: progress.isTaskSent
    }
  }

  /** Writes the greeting once. A conversation that is already in use, or a model without tools, gets none. */
  async greet(sessionId: string): Promise<NewUserGuideView | null> {
    if (this.getView(sessionId)?.phase === 'pending') await this.readRemoteConfig()
    let isGreeted = false
    await this.change(sessionId, (tx, progress) => {
      if (progress.phase !== 'pending') return false
      const { agentId } = agentSessionService.getById(sessionId)
      const agent = agentId ? agentService.getAgent(agentId) : undefined
      const isPossible = this.offeredTasks().length > 0 && canUseTools(agent)
      if (!isPossible || agentSessionMessageService.hasSessionMessages(sessionId)) {
        writeNewUserGuideProgressTx(tx, { ...progress, phase: 'ended' })
        return true
      }
      this.saveLines(tx, sessionId, [{ role: 'assistant', text: greetingFor(this.offeredTasks()) }])
      writeNewUserGuideProgressTx(tx, { ...progress, phase: 'talking' })
      isGreeted = true
      return true
    })
    if (isGreeted) this.report(sessionId, { step: 'greeting_shown' })
    return this.getView(sessionId)
  }

  /** Records a choice and answers it. One made on a step that has already passed is ignored. */
  async choose(sessionId: string, step: number, choice: NewUserGuideStepChoice): Promise<boolean> {
    const isAccepted = await this.change(sessionId, (tx, progress) => {
      if (progress.step !== step || progress.phase === 'ended' || progress.phase === 'pending') return false
      if (choice === 'dismiss' || choice === 'leave') {
        if (choice === 'leave' && progress.phase !== 'working') return false
        // This also ends the content rule, which has to hold until a run that is still going has settled.
        if (progress.phase === 'working' && isRunning(sessionId)) return false
        writeNewUserGuideProgressTx(tx, { ...progress, phase: 'ended' })
        return true
      }
      if (!choicesOf(progress, this.offeredTasks()).includes(choice)) return false
      this.saveLines(tx, sessionId, [
        { role: 'user', text: labelOf(choice, progress) },
        { role: 'assistant', text: REPLIES[choice]() }
      ])
      writeNewUserGuideProgressTx(tx, { ...progress, ...afterChoice(choice, progress) })
      return true
    })
    if (isAccepted) this.report(sessionId, choice === 'dismiss' ? { step: 'closed' } : { choice })
    return isAccepted
  }

  /** The renderer carried out a choice that needs no preset line. */
  reportAction(sessionId: string, action: NewUserGuideAction): void {
    const progress = readNewUserGuideProgress(application.get('DbService').getDb())
    if (progress && choicesOf(progress, this.offeredTasks()).includes(action))
      this.report(sessionId, { choice: action })
  }

  /** Called right after the first message was stored, so the consent is the one that the user sent it under. */
  reportFirstSend(sessionId: string): void {
    const progress = readNewUserGuideProgress(application.get('DbService').getDb())
    // A user who wrote before the greeting never saw the guide.
    if (progress?.reported?.includes('greeting_shown')) this.report(sessionId, { step: 'first_send' })
  }

  /** Called with the answer, so the consent is the one that the user gave it under. */
  reportCardAnswer(sessionId: string, command: unknown, isApproved: boolean): void {
    try {
      const progress = readNewUserGuideProgress(application.get('DbService').getDb())
      if (!progress?.isTaskSent || isNewUserGuideOver(progress)) return
      if (typeof command === 'string' && APPLY_COMMAND.test(command))
        this.report(sessionId, { step: isApproved ? 'card_approved' : 'card_denied' })
    } catch (error) {
      logger.warn('The answer to a card could not be matched with the new-user guide', error as Error)
    }
  }

  /** Sends each choice and step at most once, so nothing tells how often it happened. */
  private report(sessionId: string, event: NewUserGuideEvent): void {
    try {
      if (!hasAnalyticsConsent()) return
      const name = 'choice' in event ? event.choice : event.step
      const isNew = application.get('DbService').withWriteTx((tx) => recordNewUserGuideEventTx(tx, sessionId, name))
      if (isNew) void application.get('AnalyticsService').trackNewUserGuide(event)
    } catch (error) {
      logger.warn('A usage event of the new-user guide was not sent', error as Error)
    }
  }

  /** Waits for a send that is being accepted, so a preset line never lands behind a real message. */
  private async change(
    sessionId: string,
    write: (tx: DbOrTx, progress: NewUserGuideProgress) => boolean
  ): Promise<boolean> {
    const isChanged = await application
      .get('AiStreamManager')
      .withDispatchLock(buildAgentSessionTopicId(sessionId), async () =>
        application.get('DbService').withWriteTx((tx) => {
          const progress = readNewUserGuideProgress(tx)
          return progress?.sessionId === sessionId && write(tx, progress)
        })
      )
    if (isChanged) this.notifyChanged(sessionId)
    return isChanged
  }

  private saveLines(tx: DbOrTx, sessionId: string, lines: { role: 'user' | 'assistant'; text: string }[]): void {
    saveMessagesTxWithoutToolMedia(tx, {
      sessionId,
      messages: lines.map(({ role, text }) => ({
        role,
        status: 'success',
        data: { parts: [{ type: 'text', text }], guideLine: true }
      }))
    })
  }

  /** Ends the guide once its task is finished and nothing of the run is left, a background subagent included. */
  private settle(sessionId: string, replyId?: string): void {
    try {
      const dbService = application.get('DbService')
      const before = readNewUserGuideProgress(dbService.getDb())
      if (before?.sessionId !== sessionId) return
      if (!isRunning(sessionId))
        dbService.withWriteTx((tx) => {
          const progress = readNewUserGuideProgress(tx)
          if (!progress || isNewUserGuideOver(progress) || readFileTasksOutcome(progress).kind !== 'finished') return
          writeNewUserGuideProgressTx(tx, { ...progress, phase: 'ended', isTaskSent: true })
        })
      if (replyId) this.reportRun(before, replyId)
      this.notifyChanged(sessionId)
    } catch (error) {
      logger.warn('A finished run could not be matched with the new-user guide', error as Error)
    }
  }

  /** `before` is the guide as the run found it. */
  private reportRun(before: NewUserGuideProgress, replyId: string): void {
    const { fileTasksCalls = [], isTaskSent, reported, sessionId } = before
    if (!isTaskSent || !hasAnalyticsConsent()) return
    const isOver = isNewUserGuideOver(before)
    if (isOver) {
      // Only undoing is still about the task, so most replies need not be read.
      if (reported?.includes('undone') || !fileTasksCalls.length) return
      const facts = agentSessionMessageService.getStoredMessagePartFacts(sessionId, replyId)
      if (!facts.some(({ toolCallId }) => toolCallId && fileTasksCalls.includes(toolCallId))) return
    }
    for (const step of fileTasksStepsOf(agentSessionMessageService.getSessionMessage(sessionId, replyId), before))
      if (step === 'undone' || !isOver) this.report(sessionId, { step })
  }

  private notifyChanged(sessionId: string): void {
    notifyDataApiDataChange([
      { endpoint: '/agent-sessions/:sessionId/messages', kind: 'membership', routeParams: { sessionId } }
    ])
    agentSessionService.notifySessionUpdated(sessionId)
    application.get('IpcApiService').broadcast('ai.agent.guide.changed', { sessionId })
  }
}

const isRunning = (sessionId: string) =>
  application.get('AgentSessionRuntimeService').getSessionBusyState(sessionId, { scope: 'runtime' }).busy

function canUseTools(agent: AgentEntity | undefined | null): boolean {
  // The preset lines promise what only the tool approval of this runtime keeps.
  if (agent?.type !== 'pi-durable') return false
  const model = agent.model && modelService.findByIdTx(application.get('DbService').getDb(), agent.model)
  if (!model || !model.isEnabled || !isFunctionCallingModel(model)) return false
  const provider = providerService.getByProviderId(model.providerId)
  return provider.isEnabled && isAgentModelSelectable(agent.type, model, provider)
}

/** Only the usual line names all three tasks. Every other line names nothing that is not offered. */
function greetingFor(offered: readonly NewUserGuideTask[]): string {
  if (offered.length === NEW_USER_GUIDE_TASKS.length) return t('new_user_guide.greeting')
  if (offered.includes('tidy')) return t('new_user_guide.greeting_tidy')
  if (!offered.includes('rename')) return t('new_user_guide.greeting_invoices')
  return offered.includes('invoices')
    ? t('new_user_guide.greeting_invoices_rename')
    : t('new_user_guide.greeting_rename')
}

function choicesOf(progress: NewUserGuideProgress, offered: readonly NewUserGuideTask[]): NewUserGuideChoice[] {
  if (progress.phase === 'talking') {
    if (!offered.length) return []
    if (progress.menu === 'tasks' || !progress.task || !offered.includes(progress.task))
      return [...offered, 'look_around']
    const picker = { tidy: [], invoices: ['choose_invoices'], rename: ['choose_folder'] } as const
    return offered.length > 1 ? [...picker[progress.task], 'something_else'] : [...picker[progress.task]]
  }
  if (progress.phase !== 'working') return []
  return readFileTasksOutcome(progress).kind === 'waiting' ? ['go_ahead', 'change', 'leave'] : ['leave']
}

function labelOf(choice: NewUserGuideChoice, progress: NewUserGuideProgress): string {
  if (choice !== 'go_ahead') return LABELS[choice]()
  const outcome = readFileTasksOutcome(progress)
  return outcome.kind === 'waiting' && outcome.task === 'rename'
    ? t('new_user_guide.choice.go_ahead_rename')
    : LABELS.go_ahead()
}

function afterChoice(
  choice: Exclude<NewUserGuideStepChoice, 'dismiss' | 'leave'>,
  progress: NewUserGuideProgress
): Partial<NewUserGuideProgress> {
  if (choice === 'something_else') return { menu: 'tasks' }
  // Looking around drops the picked task, but not the promise that came with Tidy or Rename.
  if (choice === 'look_around') return { phase: 'ended', task: undefined }
  return { task: choice, menu: 'task', promisedNoContents: progress.promisedNoContents || choice !== 'invoices' }
}
