import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import {
  ComputerUse,
  ComputerUseError,
  type ComputerUseClient,
  type Element,
  type Snapshot
} from '@cherrystudio/computer-use'
import type * as ComputerUseModule from '@cherrystudio/computer-use'
import { BaseService } from '@main/core/lifecycle'
import type { UtilityProcessRequestOptions } from '@main/core/utilityProcess/types'

import { ComputerUseService } from '../../ComputerUseService'
import { AutomationOutput } from '../AutomationOutput'
import { AutomationReplService } from '../AutomationReplService'
import { ComputerAutomationSession } from '../ComputerAutomationSession'
import type { AutomationKernelContract } from '../contracts'
import { AutomationKernel } from '../utilityEntries/AutomationKernel'

vi.mock('@cherrystudio/computer-use', async (original) => ({
  ...(await original<typeof ComputerUseModule>()),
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
    getCapabilities: async () => ({ platform: 'darwin', capabilities: [] }),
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
  vi.unstubAllGlobals()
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

it('preserves the requested mouse button and rejects invalid clicks before dispatch', async () => {
  if (snapshot.tree.status !== 'available') throw new Error('Missing test tree')
  snapshot.tree.elements = snapshot.tree.elements.slice(0, 2)
  snapshot.tree.truncated = []
  const task = await startRepl()
  const perform = vi.spyOn(service, 'perform')
  const opened = await task.execute(
    "var app=await computer.getApp('Dia');var state=await app.getAXState({emit:false});var ref=state.tree.elements[1].id"
  )
  expect(opened.isError).toBe(false)
  expect((await task.execute("await app.click(ref,{button:'right'})")).isError).toBe(false)
  expect(perform.mock.calls[0]?.[1]).toMatchObject({ type: 'click', button: 'right', elementId: '1' })
  expect((await task.execute("await app.click(ref,{button:'right'})")).isError).toBe(true)
  await task.execute('ref=(await app.getAXState({emit:false})).tree.elements[1].id')
  expect((await task.execute("await app.click(ref,{button:'bogus'})")).isError).toBe(true)
  expect((await task.execute('await app.click(ref,{count:4})')).isError).toBe(true)
  expect((await task.execute("await app.clickAt(5,6,{button:'right'})")).isError).toBe(true)
  expect(perform).toHaveBeenCalledTimes(1)
  expect((await task.execute('await app.click(ref,{count:2})')).isError).toBe(false)
  expect(perform.mock.calls[1]?.[1]).toMatchObject({ type: 'click', count: 2, elementId: '1' })
})

it('uses screenshot pixels for context clicks and expires them before the next drag', async () => {
  snapshot.screenshot = {
    status: 'available',
    image: { mimeType: 'image/png', width: 240, height: 180, data: new Uint8Array([1, 2, 3]) }
  }
  const task = await startRepl()
  const perform = vi.spyOn(service, 'perform')
  const click = await task.execute(`var app=await computer.getApp('Dia')
    await app.getScreenshot()
    await app.clickAt(30,45,{button:'right'})`)
  expect(click.isError).toBe(false)
  expect(perform.mock.calls[0]?.[1]).toMatchObject({ type: 'click', button: 'right', x: 30, y: 45 })
  const drag = 'await app.drag({x:10,y:20},{x:50,y:60})'
  expect((await task.execute(drag)).isError).toBe(true)
  expect(perform).toHaveBeenCalledTimes(1)
  expect((await task.execute('await app.getScreenshot();' + drag)).isError).toBe(false)
  expect(perform.mock.calls[1]?.[1]).toMatchObject({ type: 'drag', from: { x: 10, y: 20 }, to: { x: 50, y: 60 } })
})

it('finds a field outside the binding preview without leaking silent results, replaying input or recapturing', async () => {
  if (snapshot.tree.status !== 'available') throw new Error('Missing test tree')
  snapshot.tree.elements = snapshot.tree.elements.slice(0, 114)
  snapshot.tree.truncated = []
  snapshot.tree.elements[97] = {
    id: '97',
    role: 'AXTextField',
    name: 'Private search',
    actions: ['setValue'],
    secondaryActions: []
  }
  const task = await startRepl()
  const opened = await task.execute("var app = await computer.getApp('Dia')")
  expect((await task.execute('Boolean(app.getWindows || app.locator)')).content).toContainEqual({
    type: 'text',
    text: 'false'
  })
  expect(JSON.stringify(opened.content)).not.toContain('Private search')
  const preview = opened.content.find((part) => part.type === 'text' && part.text.startsWith('OBSERVATION '))
  if (preview?.type !== 'text') throw new Error('Missing preview')
  expect(JSON.parse(preview.text.slice(preview.text.indexOf('\n') + 1)).controlRoles).toContainEqual({
    role: 'AXTextField',
    count: 1
  })
  const hidden = await task.execute("var q = await app.query({role:'AXTextField',action:'setValue'}, {emit:false}); q")
  expect(hidden.isError).toBe(false)
  expect(JSON.stringify(hidden.content)).not.toContain('Private search')
  expect(JSON.stringify(hidden.content)).toContain('matchCount')
  const manual = await task.execute('await computer.documentation()')
  expect(JSON.stringify(manual.content)).toContain('getAXStateAndScreenshot')
  expect(JSON.stringify(opened.content)).not.toContain('getAXStateAndScreenshot')
  expect((await task.execute('q.matches[0].name')).content).toContainEqual({ type: 'text', text: 'Private search' })
  expect(captures).toBe(1)
  const written = await task.execute("await app.setValue(q.matches[0].ref, 'example')")
  expect(written.structuredContent).toMatchObject({
    execution: {
      events: [
        {
          receipt: {
            status: 'completed',
            dispatched: true,
            assessment: { outcome: 'unverifiable', commit: 'unproven' }
          }
        }
      ]
    }
  })
  expect((await task.execute("await app.query({role:'AXTextField'})")).isError).toBe(true)
  expect((await task.execute("await app.setValue(q.matches[0].ref,'again')")).isError).toBe(true)
  expect(actions).toEqual(['97'])
})

it('keeps preview refs actionable and defers the common manual until requested', async () => {
  const task = await startRepl()
  snapshot.tree = {
    status: 'available',
    truncated: [],
    elements: [
      { id: 'root', name: 'Options', role: 'AXGroup', actions: [], secondaryActions: [] },
      {
        id: 'child',
        parentId: 'root',
        name: 'Select',
        role: 'AXButton',
        actions: ['click'],
        secondaryActions: [],
        bounds: { x: 0, y: 0, width: 15, height: 22 }
      }
    ]
  }
  const first = await task.execute("var app=await computer.getApp('Dia')")
  const part = first.content.find((x) => x.type === 'text' && x.text.startsWith('OBSERVATION '))
  if (part?.type !== 'text') throw Error('Missing preview')
  const preview = JSON.parse(part.text.slice(part.text.indexOf('\n') + 1))
  expect(preview.tree.elements[1]).toMatchObject({
    name: 'Select',
    role: 'AXButton',
    actions: ['click'],
    parentIndex: 0
  })
  expect(preview.tree.elements[1]).not.toHaveProperty('bounds')
  const manual = await task.execute('await computer.documentation()')
  const common = manual.content.find((x) => x.type === 'text' && x.text.startsWith('# Automation REPL'))
  expect(common).toBeDefined()
  expect(first.content).not.toContainEqual(common)
  const click = await task.execute('await app.click(' + JSON.stringify(preview.tree.elements[1].id) + ')')
  expect(click.isError).toBe(false)
  expect(actions).toEqual(['child'])
  const state = await task.execute('var state=await app.getAXState({emit:false});state.tree.elements[1].bounds.height')
  expect(state.content).toContainEqual({ type: 'text', text: '22' })
  expect((await task.execute('await app.click(' + JSON.stringify(preview.tree.elements[1].id) + ')')).isError).toBe(
    true
  )
})

it('separates result limits, incomplete captures, missing controls and unavailable AX', async () => {
  await run('getApp', { query: 'Dia' })
  const result = await run('appQuery', { selector: { role: 'AXStaticText' }, limit: 1, emit: false })
  expect(result).toMatchObject({ summary: { matchCount: 1200, returned: 1, limited: true, incomplete: ['nodes'] } })
  if (!('summary' in result)) throw new Error('Missing query coverage')
  expect(JSON.stringify(result.summary)).not.toContain('正文')
  const large = await run('appQuery', { selector: { role: 'AXStaticText' }, limit: 100 })
  const { matches, limited } = z.object({ matches: z.array(z.unknown()), limited: z.boolean() }).parse(large.value)
  expect(matches.length).toBeGreaterThan(0)
  expect(Buffer.byteLength(JSON.stringify(matches))).toBeLessThanOrEqual(16_000)
  expect(limited).toBe(true)
  await expect(run('appQuery', { selector: { titel: 'wrong' } })).rejects.toThrow()
  await run('getScreenshot')
  await expect(run('appQuery', { selector: {} })).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' })
  snapshot.tree = { status: 'available', elements: [], truncated: [] }
  await run('getAXState')
  expect(await run('appQuery', { selector: { name: 'absent' } })).toMatchObject({
    value: { matchCount: 0, matches: [], incomplete: [], limited: false }
  })
  snapshot.tree = { status: 'unavailable', reason: { code: 'PERMISSION_REQUIRED', message: 'No AX' } }
  await run('getAXState')
  expect(await run('appQuery', { selector: { role: 'AXButton' } })).toMatchObject({
    value: { incomplete: ['unavailable'] }
  })
})

it('computes over a full capture without echoing rows or advancing the AX cursor', async () => {
  if (snapshot.tree.status !== 'available') throw Error('Missing test tree')
  snapshot.tree.truncated = []
  snapshot.tree.elements = snapshot.tree.elements.slice(0, 125)
  const task = await startRepl()
  await task.execute("var app=await computer.getApp('Dia')")
  await task.execute('var first=await app.getAXState({emit:false})')
  const rows = await task.execute("var rows=await app.collect({role:'AXStaticText'}); rows")
  expect(rows.isError).toBe(false)
  expect(JSON.stringify(rows.content)).not.toContain('正文')
  expect((await task.execute('rows.filter(r=>r.value.includes("正文")).length')).content).toContainEqual({
    type: 'text',
    text: '125'
  })
  expect((await task.execute('await app.getAXState({cursor:first.page.nextCursor,emit:false})')).isError).toBe(false)
  expect(captures).toBe(2)
  snapshot.tree.truncated = ['nodes']
  const partial = await task.execute('await app.collect({})')
  expect(partial.isError).toBe(true)
  expect(JSON.stringify(partial.content)).toContain('nodes')
  expect(JSON.stringify(partial.content)).not.toContain('正文')
})

it('limits query continuations to one selector, one use and one authorized capture', async () => {
  await run('getApp', { query: 'Dia' })
  const read = async (cursor?: string) =>
    z.object({ nextCursor: z.string() }).parse((await run('appQuery', { selector: {}, limit: 1, cursor })).value)
      .nextCursor
  const first = await read()
  await expect(run('appQuery', { selector: { role: 'AXButton' }, cursor: first })).rejects.toMatchObject({
    code: 'STALE_SNAPSHOT'
  })
  const continued = await run('appQuery', { selector: {}, cursor: first })
  expect(continued.value).toMatchObject({ returned: 1 })
  const next = z.object({ nextCursor: z.string() }).parse(continued.value).nextCursor
  await expect(read(first)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' })
  await run('getAXState')
  await expect(read(next)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' })
})

it('separates native IDs from labels and collects only complete window queries', async () => {
  const native = await vi.mocked(ComputerUse.start).getMockImplementation()!()
  let missing = false
  let pageSize: number | undefined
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
    queryControls: async ({ cursor, limit }: { cursor?: { token: string }; limit?: number }) => {
      if (cursor && limit !== pageSize) throw new ComputerUseError('STALE_SNAPSHOT', 'Changed page size')
      pageSize = limit
      const second = cursor?.token === 'more'
      return {
        appSessionId: snapshot.appSessionId,
        windowId: snapshot.window.id,
        snapshotId: 'capture',
        inspected: 2,
        matchCount: 2,
        matches: [
          {
            id: second ? '2' : '1',
            role: 'AXButton',
            name: second ? 'M02' : 'M01',
            actions: ['click'],
            secondaryActions: [],
            bounds: { x: 1, y: 2, width: 3, height: 4 }
          }
        ],
        incomplete: [],
        nextCursor: second || missing ? undefined : { snapshotId: 'capture', token: 'more' }
      }
    }
  })
  const task = await startRepl()
  await task.execute("var app=await computer.getApp('Dia')")
  const page = await task.execute(
    "var sel={role:'AXButton'}; var p=await app.query(sel,{limit:1,emit:false}); (await app.query(sel,{cursor:p.nextCursor,emit:false})).matches[0].name"
  )
  expect(page.content).toContainEqual({ type: 'text', text: 'M02' })
  const shown = await task.execute("console.log('selected'); var q=await app.query({role:'AXButton'}); q")
  const text = shown.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n')
  expect(text).toContain('M01')
  expect(text).not.toContain('"id":"1"')
  expect(text).not.toContain('bounds')
  expect((await task.execute('q.matches[0].bounds.width')).content).toContainEqual({ type: 'text', text: '3' })
  const total = await task.execute("var rows=await app.collect({role:'AXButton'}); rows.map(x=>x.name).join(',')")
  expect(total.content).toContainEqual({ type: 'text', text: 'M01,M02' })
  missing = true
  expect((await task.execute("await app.collect({role:'AXButton'})")).isError).toBe(true)
})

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

it('offers observation methods without input examples on a read-only X11 binding', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }))
  vi.stubEnv('WAYLAND_DISPLAY', undefined)
  vi.stubEnv('XDG_SESSION_TYPE', 'x11')
  try {
    vi.mocked(ComputerUse.start).mockRejectedValueOnce(new ComputerUseError('UNSUPPORTED_CAPABILITY', 'No idle source'))
    const task = await startRepl()
    const opened = await task.execute("var app=await computer.getApp('Dia')")
    expect(opened.isError).toBe(false)
    const guide = opened.content.map((part) => (part.type === 'text' ? part.text : '')).join(' ')
    expect(guide).toContain('app.query(')
    expect(guide).not.toMatch(/\.(click|drag|setValue|scroll|typeText|pressKey)\(/)
    expect((await task.execute("await app.pressKey('Return')")).isError).toBe(true)
    expect(actions).toEqual([])
    await task.finish()
  } finally {
    vi.unstubAllEnvs()
  }
})

