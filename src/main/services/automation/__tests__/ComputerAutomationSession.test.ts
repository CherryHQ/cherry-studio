import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { ComputerUse, type ComputerUseClient, type Element, type Snapshot } from '@cherrystudio/computer-use'
import type * as ComputerUseModule from '@cherrystudio/computer-use'
import { BaseService } from '@main/core/lifecycle'
import type { UtilityProcessRequestOptions } from '@main/core/utilityProcess/types'

import { windowSDK } from '../../ComputerUseSdk'
import { ComputerUseService } from '../../ComputerUseService'
import { AutomationOutput } from '../AutomationOutput'
import { AutomationReplService } from '../AutomationReplService'
import { ComputerAutomationSession } from '../ComputerAutomationSession'
import type { AutomationKernelContract } from '../contracts'
import { AutomationKernel } from '../utilityEntries/AutomationKernel'

vi.mock('@cherrystudio/computer-use', async (original) => ({
  ...(process.env.CHERRY_TEST_COMPUTER_SDK
    ? (await import('node:module')).createRequire(import.meta.url)(process.env.CHERRY_TEST_COMPUTER_SDK)
    : await original<typeof ComputerUseModule>()),
  ComputerUse: { start: vi.fn() }
}))

let repl: AutomationReplService | undefined
let service: ComputerUseService
let session: ComputerAutomationSession
let snapshot: Snapshot
let captures: number
let actions: string[]
const signal = new AbortController().signal
const run = (name: string, args = {}) => session.execute(name, args, 'Dia', signal)

beforeEach(() => {
  BaseService.resetInstances()
  MockMainPreferenceServiceUtils.resetMocks()
  MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', true)
  captures = 0
  actions = []
  snapshot = {
    id: 'native-snapshot',
    appSessionId: 'native-session',
    app: { id: 'dia', name: 'Dia' },
    window: { id: 'window', title: 'Article' },
    inputChannel: { kind: 'accessibility' },
    tree: {
      status: 'available',
      elements: Array.from({ length: 1200 }, (_, i) => ({
        id: String(i),
        ...(i ? { parentId: '0' } : {}),
        role: 'AXStaticText',
        name: `第 ${i} 段 "标题" actions=press`,
        value: '正文🚀\\\n'.repeat(60),
        actions: ['click'],
        secondaryActions: []
      })),
      truncated: ['nodes']
    },
    screenshot: { status: 'unavailable', reason: { code: 'CAPTURE_FAILED', message: 'No capture' } }
  }
  const client = {
    listApps: async () => [snapshot.app],
    openAppSession: async () => ({ id: 'native-session', app: snapshot.app, status: 'active' }),
    getAppState: async () => {
      captures++
      return snapshot
    },
    perform: async ({ elementId }: { elementId: string }) => {
      actions.push(elementId)
      return { status: 'completed', appSessionId: 'native-session' }
    },
    onClosed: () => () => {},
    stopAppSession: async () => ({ appSessionId: 'native-session', status: 'stopped', cleanup: 'complete' }),
    close: async () => {}
  } as unknown as ComputerUseClient
  vi.mocked(ComputerUse.start).mockResolvedValue(client)
  service = new (class extends ComputerUseService {
    override createTask(ownerId: string, label: string, signal?: AbortSignal) {
      return super.createTask(ownerId, label, signal, {
        current: () => ({ sessionId: ownerId, topicId: ownerId, bypass: true }),
        waiting: () => {}
      })
    }
  })()
  session = new ComputerAutomationSession(service, service.createTask('owner', 'Conversation'))
})

afterEach(async () => {
  await repl?._doStop()
  repl = undefined
  await service._doStop()
  vi.restoreAllMocks()
})

