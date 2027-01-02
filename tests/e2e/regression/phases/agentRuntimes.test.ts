import { caseDefinition } from '../../../../scripts/e2e/regression/cases'
import { expect, test } from '../fixture'
import {
  builtinAssistantAgent,
  createAgent,
  runAgentFileTask,
  selectAgent,
  selectAgentWorkspace,
  startNewAgentTask
} from '../helpers/agents'
import { ensureCustomChatProvider, selectVisibleModel } from '../helpers/models'
import { dismissOnboarding } from '../helpers/navigation'
import { closeSettings } from '../helpers/settings'
import { agentDeniedToolTargets } from '../scenarios/agentDeniedToolTargets'
import { agentFileCopyToClipboard } from '../scenarios/agentFileCopyToClipboard'
import { agentFilePreview } from '../scenarios/agentFilePreview'
import { agentGlobalInstallApproval } from '../scenarios/agentGlobalInstallApproval'
import { agentKnowledgeWriteDestinations } from '../scenarios/agentKnowledgeWriteDestinations'
import { agentMemoryEditor } from '../scenarios/agentMemoryEditor'
import { agentMemoryRecall } from '../scenarios/agentMemoryRecall'
async function ensureAgentModel(
  app: Parameters<typeof ensureCustomChatProvider>[0],
  page: Parameters<typeof ensureCustomChatProvider>[1]
): Promise<{ model: string; providerId: string }> {
  // The provider id scopes every model picker: another enabled provider exposing
  // the same raw model id must never be selected instead of the configured one.
  const providerId = await ensureCustomChatProvider(app, page)
  await closeSettings(page)
  return { model: app.config.customProvider.chatModel, providerId }
}
import { agentPermissionDecisions } from '../scenarios/agentPermissionDecisions'
import { agentPreviewPanel } from '../scenarios/agentPreviewPanel'
import { agentPromptPrediction } from '../scenarios/agentPromptPrediction'
import { agentRuntimeMessages } from '../scenarios/agentRuntimeMessages'
import { agentScheduledTaskConversation } from '../scenarios/agentScheduledTaskConversation'
import { agentSessionArchiveReplacement } from '../scenarios/agentSessionArchiveReplacement'
import { agentSessionList } from '../scenarios/agentSessionList'
import { agentStatusPanel } from '../scenarios/agentStatusPanel'
import { agentStopTaskCleanup } from '../scenarios/agentStopTaskCleanup'
import { agentTaskPlanHashSubject } from '../scenarios/agentTaskPlanHashSubject'
import { agentTaskPlanProjection } from '../scenarios/agentTaskPlanProjection'
import { agentTerminalEndedNewShell } from '../scenarios/agentTerminalEndedNewShell'
import { agentTerminalOutputHeaderMenu } from '../scenarios/agentTerminalOutputHeaderMenu'
import { agentWorkbenchDockToggles } from '../scenarios/agentWorkbenchDockToggles'
import { agentWorkbenchLauncherFocus } from '../scenarios/agentWorkbenchLauncherFocus'
import { agentWorkbenchNewTabFocusAfterClose } from '../scenarios/agentWorkbenchNewTabFocusAfterClose'
import { agentWorkdirSessionLogos } from '../scenarios/agentWorkdirSessionLogos'
import { agentWorkspaceBinding } from '../scenarios/agentWorkspaceBinding'
import { boundTaskNameDialogs } from '../scenarios/boundTaskNameDialogs'
import { fileEditConflictRecovery } from '../scenarios/fileEditConflictRecovery'
import { gitBranchReselectCurrentBranch } from '../scenarios/gitBranchReselectCurrentBranch'
import { queuedTaskRunStatus } from '../scenarios/queuedTaskRunStatus'
import { scheduledRunDayGrouping } from '../scenarios/scheduledRunDayGrouping'
import { scheduledRunInPlaceOpen } from '../scenarios/scheduledRunInPlaceOpen'
import { scheduledRunProcessTaskNameTooltip } from '../scenarios/scheduledRunProcessTaskNameTooltip'
import { scheduledTaskBoundConversation } from '../scenarios/scheduledTaskBoundConversation'
import { scheduledTaskIntervalPrecision } from '../scenarios/scheduledTaskIntervalPrecision'
import { scheduledTasks } from '../scenarios/scheduledTasks'
import { workspaceLifecycle } from '../scenarios/workspaceLifecycle'

