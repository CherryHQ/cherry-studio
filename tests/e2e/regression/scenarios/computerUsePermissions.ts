import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import type { IpcResult } from '@shared/ipc/errors/IpcError'
import type { AgentSystemPromptDraft, AgentSystemPromptPreview } from '@shared/ipc/schemas/agent'
import type { ComputerUseControl } from '@shared/ipc/schemas/computerUse'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import {
  inspectOwnedTrayMenu,
  instrumentOwnedComputerUsePermissions,
  type OwnedTrayMenuItem,
  readOwnedComputerUsePermissionProbe,
  restoreOwnedComputerUsePermissions
} from '../../../../scripts/e2e/regression/debugBridge'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import mainEn from '../../../../src/main/i18n/locales/en-us.json'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

type Permission = {
  id: string
  label: string
  status: 'granted' | 'denied' | 'notDetermined' | 'unknown' | 'unavailable'
  interaction: 'none' | 'systemPrompt' | 'systemSettings'
}
type PermissionStatus = {
  features?: { pointerActivity: boolean; lockedUse: boolean }
  permissions: Permission[]
}

/** The builtin skill agents lose while desktop control is off (automationSkills.ts). */
const COMPUTER_SKILL = 'cherry-computer'
const STATUS_TEXT: Record<Permission['status'], string> = {
  granted: en['settings.computerUse.status.granted'],
  denied: en['settings.computerUse.status.denied'],
  notDetermined: en['settings.computerUse.status.unknown'],
  unknown: en['settings.computerUse.status.unknown'],
  unavailable: en['settings.computerUse.status.unavailable']
}
/** A new Agent runs every builtin skill, so its preview lists cherry-computer only while control is allowed. */
const NEW_AGENT_DRAFT: AgentSystemPromptDraft = {
  instructions: '',
  skillIds: [],
  disabledTools: [],
  knowledgeBaseIds: []
}

const permissionLabel = (permission: Permission) =>
  permission.id === 'accessibility'
    ? en['settings.computerUse.accessibility']
    : permission.id === 'screenRecording'
      ? en['settings.computerUse.screenRecording']
      : permission.label

/** ComputerUseSettings.tsx offers the guide button only for its two known permissions that still have a request flow. */
const offersRequest = (permission: Permission) =>
  (permission.id === 'accessibility' || permission.id === 'screenRecording') &&
  permission.status !== 'granted' &&
  permission.status !== 'unavailable' &&
  permission.interaction !== 'none'

const trayLabels = (items: OwnedTrayMenuItem[] | null | undefined): string[] =>
  (items ?? []).flatMap((item) => [item.label ?? '', ...trayLabels(item.submenu)])