async function startRepl(traceOperation?: (runId: string, attributes: Record<string, string | number>) => void) {
  const kernel = new AutomationKernel()
  const get = application.getContainer().get.bind(application.getContainer())
  vi.spyOn(application, 'get').mockImplementation(((name: string) => {
    if (name === 'ComputerUseService') return service
    if (name === 'UtilityProcessManager')
      return {
        register: () => {},
        createInstance: () => ({
          request: async (
            _method: string,
            input: AutomationKernelContract['methods']['execute']['input'],
            options: UtilityProcessRequestOptions<never>
          ) =>
            kernel.execute(input, {
              signal: options.signal!,
              callHost: (domain, input) => options.onHostCall!(domain, input, options.signal!),
              emit: () => {},
              logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
            }),
          stop: async () => kernel.dispose(),
          dispose: async () => kernel.dispose()
        })
      }
    return get(name as Parameters<typeof get>[0])
  }) as typeof application.get)
  repl = new AutomationReplService()
  await repl._doInit()
  return repl.beginRun({ kind: 'topic', sessionId: 'topic', ownerId: 'assistant', label: 'Test' }, 'run', () => ({
    browser: false,
    computer: true,
    traceOperation
  }))
}

it('keeps page warnings and selected fields without echoing silent observations or tracing private values', async () => {
  const trace = vi.fn()
  const task = await startRepl(trace)
  await task.execute("var app=await computer.getApp('Dia')")
  expect(trace).not.toHaveBeenCalled()
  MockMainPreferenceServiceUtils.setPreferenceValue('app.developer_mode.enabled', true)
  const hidden = await task.execute(`
    var options = {emit: false}
    var pending = app.getAXState(options)
    options.emit = true
    console.log('selected')
    var page
    page = await pending
  `)
  const text = JSON.stringify(hidden.content)
  expect(hidden.isError).toBe(false)
  expect(text).toContain('selected')
  expect(text).toContain('nextCursor')
  expect(text).toContain('truncated')
  expect(text).not.toContain('正文')
  const fields = await task.execute(
    'page=await app.getAXState({emit:false,cursor:page.page.nextCursor}); page.tree.elements[0].role'
  )
  expect(JSON.stringify(fields.content)).toContain('AXStaticText')
  expect(JSON.stringify(fields.content)).not.toContain('正文')
  const failure = await task.execute(
    "await app.click(page.tree.elements[0].id); await app.typeText('PRIVATE'); await app.click('private-ref')"
  )
  expect(failure.isError).toBe(true)
  expect(failure.structuredContent).toMatchObject({
    execution: {
      events: [
        { operation: 'click', status: 'completed' },
        { operation: 'typeText', status: 'completed' },
        { operation: 'click', status: 'failed', error: { code: 'STALE_SNAPSHOT' } }
      ]
    }
  })
  const cell = z.object({ replContext: z.object({ cell: z.string() }) }).parse(failure.structuredContent)
    .replContext.cell
  expect(trace).toHaveBeenCalledWith(
    'run',
    expect.objectContaining({ cell, operation: 'typeText', status: 'completed' })
  )
  expect(trace).toHaveBeenCalledWith(
    'run',
    expect.objectContaining({ cell, operation: 'click', status: 'failed', code: 'STALE_SNAPSHOT' })
  )
  expect(JSON.stringify(trace.mock.calls)).not.toMatch(/PRIVATE|private-ref|正文|Dia|Article/)
})

