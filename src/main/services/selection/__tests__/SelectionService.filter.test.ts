import { EventEmitter } from 'node:events'
import { Module } from 'node:module'

import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import type * as Electron from 'electron'
import type { TextSelectionData } from 'selection-hook'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { type ManagedWindow, WindowType } from '@main/core/window/types'
import { SelectionFilterMode, SelectionTriggerMode } from '@shared/data/preference/preferenceTypes'

import { SELECTION_PREDEFINED_BLACKLIST } from '../selectionConfig'
import { resolveWindowsBlacklist } from '../selectionFilter'
import { SelectionService } from '../SelectionService'

vi.mock('@main/core/platform', () => ({ isDev: false, isMac: false, isWin: true, isLinux: false }))

vi.mock('electron', async (importOriginal) => {
  const electron = await importOriginal<typeof Electron>()
  return {
    ...electron,
    screen: {
      getCursorScreenPoint: () => ({ x: 400, y: 300 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } })
    }
  }
})

class MockSelectionHook extends EventEmitter {
  static FilterMode = { DEFAULT: 0, INCLUDE_LIST: 1, EXCLUDE_LIST: 2 }
  static FineTunedListType = { EXCLUDE_CLIPBOARD_CURSOR_DETECT: 0, INCLUDE_CLIPBOARD_DELAY_READ: 1 }
  static PositionLevel = { NONE: 0 }

  start = vi.fn(() => true)
  stop = vi.fn()
  cleanup = vi.fn()
  setGlobalFilterMode = vi.fn(() => true)
  setFineTunedList = vi.fn()
  setSelectionPassiveMode = vi.fn()
}

const launcherPath = String.raw`D:\Program Files (x86)\WPS Office\ksolaunch.exe`
const predefined = SELECTION_PREDEFINED_BLACKLIST.WINDOWS
const { EXCLUDE_LIST, INCLUDE_LIST } = MockSelectionHook.FilterMode

describe('resolveWindowsBlacklist', () => {
  it.each([
    launcherPath,
    '"' + launcherPath + '" /prometheus /fromksolaunch /from=desktop_shortcut',
    '"' + launcherPath + '"',
    'D:/Program Files (x86)/WPS Office/ksolaunch.exe',
    '\\\\server\\share\\ksolaunch.exe',
    '  KSOLAUNCH.EXE  '
  ])('resolves launcher entry %j', (raw) => {
    expect(resolveWindowsBlacklist([raw])).toEqual({
      entries: ['ksolaunch.exe'],
      nativeEntries: ['ksolaunch.exe', 'wps.exe'],
      exactAliases: ['wps.exe', 'et.exe']
    })
  })

  it('resolves a UNC executable path but not its share root', () => {
    expect(resolveWindowsBlacklist(['\\\\server\\share\\tool.exe'])).toEqual({
      entries: ['tool.exe'],
      nativeEntries: ['tool.exe'],
      exactAliases: []
    })
  })

  it.each([
    ['chrome.exe', 'chrome.exe'],
    ['CherryStudio.exe', 'cherrystudio.exe'],
    ['adobe premiere pro.exe', 'adobe premiere pro.exe'],
    ['chrome', 'chrome'],
    ['weixin', 'weixin'],
    ['ksolaunch', 'ksolaunch'],
    ['wps.exe', 'wps.exe'],
    ['et.exe', 'et.exe'],
    ["'ksolaunch.exe'", "'ksolaunch.exe'"],
    [launcherPath + ' --flag', 'ksolaunch.exe --flag']
  ])('preserves explicit entry %j as %j', (raw, entry) => {
    expect(resolveWindowsBlacklist([raw])).toEqual({ entries: [entry], nativeEntries: [entry], exactAliases: [] })
  })

  it.each(['D:\\WPS\\', 'D:/WPS/', 'C:\\', '\\\\server\\share\\', '\\\\server\\chrome', 'D:', '', '   ', '""'])(
    'discards empty or directory entry %j',
    (raw) => {
      expect(resolveWindowsBlacklist([raw])).toEqual({ entries: [], nativeEntries: [], exactAliases: [] })
    }
  )

  it('deduplicates normalized entries and the native WPS alias', () => {
    expect(resolveWindowsBlacklist([launcherPath, 'KSOLAUNCH.EXE', 'wps.exe'])).toEqual({
      entries: ['ksolaunch.exe', 'wps.exe'],
      nativeEntries: ['ksolaunch.exe', 'wps.exe'],
      exactAliases: ['wps.exe', 'et.exe']
    })
  })
})