it('keeps protections opt-in, stops existing tasks on revocation and preserves capability checks', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }))
  const native = await vi.mocked(ComputerUse.start).getMockImplementation()!()
  const start = vi.mocked(ComputerUse.start)
  Object.assign(native, {
    getPermissionStatus: async () => ({ permissions: [] }),
    getCapabilities: async () => ({
      platform: 'darwin',
      capabilities: [
        { name: 'pointerActivity', availability: { status: 'available' } },
        { name: 'lockedUse', availability: { status: 'unavailable' } }
      ]
    })
  })
  await service._doInit()
  expect(await service.getPermissionStatus()).toMatchObject({ features: { pointerActivity: true, lockedUse: false } })
  const standard = service.createTask('baseline', 'Conversation')
  await service.listApps(standard)
  expect(start.mock.lastCall?.[0]).toMatchObject({ taskOptions: { inputGap: expect.anything() } })
  expect(start.mock.lastCall?.[0]).not.toHaveProperty('taskOptions.pointerActivity')
  expect(start.mock.lastCall?.[0]).not.toHaveProperty('taskOptions.lockedUse')
  MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.agent_control.pointer_activity', true)
  expect(standard.closed).toBe(true)
  const active = service.createTask('baseline', 'Conversation')
  await service.listApps(active)
  expect(start.mock.lastCall?.[0]).toMatchObject({ taskOptions: { pointerActivity: true } })
  MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.agent_control.pointer_activity', false)
  expect(active.closed).toBe(true)
  MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.agent_control.locked_use', true)
  start.mockRejectedValueOnce(new Error('Missing components'))
  await expect(service.listApps(service.createTask('baseline', 'Conversation'))).rejects.toThrow('Missing components')
  expect(start.mock.lastCall?.[0]).toMatchObject({ taskOptions: { lockedUse: true } })
})