export async function computerUsePermissions(app: RegressionApp, mainWindow: Page, testInfo: TestInfo): Promise<void> {
  let page = mainWindow
  let instrumented = false
  const errors: string[] = []
  const watchErrors = (target: Page) => {
    target.on('pageerror', (error) => errors.push(error.message))
    target.on('crash', () => errors.push('renderer crashed'))
  }
  watchErrors(page)
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const attach = (name: string, value: unknown) =>
    testInfo.attach(name, { body: JSON.stringify(value, null, 2), contentType: 'application/json' })
  const view = () => page.locator('[data-ui~="settings.view"]:visible')
  const controlSwitch = () => view().getByRole('switch', { name: en['settings.computerUse.control'], exact: true })
  const recheck = () => view().getByRole('button', { name: en['settings.computerUse.recheck'], exact: true })
  const rows = () => view().locator('[data-testid^="computer-use-permission-"]')
  const guide = (label: string) =>
    view().getByRole('button', {
      name: en['settings.computerUse.requestLabel'].replace('{{permission}}', label),
      exact: true
    })
  const alerts = () => view().getByRole('alert')
  const errorBoundary = () =>
    page.getByText(en['error.boundary.default.message'], { exact: true }).filter({ visible: true })
  const readControl = () => page.evaluate(() => window.api.preference.get('app.computer_use.agent_control.enabled'))
  const queryStatus = async () =>
    (await page.evaluate(() =>
      window.api.ipcApi.request('computer_use.get_permission_status')
    )) as IpcResult<PermissionStatus>
  /** The live control tasks; the regression profile never starts one, so an empty list is the expected reading. */
  const listControls = async () => {
    const result = (await page.evaluate(() => window.api.ipcApi.request('computer_use.get_controls'))) as IpcResult<
      ComputerUseControl[]
    >
    if (!result.ok) throw new Error(`computer_use.get_controls failed: ${JSON.stringify(result.error)}`)
    return result.data
  }
  /** Skill names the runtime lists in a new Agent's prompt; the control switch removes cherry-computer from it. */
  const previewSkillNames = async () => {
    const preview = (await page.evaluate(
      (draft) => window.api.ipcApi.request('agent.system_prompt.preview', draft),
      NEW_AGENT_DRAFT
    )) as IpcResult<AgentSystemPromptPreview>
    if (!preview.ok) throw new Error(`agent.system_prompt.preview failed: ${JSON.stringify(preview.error)}`)
    const skills = preview.data.blocks.find((block) => block.key === 'skills')
    if (!skills) throw new Error('agent.system_prompt.preview has no skills block')
    return [...skills.text.matchAll(/<name>([^<]+)<\/name>/g)].map((match) => match[1])
  }
  /** The header, the control switch, and both lower groups stay rendered in every permission state. */
  const expectPageIntact = async () => {
    await expect(view().getByRole('heading', { name: en['settings.computerUse.title'], exact: true })).toBeVisible()
    await expect(view().getByText(en['settings.computerUse.description'], { exact: true })).toBeVisible()
    await expect(
      view().getByRole('heading', { name: en['settings.computerUse.permissions'], exact: true })
    ).toBeVisible()
    await expect(
      view().getByRole('heading', { name: en['settings.computerUse.approval.saved'], exact: true })
    ).toBeVisible()
    await expect(controlSwitch()).toBeVisible()
    await expect(errorBoundary()).toHaveCount(0)
  }
  /** One row per helper permission showing that permission's status word; a guide button only where a flow exists. */
  const expectPermissionRows = async (status: PermissionStatus) => {
    if (status.permissions.length === 0) {
      await expect(view().getByText(en['settings.computerUse.noPermissions'], { exact: true })).toBeVisible()
      await expect(rows()).toHaveCount(0)
      return
    }
    await expect(view().getByText(en['settings.computerUse.noPermissions'], { exact: true })).toHaveCount(0)
    await expect(rows()).toHaveCount(status.permissions.length)
    for (const permission of status.permissions) {
      const label = permissionLabel(permission)
      const row = view().getByTestId(`computer-use-permission-${permission.id}`)
      await expect(row.getByText(label, { exact: true })).toBeVisible()
      await expect(row.getByText(STATUS_TEXT[permission.status], { exact: true })).toBeVisible()
      if (offersRequest(permission)) await expect(guide(label)).toHaveText(en['settings.computerUse.request'])
      else await expect(guide(label)).toHaveCount(0)
    }
  }
  const expectSavedWithoutError = async () => {
    await expect(alerts()).toHaveCount(0)
    await expect(errorBoundary()).toHaveCount(0)
  }
  /** Reads the live tray menu; it only carries a "Desktop control" entry while a control task is active. */
  const inspectTray = async (name: string) => {
    const menu = await inspectOwnedTrayMenu(app.record)
    await attach(name, menu)
    if (menu === null) {
      testInfo.annotations.push({
        type: '未覆盖',
        description: '托盘：本次运行的 profile 关闭了托盘图标（app.tray.enabled=false），读不到托盘菜单。'
      })
      return
    }
    expect(menu.length, 'the tray context menu is populated').toBeGreaterThan(0)
    const labels = trayLabels(menu)
    expect(labels, 'the inspected menu is the owned tray menu').toContain(mainEn['tray.quit'])
    expect(labels).not.toContain(mainEn['tray.computer_use.title'])
  }
  const instrument = async (mode: 'count' | 'fail-query' | 'fail-request') => {
    await instrumentOwnedComputerUsePermissions(app.record, mode)
    instrumented = true
  }
  const restore = async () => {
    if (!instrumented) return
    await restoreOwnedComputerUsePermissions(app.record)
    instrumented = false
  }

  const original: boolean = await readControl()
  testInfo.annotations.push({
    type: '未覆盖',
    description:
      '系统权限弹窗/系统设置：CI 不能处理真实系统弹窗。macOS 点击引导按钮会打开 helper 的原生引导窗口和系统设置，Windows 没有系统权限流；' +
      '按钮的点击链路和失败提示通过注入失败验证，真实授权流程未覆盖。'
  })
  testInfo.annotations.push({
    type: '未覆盖',
    description:
      '真实 Agent 桌面操作：CI 的 helper 未获授权，无法执行真实桌面控制。关闭开关后的效果通过系统提示词预览验证' +
      '（cherry-computer 技能被移除）；真实操作被拒（CONTROL_DISABLED）和停止进行中的控制任务未覆盖。'
  })
  testInfo.annotations.push({
    type: '未覆盖',
    description:
      '托盘停止入口：原生托盘菜单 Playwright 无法点击；"Desktop control" 入口只在有控制任务时出现（TrayService.computerUseMenu），' +
      'CI 没有进行中的控制任务，用例读取实际托盘菜单作为附件；托盘"Stop all desktop control" 调用的 stop_all 路由在开关关闭后仍可用。'
  })
  try {
    // Step 1: the page header and description.
    await openSettingsSection(page, en['settings.computerUse.title'])
    await expectPageIntact()
    await expect(recheck()).toBeEnabled()
    expect(await controlSwitch().isChecked()).toBe(original)
    await screenshot('MP-140 computer use settings header')

    // Step 2: the rows mirror the helper's own answer for this runtime.
    const status = await queryStatus()
    await attach('MP-140 helper permission status', status)
    if (status.ok) await expectPermissionRows(status.data)
    else {
      testInfo.annotations.push({
        type: '未覆盖',
        description: `权限行：本次运行 helper 查询失败（${status.error.code}：${status.error.message}），只验证了页面的失败提示。`
      })
      await expect(alerts()).toHaveText([en['settings.computerUse.error']])
    }
    const statusData = status.ok ? status.data : undefined
    await expectPageIntact()
    await screenshot('MP-140 permission status rows')

    // Step 3a: recheck asks the service again and the page settles on the same rows.
    await instrument('count')
    const beforeRecheck = (await readOwnedComputerUsePermissionProbe(app.record)).queries
    await recheck().click()
    await expect
      .poll(async () => (await readOwnedComputerUsePermissionProbe(app.record)).queries)
      .toBeGreaterThan(beforeRecheck)
    await expect(recheck()).toBeEnabled()
    if (statusData) await expectPermissionRows(statusData)
    await expectSavedWithoutError()
    await expectPageIntact()
    await screenshot('MP-140 after recheck permissions')

    // Step 3b: a failed query shows the readable error instead of blanking the page.
    await restore()
    await instrument('fail-query')
    const beforeFailure = (await readOwnedComputerUsePermissionProbe(app.record)).queries
    await recheck().click()
    await expect(alerts()).toHaveText([en['settings.computerUse.error']])
    expect((await readOwnedComputerUsePermissionProbe(app.record)).queries).toBeGreaterThan(beforeFailure)
    await expect(rows()).toHaveCount(0)
    await expect(view().getByText(en['settings.computerUse.noPermissions'], { exact: true })).toHaveCount(0)
    await expect(recheck()).toBeEnabled()
    await expect(controlSwitch()).toBeEnabled()
    await expectPageIntact()
    await screenshot('MP-140 recheck failure message')

    // Step 3c: the next recheck recovers, and the guide button reports a failed request the same way.
    await restore()
    await instrument('fail-request')
    await recheck().click()
    await expect(alerts()).toHaveCount(0)
    await expect(recheck()).toBeEnabled()
    if (statusData) await expectPermissionRows(statusData)
    const guided = statusData?.permissions.filter(offersRequest) ?? []
    if (statusData && guided.length > 0) {
      const beforeRequest = (await readOwnedComputerUsePermissionProbe(app.record)).requests
      await guide(permissionLabel(guided[0])).click()
      await expect
        .poll(async () => (await readOwnedComputerUsePermissionProbe(app.record)).requests)
        .toEqual([...beforeRequest, [guided[0].id]])
      await expect(alerts()).toHaveText([en['settings.computerUse.error']])
      await expectPermissionRows(statusData)
      await screenshot('MP-140 guide button reports a failed request')
      await recheck().click()
      await expect(alerts()).toHaveCount(0)
      await expect(recheck()).toBeEnabled()
      await expectPermissionRows(statusData)
    } else {
      testInfo.annotations.push({
        type: '未覆盖',
        description:
          '授权引导按钮：本次运行 helper 未提供可请求的权限（Windows 无系统权限流，或权限已授予/不可用），页面没有渲染该按钮。'
      })
    }
    await restore()

    // Step 4: both desktop control settings survive a full restart.
    if (!(await controlSwitch().isChecked())) await controlSwitch().click()
    await expect(controlSwitch()).toBeChecked()
    await expect(controlSwitch()).toBeEnabled()
    expect(await readControl()).toBe(true)
    await expectSavedWithoutError()
    const skillsWhileOn = await previewSkillNames()
    expect(skillsWhileOn, 'desktop control on offers the computer skill to agents').toContain(COMPUTER_SKILL)
    expect(await listControls()).toEqual([])
    await screenshot('MP-140 desktop control enabled')
    await inspectTray('MP-140 tray menu while desktop control is on')

    page = await app.restart()
    watchErrors(page)
    await openSettingsSection(page, en['settings.computerUse.title'])
    await expectPageIntact()
    await expect(controlSwitch()).toBeChecked()
    expect(await readControl()).toBe(true)
    await screenshot('MP-140 desktop control stays on after restart')

    await controlSwitch().click()
    await expect(controlSwitch()).not.toBeChecked()
    await expect(controlSwitch()).toBeEnabled()
    expect(await readControl()).toBe(false)
    await expectSavedWithoutError()
    await expectPageIntact()
    const skillsWhileOff = await previewSkillNames()
    expect(skillsWhileOff, 'desktop control off withdraws the computer skill from agents').not.toContain(COMPUTER_SKILL)
    expect(skillsWhileOff, 'the other builtin skills are untouched').toEqual(
      skillsWhileOn.filter((name) => name !== COMPUTER_SKILL)
    )
    // The tray's "Stop all desktop control" entry calls this same route; it must answer after the switch is off.
    const stopped = (await page.evaluate(() => window.api.ipcApi.request('computer_use.stop_all'))) as IpcResult<void>
    expect(stopped).toEqual({ ok: true })
    expect(await listControls()).toEqual([])
    await screenshot('MP-140 desktop control turned off')
    await inspectTray('MP-140 tray menu after desktop control is off')

    page = await app.restart()
    watchErrors(page)
    await openSettingsSection(page, en['settings.computerUse.title'])
    await expectPageIntact()
    await expect(controlSwitch()).not.toBeChecked()
    expect(await readControl(), 'the non-default setting survives restart').toBe(false)
    await screenshot('MP-140 desktop control stays off after restart')

    expect(errors, 'permission checks and the control switch must not cause renderer exceptions').toEqual([])
  } finally {
    await restore()
    if (!page.isClosed()) {
      await page.evaluate(
        (value) => window.api.preference.set('app.computer_use.agent_control.enabled', value),
        original
      )
    }
  }
}