describe('SelectionService Windows application filter', () => {
  const preferenceService = application.get('PreferenceService')
  const wm = application.get('WindowManager')
  let service: SelectionService
  let hook: MockSelectionHook
  let toolbar: ReturnType<typeof createToolbar>

  function createToolbar() {
    return Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isVisible: () => false,
      setPosition: vi.fn(),
      setBounds: vi.fn(),
      show: vi.fn()
    })
  }

  beforeEach(async () => {
    vi.clearAllMocks()
    MockMainPreferenceServiceUtils.resetMocks()
    BaseService.resetInstances()
    service = new SelectionService()
    toolbar = createToolbar()
    await service._doInit()
  })

  afterEach(async () => {
    await service._doStop()
    await service._doDestroy()
    BaseService.resetInstances()
  })

  async function activate(filterList: string[], filterMode = SelectionFilterMode.Blacklist) {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.selection.filter_list', filterList)
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.selection.filter_mode', filterMode)
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.selection.trigger_mode', SelectionTriggerMode.Selected)

    const onToolbarCreated = vi
      .mocked(wm.onWindowCreatedByType)
      .mock.calls.find(([type]) => type === WindowType.SelectionToolbar)![1]
    vi.mocked(wm.open).mockImplementationOnce(() => {
      onToolbarCreated({ id: 'toolbar', window: toolbar as unknown as Electron.BrowserWindow } as ManagedWindow)
      return 'toolbar'
    })

    // The service loads the native addon through CommonJS at activation.
    const requireOriginal = Module.prototype.require
    const requireMock = vi.spyOn(Module.prototype, 'require').mockImplementation(function (this: Module, id: string) {
      return id === 'selection-hook' ? MockSelectionHook : requireOriginal.call(this, id)
    })
    try {
      expect(await service._doActivate()).toBe(true)
    } finally {
      requireMock.mockRestore()
    }
    hook = service.getSelectionHook() as unknown as MockSelectionHook
  }

  function expectToolbar(programName: string, shown: boolean) {
    const point = { x: 400, y: 300 }
    const selection: TextSelectionData = {
      text: 'Selected text',
      programName,
      startTop: point,
      startBottom: point,
      endTop: point,
      endBottom: point,
      mousePosStart: point,
      mousePosEnd: point,
      method: 1,
      posLevel: 0
    }
    toolbar.show.mockClear()
    expect(hook.emit('text-selection', selection)).toBe(true)
    expect(toolbar.show, programName).toHaveBeenCalledTimes(shown ? 1 : 0)
  }

  it('loads a saved launcher path and merges normalized entries with the Selected defaults', async () => {
    await activate([launcherPath, ' ', 'EXCEL.EXE'])

    expect(hook.setGlobalFilterMode).toHaveBeenLastCalledWith(EXCLUDE_LIST, [
      ...new Set(['ksolaunch.exe', 'excel.exe', 'wps.exe', ...predefined])
    ])
    expect(preferenceService.get('feature.selection.filter_list')).toEqual([launcherPath, ' ', 'EXCEL.EXE'])
    expect(preferenceService.set).not.toHaveBeenCalled()
  })

  it('filters events for a saved launcher path and keeps explicit substring matching', async () => {
    await activate([launcherPath, 'weixin.exe'])

    for (const programName of [
      'wps.exe',
      'WPS.EXE',
      'et.exe',
      'ET.EXE',
      'ksolaunch.exe',
      'weixin.exe',
      'myweixin.exe'
    ]) {
      expectToolbar(programName, false)
    }
    for (const programName of ['comet.exe', 'notepad.exe', 'mywps.exe', '']) {
      expectToolbar(programName, true)
    }
    // The native substring filter can match mywps.exe before this JS event is delivered.
    expect(hook.setGlobalFilterMode).toHaveBeenLastCalledWith(EXCLUDE_LIST, [
      'ksolaunch.exe',
      'weixin.exe',
      'wps.exe',
      ...predefined
    ])
  })

  it('refreshes both filters when running preferences add, remove, or replace the launcher', async () => {
    await activate(['chrome'])
    expectToolbar('et.exe', true)

    const rawList = [launcherPath, ' Chrome ']
    await preferenceService.set('feature.selection.filter_list', rawList)
    expect(hook.setGlobalFilterMode).toHaveBeenLastCalledWith(EXCLUDE_LIST, [
      'ksolaunch.exe',
      'chrome',
      'wps.exe',
      ...predefined
    ])
    expectToolbar('et.exe', false)
    expectToolbar('chrome.exe', false)

    await preferenceService.set('feature.selection.filter_list', ['chrome'])
    expect(hook.setGlobalFilterMode).toHaveBeenLastCalledWith(EXCLUDE_LIST, ['chrome', ...predefined])
    expectToolbar('et.exe', true)
    expectToolbar('chrome.exe', false)

    await preferenceService.set('feature.selection.filter_list', ['et.exe'])
    expect(hook.setGlobalFilterMode).toHaveBeenLastCalledWith(EXCLUDE_LIST, ['et.exe', ...predefined])
    expectToolbar('et.exe', false)
    expectToolbar('comet.exe', false)
    expectToolbar('chrome.exe', true)
    expectToolbar('wps.exe', true)
    expect(preferenceService.set).toHaveBeenCalledTimes(3)
    expect(preferenceService.set).toHaveBeenNthCalledWith(1, 'feature.selection.filter_list', [
      launcherPath,
      ' Chrome '
    ])
  })

  it('applies Windows normalization only in blacklist mode when switching filters', async () => {
    const rawList = [launcherPath, 'chrome']
    await activate(rawList, SelectionFilterMode.Default)
    expect(hook.setGlobalFilterMode).toHaveBeenLastCalledWith(EXCLUDE_LIST, predefined)
    expectToolbar('wps.exe', true)

    await preferenceService.set('feature.selection.filter_mode', SelectionFilterMode.Blacklist)
    expect(hook.setGlobalFilterMode).toHaveBeenLastCalledWith(EXCLUDE_LIST, [
      'ksolaunch.exe',
      'chrome',
      'wps.exe',
      ...predefined
    ])
    expectToolbar('wps.exe', false)

    await preferenceService.set('feature.selection.filter_mode', SelectionFilterMode.Whitelist)
    expect(hook.setGlobalFilterMode).toHaveBeenLastCalledWith(INCLUDE_LIST, rawList)
    expectToolbar('ksolaunch.exe', false)
    expectToolbar('chrome.exe', true)

    await preferenceService.set('feature.selection.filter_list', ['weixin.exe'])
    expect(hook.setGlobalFilterMode).toHaveBeenLastCalledWith(INCLUDE_LIST, ['weixin.exe'])

    await preferenceService.set('feature.selection.filter_mode', SelectionFilterMode.Blacklist)
    expect(hook.setGlobalFilterMode).toHaveBeenLastCalledWith(EXCLUDE_LIST, ['weixin.exe', ...predefined])
    expectToolbar('et.exe', true)
    expectToolbar('weixin.exe', false)

    await preferenceService.set('feature.selection.filter_mode', SelectionFilterMode.Default)
    expect(hook.setGlobalFilterMode).toHaveBeenLastCalledWith(EXCLUDE_LIST, predefined)
    expectToolbar('weixin.exe', true)
  })

  it('merges the predefined list only in Selected trigger mode', async () => {
    await activate([launcherPath])

    for (const mode of [SelectionTriggerMode.Ctrlkey, SelectionTriggerMode.Shortcut]) {
      await preferenceService.set('feature.selection.trigger_mode', mode)
      expect(hook.setGlobalFilterMode).toHaveBeenLastCalledWith(EXCLUDE_LIST, ['ksolaunch.exe', 'wps.exe'])
    }

    await preferenceService.set('feature.selection.trigger_mode', SelectionTriggerMode.Selected)
    expect(hook.setGlobalFilterMode).toHaveBeenLastCalledWith(EXCLUDE_LIST, ['ksolaunch.exe', 'wps.exe', ...predefined])
  })

  it('retains substring matching for an explicit wps.exe entry', async () => {
    await activate(['wps.exe'])

    expect(hook.setGlobalFilterMode).toHaveBeenLastCalledWith(EXCLUDE_LIST, ['wps.exe', ...predefined])
    expectToolbar('mywps.exe', false)
    expectToolbar('et.exe', true)
  })
})