it('deduplicates overlapping mailbox observations and reports partial coverage until a visible end', async () => {
  const task = await startRepl()
  await task.execute("var app=await computer.getApp('Dia')")
  const rows = (entries: string[]) => {
    snapshot.tree = {
      status: 'available',
      truncated: [],
      elements: entries.map((value, i) => ({
        id: String(i),
        role: 'row',
        name: 'private',
        value,
        actions: [],
        secondaryActions: []
      }))
    }
  }
  const collect = `
    var view = await app.getAXState({emit: false})
    if (view.window.id !== initialWindow || view.tree.status !== 'available' || view.tree.truncated.length) {
      complete = false
    } else {
      for (const row of view.tree.elements) {
        if (row.value === 'END') { complete = true; break }
        const [message, issue] = row.value.split(':')
        seen.set(message, issue)
      }
    }
    complete ? Array.from(seen.values()).reduce((counts, id) => {
      counts[id] = (counts[id] || 0) + 1
      return counts
    }, {}) : 'partial'`
  rows(['a:1', 'b:2'])
  const setup = 'var initialWindow="window", seen=new Map(),complete=false;'
  const first = await task.execute(setup + collect)
  expect(JSON.stringify(first.content)).toContain('partial')
  rows(['b:2', 'c:1', 'END'])
  const second = await task.execute(collect)
  expect(second.content).toContainEqual({ type: 'text', text: '{"1":2,"2":1}' })
  expect(JSON.stringify(second.content)).not.toContain('private')
  for (const entries of [[], ['b:2', 'c:1']]) {
    rows(entries)
    expect((await task.execute(setup + collect)).content).toContainEqual({ type: 'text', text: 'partial' })
  }
  rows(['a:1', 'END'])
  snapshot.window.id = 'other'
  expect((await task.execute(setup + collect)).content).toContainEqual({ type: 'text', text: 'partial' })
})

it(
  windowSDK
    ? 'uses real SDK windows, locators, deltas and verification and rejects stale targets'
    : 'hides window methods when the installed SDK lacks the window API',
  async () => {
    const native = await vi.mocked(ComputerUse.start).getMockImplementation()!()
    let ambiguous = false
    const frame = () => ({
      ...snapshot,
      id: String(++captures),
      tree: { status: 'available', elements: [element], truncated: [] }
    })
    const element = { id: 'control', role: 'AXButton', name: 'Check', actions: ['click'], secondaryActions: [] }
    const act = vi.fn(async () => ({
      status: 'completed',
      delivery: 'accessibility',
      observation: { status: 'available', snapshot: frame() }
    }))
    Object.assign(native, {
      getCapabilities: async () => ({
        platform: 'darwin',
        capabilities: ['windowSelection', 'getWindowInventory', 'queryControls'].map((name) => ({
          name,
          availability: { status: 'available' }
        }))
      }),
      listAppSessions: async () => [],
      getWindowInventory: async () => ({
        appSessionId: snapshot.appSessionId,
        windows: [snapshot.window],
        complete: true
      }),
      getAppState: async () => frame(),
      queryControls: async () => ({
        appSessionId: snapshot.appSessionId,
        windowId: snapshot.window.id,
        snapshotId: String(++captures),
        inspected: 1,
        matchCount: ambiguous ? 2 : 1,
        matches: [element],
        incomplete: []
      }),
      act
    })
    const task = await startRepl()
    const opened = await task.execute("var app=await computer.getApp('Dia');typeof app.getWindows")
    expect(opened.isError).toBe(false)
    if (process.env.CHERRY_TEST_COMPUTER_SDK) expect(windowSDK).toBeDefined()
    if (!windowSDK) {
      expect(JSON.stringify(opened.content)).not.toContain('Window operations')
      expect((await task.execute('Boolean(app.getWindows)')).content).toContainEqual({ type: 'text', text: 'false' })
      return
    }
    expect(JSON.stringify(opened.content)).toContain('Window operations')
    const selected = await task.execute(
      'var windows=await app.getWindows(); var win=await app.getWindow(windows.windows[0].id)'
    )
    expect(selected.isError).toBe(false)
    const page = await task.execute(
      "var selector={role:'AXButton'}; var matches=await win.query(selector,{emit:false}); matches.matchCount"
    )
    expect(page.content).toContainEqual({ type: 'text', text: '1' })
    expect(JSON.stringify(page.content)).not.toContain('Check')
    const delta = await task.execute(
      'var first=await win.getAXState({emit:false});var second=await win.getAXState({since:first.revision,emit:false});second.kind'
    )
    expect(delta.content).toContainEqual({ type: 'text', text: 'delta' })
    const result = await task.execute(
      'var button=win.locator(selector);await button.click();await button.waitFor({exists:true},{stableSamples:1,timeoutMs:1000})'
    )
    expect(result.structuredContent).toMatchObject({
      execution: {
        events: [{ operation: 'locatorAct', status: 'completed', receipt: { delivery: 'accessibility' } }]
      }
    })
    expect(JSON.stringify(result.content)).toContain('satisfied')
    expect(act).toHaveBeenCalledWith(
      expect.objectContaining({ allowGlobalInput: false, elementId: 'control' }),
      expect.objectContaining({ includeDelivery: true })
    )
    ambiguous = true
    const rejected = await task.execute('await button.click()')
    expect(rejected.isError).toBe(true)
    expect(act).toHaveBeenCalledTimes(1)
    ambiguous = false
    const enter = await task.execute("await win.pressKey('Return')")
    expect(enter.isError).toBe(false)
    expect(act).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'pressKey', key: 'Return', appSessionId: snapshot.appSessionId }),
      expect.objectContaining({ includeDelivery: true })
    )
    snapshot.window.id = 'different'
    const stale = await task.execute('await button.click()')
    expect(stale.isError).toBe(true)
    expect((await task.execute("await win.pressKey('Return')")).isError).toBe(true)
    expect(act).toHaveBeenCalledTimes(2)
  }
)

