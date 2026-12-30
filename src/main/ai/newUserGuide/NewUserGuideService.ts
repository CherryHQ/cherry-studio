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

import { fileTasksStepsOf, forgetFileTasksCalls, isFileTasksCallNoted, readFileTasksOutcome } from './fileTasksOutcome'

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

/** Off until the release gate of the guide has passed. */
const isGuideEnabled = () => process.env.CS_NEW_USER_GUIDE === '1'

// PDF conversion is not available on Windows on ARM.
const offeredTasks = (): NewUserGuideTask[] => NEW_USER_GUIDE_TASKS.filter((task) => task !== 'invoices' || !isWinArm64)

/** Owns the preset conversation that greets a user who signed in to Cherry Cloud during onboarding. */
@Injectable('NewUserGuideService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['AgentSessionRuntimeService'])
export class NewUserGuideService extends BaseService {
  protected onInit(): void {
    const runtime = application.get('AgentSessionRuntimeService')
    this.registerDisposable(
      runtime.onTurnTerminal(({ assistantMessageId, boundary, sessionId }) => {
        if (boundary === 'turn') this.settle(sessionId, assistantMessageId)
      })
    )
    this.registerDisposable(runtime.onRuntimeIdle(({ sessionId }) => this.settle(sessionId)))
  }

  /** Onboarding ended with a Cherry Cloud sign-in: greet the user in Cherry Assistant's first conversation. */
  prepare(): void {
    if (!isGuideEnabled()) return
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
    return {
      phase: progress.phase,
      step: progress.step,
      choices: choicesOf(progress).map((id) => ({ id, label: labelOf(id, progress) })),
      drafts:
        progress.phase === 'talking' ? Object.fromEntries(offeredTasks().map((task) => [task, DRAFTS[task]()])) : {},
      skill: { name: t('new_user_guide.skill'), filename: SKILL, builtinRole: BUILTIN_AGENT_ROLE.ASSISTANT },
      ...(progress.phase === 'talking' && progress.menu === 'task' ? { task: progress.task } : {}),
      isTaskSent: progress.isTaskSent
    }
  }

  /** Writes the greeting once. A conversation that is already in use, or a model without tools, gets none. */
  async greet(sessionId: string): Promise<NewUserGuideView | null> {
    let isGreeted = false
    await this.change(sessionId, (tx, progress) => {
      if (progress.phase !== 'pending') return false
      const { agentId } = agentSessionService.getById(sessionId)
      const agent = agentId ? agentService.getAgent(agentId) : undefined
      if (!canUseTools(agent) || agentSessionMessageService.hasSessionMessages(sessionId)) {
        writeNewUserGuideProgressTx(tx, { ...progress, phase: 'ended' })
        return true
      }
      this.saveLines(tx, sessionId, [{ role: 'assistant', text: t('new_user_guide.greeting') }])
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
      if (!choicesOf(progress).includes(choice)) return false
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
    if (progress && choicesOf(progress).includes(action)) this.report(sessionId, { choice: action })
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
          if (!progress || isNewUserGuideOver(progress) || !isFinished(progress)) return
          writeNewUserGuideProgressTx(tx, { ...progress, phase: 'ended', isTaskSent: true })
          forgetFileTasksCalls(sessionId)
        })
      if (replyId) this.reportRun(before, replyId)
      this.notifyChanged(sessionId)
    } catch (error) {
      logger.warn('A finished run could not be matched with the new-user guide', error as Error)
    }
  }

  /** `before` is the guide as the run found it. */
  private reportRun(before: NewUserGuideProgress, replyId: string): void {
    const { isTaskSent, reported, sessionId } = before
    // A user who wrote before the greeting never saw the guide.
    if (reported?.includes('greeting_shown')) this.report(sessionId, { step: 'first_send' })
    if (!isTaskSent) return
    // Undoing usually comes after the guide is over; anything else is no longer about its task.
    for (const step of fileTasksStepsOf(agentSessionMessageService.getSessionMessage(sessionId, replyId)))
      if (step === 'undone' || !isNewUserGuideOver(before)) this.report(sessionId, { step })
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

/** The promise about file contents ends only with a call that was seen to be the script. */
function isFinished({ promisedNoContents, sessionId }: NewUserGuideProgress): boolean {
  const outcome = readFileTasksOutcome(sessionId)
  return outcome.kind === 'finished' && (!promisedNoContents || isFileTasksCallNoted(sessionId, outcome.command))
}

function canUseTools(agent: AgentEntity | undefined | null): boolean {
  // The preset lines promise what only the tool approval of this runtime keeps.
  if (agent?.type !== 'pi-durable') return false
  const model = agent.model && modelService.findByIdTx(application.get('DbService').getDb(), agent.model)
  if (!model || !model.isEnabled || !isFunctionCallingModel(model)) return false
  const provider = providerService.getByProviderId(model.providerId)
  return provider.isEnabled && isAgentModelSelectable(agent.type, model, provider)
}

function choicesOf(progress: NewUserGuideProgress): NewUserGuideChoice[] {
  if (progress.phase === 'talking') {
    if (progress.menu === 'tasks' || !progress.task) return [...offeredTasks(), 'look_around']
    const picker = { tidy: [], invoices: ['choose_invoices'], rename: ['choose_folder'] } as const
    return [...picker[progress.task], 'something_else']
  }
  if (progress.phase !== 'working') return []
  return readFileTasksOutcome(progress.sessionId).kind === 'waiting' ? ['go_ahead', 'change', 'leave'] : ['leave']
}

function labelOf(choice: NewUserGuideChoice, progress: NewUserGuideProgress): string {
  if (choice !== 'go_ahead') return LABELS[choice]()
  const outcome = readFileTasksOutcome(progress.sessionId)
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
