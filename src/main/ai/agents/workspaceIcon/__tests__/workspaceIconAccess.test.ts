import { EventEmitter } from 'node:events'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { WindowType } from '@main/core/window/types'

import { watchWorkspaceIconDocument, workspaceIconAccess } from '../workspaceIconAccess'

const webContents = {
  getType: vi.fn(() => 'window'),
  isDestroyed: vi.fn(() => false),
  isCrashed: vi.fn(() => false)
}
const owner = { isDestroyed: vi.fn(() => false), webContents }
const wm = {
  getWindow: vi.fn(),
  getWindowType: vi.fn(),
  getInitData: vi.fn()
}
beforeEach(() => {
  vi.resetAllMocks()
  wm.getWindow.mockReturnValue(owner)
  wm.getWindowType.mockReturnValue(WindowType.Main)
  wm.getInitData.mockReturnValue(null)
  MockApplicationUtils.setService('WindowManager', wm)
})
afterEach(() => {
  MockApplicationUtils.resetServices()
  MockMainPreferenceServiceUtils.resetMocks()
})

describe('workspace icon access', () => {
  it('drops a session on reload or crash, keeping it for subframes and same-document navigation', () => {
    const emitter = new EventEmitter()
    wm.getWindow.mockReturnValue({ webContents: emitter })
    const lost = vi.fn()
    const stop = watchWorkspaceIconDocument('w', lost)
    emitter.emit('did-start-navigation', { isSameDocument: true, isMainFrame: true })
    emitter.emit('did-start-navigation', { isSameDocument: false, isMainFrame: false })
    expect(lost).not.toHaveBeenCalled()
    emitter.emit('did-start-navigation', { isSameDocument: false, isMainFrame: true })
    expect(lost).toHaveBeenCalledTimes(1)
    emitter.emit('render-process-gone')
    expect(lost).toHaveBeenCalledTimes(2)
    stop()
    emitter.emit('render-process-gone')
    emitter.emit('did-start-navigation', { isSameDocument: false, isMainFrame: true })
    expect(lost).toHaveBeenCalledTimes(2)
  })

  it('accepts a live main window but rejects absent, invalid and unrelated senders', () => {
    expect(workspaceIconAccess(null)).toBeNull()
    expect(workspaceIconAccess('w')).toBe('editor')
    wm.getWindow.mockReturnValueOnce(undefined)
    expect(workspaceIconAccess('w')).toBeNull()
    for (const invalid of [owner.isDestroyed, webContents.isDestroyed, webContents.isCrashed]) {
      invalid.mockReturnValueOnce(true)
      expect(workspaceIconAccess('w')).toBeNull()
    }

    webContents.getType.mockReturnValueOnce('webview')
    expect(workspaceIconAccess('w')).toBeNull()
    wm.getWindowType.mockReturnValue(WindowType.SubWindow)
    expect(workspaceIconAccess('w')).toBeNull()
    wm.getInitData.mockReturnValueOnce({ type: 'webview', url: '/app/agents' })
    expect(workspaceIconAccess('w')).toBeNull()
    wm.getWindowType.mockReturnValue(WindowType.QuickAssistant)
    expect(workspaceIconAccess('w')).toBeNull()
  })

  it.each([
    ['/app/agents', 'editor'],
    ['/app/agents?sessionId=s', 'editor'],
    ['/app/agents/', 'editor'],
    ['/settings', 'viewer'],
    ['/settings/project', 'viewer'],
    ['/app/scheduled-tasks?taskId=one', 'viewer'],
    ['/app/scheduled-tasks-archive', null],
    ['/app/agents-archive', null],
    ['/settings/../app/chat', null],
    ['//elsewhere/app/agents', null],
    ['/\t/elsewhere/settings', null],
    ['/app/marketplace/agents', null]
  ])('limits detached route %s to %s', (url, access) => {
    wm.getWindowType.mockReturnValue(WindowType.SubWindow)
    wm.getInitData.mockReturnValue({ type: 'route', url })
    expect(workspaceIconAccess('w')).toBe(access)
  })

  it('restricts the selection agent to its current user workspace, including rebinding and pool release', () => {
    const action = {
      id: 'ask-agent',
      isBuiltIn: true,
      enabled: true,
      name: 'Ask',
      agentWorkspace: { type: 'user', workspaceId: 'old' }
    } as const
    wm.getWindowType.mockReturnValue(WindowType.SelectionAgent)
    wm.getInitData.mockReturnValue({ ...action, sessionId: 's' })
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.selection.action_items', [])
    expect(workspaceIconAccess('w')).toBeNull()
    expect(workspaceIconAccess('w', 'old')).toBe('viewer')
    expect(workspaceIconAccess('w', 'other')).toBeNull()
    wm.getWindow.mockReturnValue({ ...owner, webContents: Object.assign(new EventEmitter(), webContents) })
    const lost = vi.fn()
    const stop = watchWorkspaceIconDocument('w', lost)
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.selection.action_items', [
      { ...action, name: 'Renamed' }
    ])
    expect(lost).not.toHaveBeenCalled()
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.selection.action_items', [
      { ...action, agentWorkspace: { type: 'user', workspaceId: '' } },
      { ...action, agentWorkspace: { type: 'user', workspaceId: 'new' } }
    ])
    expect(lost).toHaveBeenCalledOnce()
    stop()
    expect(workspaceIconAccess('w', 'old')).toBeNull()
    expect(workspaceIconAccess('w', 'new')).toBe('viewer')
    wm.getInitData.mockReturnValueOnce(null)
    expect(workspaceIconAccess('w', 'new')).toBeNull()
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.selection.action_items', [
      { ...action, agentWorkspace: { type: 'system' } }
    ])
    expect(workspaceIconAccess('w', 'old')).toBeNull()
    expect(lost).toHaveBeenCalledOnce()
  })
})