test(...caseDefinition('A-01'), async ({ app, mainWindow: page }) => {
  test.setTimeout(10 * 60_000)
  const { model: modelName, providerId } = await ensureAgentModel(app, page)
  const assistant = await builtinAssistantAgent(page)
  await startNewAgentTask(page, assistant.name)

  const agentView = page.locator('[data-ui~="agent.view"]:visible').first()
  const model = agentView
    .getByRole('button', { name: 'Select Model', exact: true })
    .or(agentView.locator('button:has(span[title*=" | "])'))
    .first()
  await expect(model).toBeVisible()
  await model.click()
  await selectVisibleModel(page, modelName, providerId)
  await selectAgentWorkspace(app, page)

  const composer = page.locator('[data-ui~="chat.composer"]:visible [contenteditable="true"]').first()
  await composer.press(app.record.platform === 'macos' ? 'Meta+A' : 'Control+A')
  await composer.press('Backspace')
  await expect(composer.locator('[data-composer-token-kind="skill"]')).toHaveCount(0)
  await runAgentFileTask(app, page, 'default-agent-result.txt', true)
})

test(...caseDefinition('A-03'), async ({ app, mainWindow: page }) => {
  test.setTimeout(15 * 60_000)
  const { model, providerId } = await ensureAgentModel(app, page)
  const name = 'Cherry Regression Claude Agent 31415'
  await createAgent(page, { name, permission: 'Full Access', runtime: 'Claude Agent', model, providerId })
  await selectAgentWorkspace(app, page)
  const marker = 'CLAUDE_AGENT_RUNTIME_PASS'
  const agentView = page.locator('[data-ui~="agent.view"]:visible').first()
  const composer = agentView.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
  await composer.fill(`Reply with exactly ${marker} and do not use tools.`)
  await agentView.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(agentView.getByText(marker, { exact: true }).last()).toBeVisible({ timeout: 2 * 60_000 })

  page = await app.restart('authenticated')
  await dismissOnboarding(page)
  await selectAgent(page, name)
})

test(...caseDefinition('A-04'), async ({ app, mainWindow: page }) => {
  test.setTimeout(15 * 60_000)
  const { model, providerId } = await ensureAgentModel(app, page)
  await createAgent(page, {
    name: 'Pi Regression Agent',
    permission: 'Ask Before Acting',
    runtime: 'Pi',
    model,
    providerId
  })
  await selectAgentWorkspace(app, page)
  await runAgentFileTask(app, page, 'pi-agent-result.txt', true)
})