it('uses real SDK windows, locators, deltas and verification and rejects stale targets', async () => {
  const native = await vi.mocked(ComputerUse.start).getMockImplementation()!()
  let ambiguous = false
  const frame = () => ({
    ...snapshot,
    id: String(++captures),
    tree: { status: 'available', elements: [element, { ...marker }], truncated: [] }
  })
  const element = { id: 'control', role: 'AXButton', name: 'Check', actions: ['click'], secondaryActions: [] }
  const marker = {
    id: 'status',
    role: 'AXStaticText',
    name: 'Status',
    value: 'Ready',
    actions: [],
    secondaryActions: []
  }
  const act = vi.fn(async () => {
    marker.value = 'Saved'
    return {
      status: 'completed',
      delivery: 'accessibility',
      observation: { status: 'available', snapshot: frame() }
    }
  })
  const getAppState = vi.fn(async () => frame())
  const query = vi.fn(async () => ({
    snapshot: { ...frame(), tree: { status: 'available', elements: [element], truncated: [] } },
    truncated: true,
    stopReason: 'limit',
    visitedNodes: 2
  }))
  Object.assign(native, {
    query,
    getCapabilities: async () => ({
      platform: 'darwin',
      capabilities: ['windowSelection', 'getWindowInventory', 'queryControls', 'query'].map((name) => ({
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
    getAppState,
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
  const controls = await task.execute("var q=await app.query({role:'AXButton'}); q.matches[0].name")
  expect(controls.content).toContainEqual({ type: 'text', text: 'Check' })
  expect((await task.execute("await app.locator({name:'Status'}).verify({value:'Ready'})")).isError).toBe(false)
  const checked = await task.execute(
    "await app.waitFor([{selector:{name:'Status'},expect:{value:'Ready'}}],{stableSamples:1,timeoutMs:1000})"
  )
  expect(JSON.stringify(checked.content)).toContain('satisfied')
  const docs = await task.execute('await computer.documentation()')
  expect(JSON.stringify(docs.content)).toContain('app.getWindows()')
  expect(JSON.stringify(opened.content)).not.toContain('getAXStateAndScreenshot')
  expect(JSON.stringify(docs.content).length).toBeGreaterThan(JSON.stringify(opened.content).length)
  const selected = await task.execute(
    'var windows=await app.getWindows(); var win=await app.getWindow(windows.windows[0].id)'
  )
  expect(selected.isError).toBe(false)
  const page = await task.execute(
    "var selector={role:'AXButton'}; var matches=await win.query(selector,{emit:false}); matches.matchCount"
  )
  expect(page.content).toContainEqual({ type: 'text', text: '1' })
  expect(JSON.stringify(page.content)).not.toContain('Check')
  const search = await task.execute(
    "var hit=await win.search({text:'Check',limit:1,emit:false});hit.matches[0].name.length"
  )
  expect(search.content).toContainEqual({ type: 'text', text: '5' })
  expect(JSON.stringify(search.content)).toContain('limit')
  expect(JSON.stringify(search.content)).not.toContain('Check')
  expect(query).toHaveBeenCalledWith(
    { appSessionId: snapshot.appSessionId, windowId: snapshot.window.id, text: 'Check', limit: 1 },
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  )
  expect((await task.execute("await win.search({role:'AXButton',windowId:'other'})")).isError).toBe(true)
  expect(query).toHaveBeenCalledTimes(1)
  const delta = await task.execute(
    'var first=await win.getAXState({emit:false});var second=await win.getAXState({since:first.revision,emit:false});second.kind'
  )
  expect(delta.content).toContainEqual({ type: 'text', text: 'delta' })
  const forged = await task.execute("await win.locator(selector).setValue('new',{ifRevision:'invalid'})")
  expect(forged.isError).toBe(true)
  expect(JSON.stringify(forged.content)).toContain('STALE_SNAPSHOT')
  const rebuilt = await task.execute(
    'var next=await win.getAXState({since:second.revision,materialize:true,emit:false});next.elements[1].value'
  )
  expect(rebuilt.content).toContainEqual({ type: 'text', text: 'Ready' })
  expect(JSON.stringify(rebuilt.content)).not.toContain('native-session')
  const activity = await task.execute('var activity=await win.getActivity();activity.status')
  expect(activity.content).toContainEqual({ type: 'text', text: 'unknown' })
  marker.value = 'Changed'
  const changed = await task.execute('var button=win.locator(selector);await button.click({ifRevision:next.revision})')
  expect(changed.isError).toBe(true)
  expect(JSON.stringify(changed.content)).toContain('STALE_SNAPSHOT')
  expect(act).not.toHaveBeenCalled()
  const visible = await task.execute('var visible=await win.getAXState()')
  expect(JSON.stringify(visible.content)).toContain('Check')
  const repeated = await task.execute(
    "console.log('read');var full=await win.getAXState({since:visible.revision,materialize:true});full"
  )
  const diff = repeated.content.find((x) => x.type === 'text' && x.text.startsWith('OBSERVATION '))
  if (diff?.type !== 'text') throw Error('Missing delta')
  expect(JSON.parse(diff.text.slice(diff.text.indexOf('\n') + 1))).toMatchObject({
    kind: 'delta',
    updated: [],
    added: [],
    removed: []
  })
  expect(JSON.stringify(repeated.content)).not.toContain('Check')
  expect((await task.execute('full.elements[0].name')).content).toContainEqual({ type: 'text', text: 'Check' })
  marker.value = 'Confirmed'
  const changedFrame = await task.execute(
    'var rebuilt=await win.getAXState({since:full.revision,materialize:true});rebuilt'
  )
  expect(JSON.stringify(changedFrame.content)).toContain('Confirmed')
  expect(JSON.stringify(changedFrame.content)).not.toContain('Check')
  expect((await task.execute('rebuilt.elements[1].value')).content).toContainEqual({
    type: 'text',
    text: 'Confirmed'
  })
  marker.value = 'Changed'
  const recovered = await task.execute("await win.getAXState({since:'expired',materialize:true})")
  expect(JSON.stringify(recovered.content)).toContain('Check')
  const result = await task.execute(
    `var fresh=await win.getAXState({emit:false})
      await button.click({button:'right',ifRevision:fresh.revision,commit:{selector:{name:'Status'},acceptedValue:'Saved'}})
      await button.waitFor({exists:true},{stableSamples:1,timeoutMs:1000})`
  )
  expect(result.structuredContent).toMatchObject({
    execution: {
      events: [
        {
          operation: 'locatorAct',
          status: 'completed',
          receipt: { delivery: 'accessibility', assessment: { commit: 'committed' } }
        }
      ]
    }
  })
  expect(JSON.stringify(result.content)).toContain('satisfied')
  expect(act).toHaveBeenCalledWith(
    expect.objectContaining({ allowGlobalInput: false, elementId: 'control', button: 'right' }),
    expect.objectContaining({ includeDelivery: true })
  )
  ambiguous = true
  const rejected = await task.execute('await app.locator(selector).click()')
  expect(rejected.isError).toBe(true)
  expect(act).toHaveBeenCalledTimes(1)
  ambiguous = false
  const confirmed = await task.execute(
    'await app.locator(selector).click({commit:{selector:{name:"Status"},acceptedValue:"Saved"}})'
  )
  expect(confirmed.structuredContent).toMatchObject({
    execution: { events: [{ receipt: { dispatched: true, assessment: { commit: 'unproven' } } }] }
  })
  const shot = await task.execute("await win.getScreenshot({format:'jpeg',maxDimension:800,jpegQuality:0.75})")
  expect(shot.isError).toBe(false)
  expect(getAppState).toHaveBeenLastCalledWith(
    expect.objectContaining({
      appSessionId: snapshot.appSessionId,
      windowId: snapshot.window.id,
      includeScreenshot: true,
      includeAX: false,
      screenshot: { format: 'jpeg', maxDimension: 800, jpegQuality: 0.75 }
    }),
    expect.anything()
  )
  expect((await task.execute("await win.getScreenshot({format:'jpeg',maxDimension:0})")).isError).toBe(true)
  const enter = await task.execute("await win.pressKey('Return',{keyMethod:'skyKey'})")
  expect(enter.isError).toBe(false)
  expect(act).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: 'pressKey',
      key: 'Return',
      keyMethod: 'skyKey',
      appSessionId: snapshot.appSessionId
    }),
    expect.objectContaining({ includeDelivery: true })
  )
  snapshot.window.id = 'different'
  expect((await task.execute("await win.search({role:'AXButton'})")).isError).toBe(true)
  expect((await task.execute('await win.getScreenshot()')).isError).toBe(true)
  const stale = await task.execute('await button.click()')
  expect(stale.isError).toBe(true)
  expect((await task.execute("await win.pressKey('Return')")).isError).toBe(true)
  expect(act).toHaveBeenCalledTimes(3)
  await task.execute("var rebound=await computer.getApp('Dia')")
  const expired = await task.execute('await app.locator(selector).click()')
  expect(JSON.stringify(expired.content)).toContain('STALE_SNAPSHOT')
  expect(act).toHaveBeenCalledTimes(3)
})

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
    const query = await run('appQuery', { selector: {}, limit: 1 })
    const { nextCursor } = z.object({ nextCursor: z.string() }).parse(query.value)
    await service.stopApp('owner', 'dia')
    await expect(run('appQuery', { selector: {}, cursor: nextCursor })).rejects.toMatchObject({
      code: 'UNKNOWN_APP_SESSION'
    })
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
    await expect(run('appQuery', { selector: {} })).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' })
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