describe('computer AX pages', () => {
  it.each<Snapshot['inputChannel']>([
    { kind: 'accessibility' },
    { kind: 'page', page: 'Article' },
    { kind: 'accessibility', reason: { code: 'UNSUPPORTED_CAPABILITY', message: 'Page input unavailable' } }
  ])('delivers input channel %j and structured fields through the real JS kernel', async (inputChannel) => {
    snapshot.inputChannel = inputChannel
    const run = await startRepl()
    if (!repl) throw new Error('Missing REPL')
    for (const code of [
      "var app = await computer.getApp('Dia')",
      'var state = await app.getAXState({ maxTreeNodes: 1200, textLimit: 2000 });',
      'state = await app.getAXState({ cursor: state.page.nextCursor })'
    ]) {
      const result = await run.execute(code)
      expect(result.isError).toBe(false)
      const cell = z.object({ replContext: z.object({ cell: z.string() }) }).parse(result.structuredContent)
        .replContext.cell
      expect(repl.getCallApps(cell)).toEqual([{ id: 'dia', name: 'Dia', identity: undefined }])
      expect(result).not.toHaveProperty('_meta')
      const texts = result.content.filter((part) => part.type === 'text').map((part) => part.text)
      expect(Buffer.byteLength(texts.join('\n'))).toBeLessThan(20 * 1024)
      const observation = texts.filter((text) => text.startsWith('OBSERVATION '))
      expect(observation).toHaveLength(1)
      const state = JSON.parse(observation[0].slice(observation[0].indexOf('\n') + 1))
      expect(state).not.toHaveProperty('text')
      expect(state.inputChannel).toEqual(inputChannel)
      expect(texts.filter((text) => text.includes('第 '))).toHaveLength(1)
      expect(observation[0]).not.toContain('OMITTED')
    }
    const extracted = await run.execute(
      "state.tree.elements.filter(e => e.role === 'AXStaticText').slice(0, 1).map(e => ({ name: e.name, value: e.value, actions: e.actions }))"
    )
    expect(extracted.isError).toBe(false)
    expect(
      repl.getCallApps(
        z.object({ replContext: z.object({ cell: z.string() }) }).parse(extracted.structuredContent).replContext.cell
      )
    ).toEqual([])
    const result = extracted.content.find((part) => part.type === 'text' && part.text.startsWith('[{'))
    if (result?.type !== 'text') throw new Error('Missing extracted value')
    expect(JSON.parse(result.text)).toEqual([
      { name: expect.stringContaining('actions=press'), value: '正文🚀\\\n'.repeat(60), actions: ['click'] }
    ])
    expect(captures).toBe(2)
    const repeated = await run.execute('await app.getAXState(); await app.getAXState()')
    const repeatedCell = z.object({ replContext: z.object({ cell: z.string() }) }).parse(repeated.structuredContent)
      .replContext.cell
    expect(repl.getCallApps(repeatedCell)).toHaveLength(1)
  })

  it.each(['getScreenshot', 'getAXStateAndScreenshot'])('includes the page input target in %s', async (method) => {
    snapshot.inputChannel = { kind: 'page', page: 'Article' }
    await run('getApp', { query: 'Dia' })
    const result = await run(method)
    expect(result.value).toMatchObject({ inputChannel: { kind: 'page', page: 'Article' } })
    if (!('displayValue' in result)) throw new Error('Missing model observation')
    expect(result.displayValue).toMatchObject({ inputChannel: { kind: 'page', page: 'Article' } })
  })

  it('delivers a large multilingual tree as complete structured nodes without recapturing or omitting it', async () => {
    let result = await run('getApp', { query: 'Dia' })
    const elements: Element[] = []
    if (!('displayValue' in result)) throw new Error('Missing AX')
    const observationId = result.displayValue.id
    expect(Buffer.byteLength(JSON.stringify(result.displayValue))).toBeLessThanOrEqual(4_000)
    do {
      if (!('displayValue' in result)) throw new Error('Missing model observation')
      const page = result.displayValue
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(16_000)
      expect(page).not.toHaveProperty('text')
      expect(page).toMatchObject({ id: observationId, tree: { status: 'available', truncated: ['nodes'] } })
      if (page.tree?.status !== 'available') throw new Error('AX unavailable')
      expect(page.page).toMatchObject({ offset: elements.length, returned: page.tree.elements.length, total: 1200 })
      expect(page.tree.elements.length).toBeGreaterThan(0)
      elements.push(...page.tree.elements)
      const output = new AutomationOutput()
      output.add(page)
      expect(JSON.stringify(output.content())).not.toContain('OMITTED')
      if (!page.page?.nextCursor) break
      result = await run('getAXState', { cursor: page.page.nextCursor })
    } while (elements.length <= 1200)
    expect(elements).toHaveLength(1200)
    expect(captures).toBe(1)
    expect(new Set(elements.map((element) => element.id)).size).toBe(1200)
    expect(elements[1199]).toMatchObject({
      name: '第 1199 段 "标题" actions=press',
      value: '正文🚀\\\n'.repeat(60),
      parentId: elements[0].id,
      actions: ['click']
    })
    await run('click', { ref: elements[1199].id })
    expect(actions).toEqual(['1199'])
  })

  it.each(['click', 'getAXState', 'getScreenshot', 'getApp'])('invalidates old cursors after %s', async (operation) => {
    const first = await run('getApp', { query: 'Dia' })
    if (!('displayValue' in first) || first.displayValue.tree?.status !== 'available') throw new Error('Missing AX')
    const cursor = first.displayValue.page?.nextCursor
    expect(cursor).toBeTruthy()
    await run(
      operation,
      operation === 'click'
        ? { ref: first.displayValue.tree.elements[0].id }
        : operation === 'getApp'
          ? { query: 'Dia' }
          : {}
    )
    await expect(run('getAXState', { cursor })).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' })
  })

  it('rejects a cached page after the user stops control', async () => {
    const first = await run('getApp', { query: 'Dia' })
    if (!('displayValue' in first)) throw new Error('Missing AX')
    await service.stopApp('owner', 'dia')
    await expect(run('getAXState', { cursor: first.displayValue.page?.nextCursor })).rejects.toMatchObject({
      code: 'UNKNOWN_APP_SESSION'
    })
    expect(captures).toBe(1)
  })
  it('does not authorize an undisplayed node or consume a valid cursor on an invalid read', async () => {
    const first = await run('getApp', { query: 'Dia' })
    if (!('displayValue' in first)) throw new Error('Missing AX')
    await expect(run('click', { ref: `${first.displayValue.id}:1199` })).rejects.toMatchObject({
      code: 'STALE_SNAPSHOT'
    })
    await expect(run('getAXState', { cursor: 'invented' })).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' })
    const next = await run('getAXState', { cursor: first.displayValue.page?.nextCursor })
    expect(next.value).toMatchObject({ page: { offset: first.displayValue.page?.returned } })
    expect(actions).toEqual([])
    expect(captures).toBe(1)
    await expect(run('getAXState', { cursor: first.displayValue.page?.nextCursor })).rejects.toMatchObject({
      code: 'STALE_SNAPSHOT'
    })
  })

  it('rechecks disabled control on cached reads and rejects cursors from another run', async () => {
    const first = await run('getApp', { query: 'Dia' })
    if (!('displayValue' in first)) throw new Error('Missing AX')
    const cursor = first.displayValue.page?.nextCursor
    MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', false)
    await expect(run('getAXState', { cursor })).rejects.toMatchObject({ code: 'CONTROL_DISABLED' })
    MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', true)
    session = new ComputerAutomationSession(service, service.createTask('other', 'Other run'))
    await expect(run('getAXState', { cursor })).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' })
    expect(captures).toBe(1)
  })

  it('reports a single oversized node explicitly instead of returning an empty successful page', async () => {
    await run('getApp', { query: 'Dia' })
    if (snapshot.tree.status !== 'available') throw new Error('Missing AX')
    snapshot.tree.elements = [{ ...snapshot.tree.elements[0], name: '🚀'.repeat(2000), value: '🚀'.repeat(2000) }]
    await expect(run('getAXState', { textLimit: 2000 })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('textLimit: 200')
    })
    await expect(run('typeText', { text: 'do not type' })).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' })
    expect(actions).toEqual([])
  })

  it('distinguishes native unavailability from an available empty tree', async () => {
    snapshot.tree = {
      status: 'unavailable',
      reason: { code: 'PERMISSION_REQUIRED', message: 'Accessibility required' }
    }
    const unavailable = await run('getApp', { query: 'Dia' })
    expect(unavailable.value).toMatchObject({ tree: snapshot.tree })
    expect(unavailable.value).not.toHaveProperty('page')
    snapshot.tree = { status: 'available', elements: [], truncated: [] }
    const empty = await run('getAXState')
    expect(empty.value).toMatchObject({ tree: snapshot.tree, page: { offset: 0, returned: 0, total: 0 } })
    if (!('displayValue' in empty)) throw new Error('Missing AX')
    expect(empty.displayValue.page?.nextCursor).toBeUndefined()
  })
  it('invalidates pages across aliases of the same native app session', async () => {
    const first = await run('getApp', { query: 'Dia' })
    if (!('displayValue' in first)) throw new Error('Missing AX')
    await session.execute('getApp', { query: 'dia' }, undefined, signal)
    await expect(run('getAXState', { cursor: first.displayValue.page?.nextCursor })).rejects.toMatchObject({
      code: 'STALE_SNAPSHOT'
    })
  })
})

it('reports the resolved target outside the result for binding and subsequent observations', async () => {
  const apps: unknown[] = []
  snapshot.tree = { status: 'available', elements: [], truncated: [] }
  const result = await session.execute('getApp', { query: 'Dia' }, undefined, signal, (app) => apps.push(app))
  expect(apps).toEqual([{ id: 'dia', name: 'Dia' }])
  expect(result).not.toHaveProperty('icon')
  expect(result).not.toHaveProperty('_meta')
  apps.length = 0
  await session.execute('getAXState', {}, 'Dia', signal, (app) => apps.push(app))
  expect(apps).toEqual([{ id: 'dia', name: 'Dia' }])
})