test(...caseDefinition('MP-144'), async ({ app, mainWindow }, testInfo) => {
  test.setTimeout(8 * 60_000)
  await agentRuntimeMessages(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-19'), async ({ app, mainWindow }, testInfo) => {
  test.setTimeout(8 * 60_000)
  await agentPreviewPanel(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-51'), async ({ app, mainWindow }, testInfo) => {
  test.setTimeout(5 * 60_000)
  await agentPermissionDecisions(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-153'), async ({ app, mainWindow }, testInfo) => {
  test.setTimeout(10 * 60_000)
  await agentGlobalInstallApproval(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-52'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(5 * 60_000)
  await agentFilePreview(app, page, testInfo)
})

test(...caseDefinition('MP-53'), async ({ app, mainWindow }, testInfo) => {
  test.setTimeout(5 * 60_000)
  await workspaceLifecycle(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-54'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(4 * 60_000)
  await agentSessionList(app, page, testInfo)
})

test(...caseDefinition('MP-55'), async ({ app, mainWindow }, testInfo) => {
  test.setTimeout(7 * 60_000)
  await agentStatusPanel(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-152'), async ({ app, mainWindow }, testInfo) => {
  test.setTimeout(5 * 60_000)
  await agentTaskPlanProjection(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-58'), async ({ app, mainWindow }, testInfo) => {
  test.setTimeout(8 * 60_000)
  await scheduledTasks(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-170'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(10 * 60_000)
  const { model, providerId } = await ensureAgentModel(app, page)
  await agentMemoryEditor(app, page, testInfo, { model, providerId })
})

test(...caseDefinition('MP-155'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(10 * 60_000)
  await fileEditConflictRecovery(app, page, testInfo)
})

test(...caseDefinition('MP-167'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(5 * 60_000)
  await agentFileCopyToClipboard(app, page, testInfo)
})

test(...caseDefinition('MP-49'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(10 * 60_000)
  await agentWorkspaceBinding(app, page, testInfo)
})

test(...caseDefinition('MP-145'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(12 * 60_000)
  await agentScheduledTaskConversation(app, page, testInfo)
})

test(...caseDefinition('MP-56'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(15 * 60_000)
  await agentStopTaskCleanup(app, page, testInfo)
})

test(...caseDefinition('MP-57'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(12 * 60_000)
  await agentMemoryRecall(app, page, testInfo)
})

test(...caseDefinition('MP-185'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(5 * 60_000)
  await agentWorkbenchLauncherFocus(app, page, testInfo)
})

test(...caseDefinition('MP-189'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(5 * 60_000)
  await boundTaskNameDialogs(app, page, testInfo)
})

test(...caseDefinition('MP-198'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(12 * 60_000)
  await queuedTaskRunStatus(app, page, testInfo)
})

test(...caseDefinition('MP-199'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(5 * 60_000)
  await agentWorkdirSessionLogos(app, page, testInfo)
})

test(...caseDefinition('MP-201'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(8 * 60_000)
  await scheduledRunInPlaceOpen(app, page, testInfo)
})

test(...caseDefinition('MP-204'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(10 * 60_000)
  await scheduledRunProcessTaskNameTooltip(app, page, testInfo)
})

test(...caseDefinition('MP-205'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(5 * 60_000)
  await gitBranchReselectCurrentBranch(app, page, testInfo)
})

test(...caseDefinition('MP-209'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(6 * 60_000)
  await agentWorkbenchDockToggles(app, page, testInfo)
})

test(...caseDefinition('MP-211'), async ({ app, mainWindow }, testInfo) => {
  test.setTimeout(5 * 60_000)
  await agentTaskPlanHashSubject(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-213'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(5 * 60_000)
  await scheduledRunDayGrouping(app, page, testInfo)
})

test(...caseDefinition('MP-214'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(10 * 60_000)
  await agentTerminalOutputHeaderMenu(app, page, testInfo)
})

test(...caseDefinition('MP-212'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(12 * 60_000)
  await agentPromptPrediction(app, page, testInfo)
})

test(...caseDefinition('MP-217'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(8 * 60_000)
  await agentTerminalEndedNewShell(app, page, testInfo)
})

test(...caseDefinition('MP-218'), async ({ app, mainWindow }, testInfo) => {
  test.setTimeout(8 * 60_000)
  await agentDeniedToolTargets(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-219'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(6 * 60_000)
  await agentWorkbenchNewTabFocusAfterClose(app, page, testInfo)
})

test(...caseDefinition('MP-222'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(6 * 60_000)
  await scheduledTaskBoundConversation(app, page, testInfo)
})

test(...caseDefinition('MP-233'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(12 * 60_000)
  await agentKnowledgeWriteDestinations(app, page, testInfo)
})

test(...caseDefinition('MP-242'), async ({ app, mainWindow }, testInfo) => {
  test.setTimeout(5 * 60_000)
  await scheduledTaskIntervalPrecision(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-243'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(8 * 60_000)
  await agentSessionArchiveReplacement(app, page, testInfo)
})
