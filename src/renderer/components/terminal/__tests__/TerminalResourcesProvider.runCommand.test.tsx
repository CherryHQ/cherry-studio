// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { RightPanelProvider, type RightPanelCapability } from '@renderer/components/chat/panes/Shell'
import {
  TerminalResourcesProvider,
  useTerminalResources
} from '@renderer/components/terminal/TerminalResourcesProvider'
import { toast } from '@renderer/services/toast'
import type { TerminalReceipt, TerminalResourceView } from '@shared/types/terminal'

vi.unmock('@data/hooks/useCache')

const SESSION_ID = 'run-command-session'
const GENERATION = '22222222-2222-4222-8222-222222222222' as TerminalResourceView['host']['generation']

function makeTerminal(overrides: Partial<TerminalResourceView> = {}): TerminalResourceView {
  return {
    id: '11111111-1111-4111-8111-111111111111' as TerminalResourceView['id'],
    host: {
      conversationId: SESSION_ID as TerminalResourceView['host']['conversationId'],
      generation: GENERATION
    },
    kind: 'pty',
    shell: 'zsh',
    context: { contextId: 'user-terminal', bindingId: 'user-terminal', revision: 0 },
    process: { kind: 'running' },
    cleanup: 'none',
    retention: { kind: 'session' },
    cancelRevision: 0,
    control: { kind: 'user' },
    controlRevision: 1,
    revision: 2,
    outputCursor: 0,
    shellFacts: { kind: 'prompt', revision: 1, cwd: '/tmp', noJobs: true },
    editor: { kind: 'empty', revision: 1 },
    ...overrides
  }
}

const initialApi = window.api

describe('TerminalResourcesProvider.runCommand', () => {
  let resources: TerminalResourceView[]
  let calls: Array<{ route: string; payload: unknown }>
  let nextRunReceipt: (payload: unknown) => TerminalReceipt
  let nextCreateResource: (payload: unknown) => TerminalResourceView

  beforeEach(() => {
    MockCacheUtils.resetMocks()
    resources = []
    calls = []
    nextRunReceipt = (payload) => {
      const { ref } = payload as { ref: { id: string } }
      const target =
        resources.find((item) => item.id === ref.id) ?? makeTerminal({ id: ref.id as TerminalResourceView['id'] })
      return { kind: 'resource', resource: { ...target, revision: target.revision + 1 } }
    }
    nextCreateResource = (payload) => {
      const { shell } = payload as { shell: string }
      const created = makeTerminal({
        id: '33333333-3333-4333-8333-333333333333' as TerminalResourceView['id'],
        shell: shell === 'powershell' ? 'powershell' : 'zsh',
        shellFacts: { kind: 'unknown' },
        editor: undefined
      })
      resources = [...resources, created]
      return created
    }
    vi.spyOn(toast, 'error').mockImplementation(() => '')
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        ...initialApi,
        ipcApi: {
          request: vi.fn(async (route: string, payload: unknown) => {
            calls.push({ route, payload })
            if (route === 'terminal.list') {
              return { ok: true, data: { resources, truncated: false } }
            }
            if (route === 'terminal.create') {
              return { ok: true, data: { kind: 'resource', resource: nextCreateResource(payload) } }
            }
            if (route === 'terminal.run_command') {
              return { ok: true, data: nextRunReceipt(payload) }
            }
            return { ok: true, data: undefined }
          }),
          on: vi.fn(() => () => {})
        }
      }
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    Object.defineProperty(window, 'api', { configurable: true, value: initialApi })
  })

  function mountProvider(readiness: 'ready' | 'unavailable' = 'ready') {
    let ctx!: ReturnType<typeof useTerminalResources>
    const capabilities: RightPanelCapability<Record<string, never>>[] = [
      {
        component: () => null,
        resolve: () => ({ id: 'terminal', instanceKey: 'terminal', title: 'Terminal', readiness })
      }
    ]
    function Capture() {
      ctx = useTerminalResources()
      return null
    }
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <RightPanelProvider capabilities={capabilities} scope={{}}>
          <TerminalResourcesProvider sessionId={SESSION_ID} active>
            <Capture />
          </TerminalResourcesProvider>
        </RightPanelProvider>
      </SWRConfig>
    )
    return () => ctx
  }

  it('reuses an existing idle compatible user terminal without creating a new one and normalizes CRLF', async () => {
    const idle = makeTerminal({ shell: 'zsh' })
    resources = [idle]
    const getCtx = mountProvider()

    await waitFor(() => expect(getCtx().resources).toHaveLength(1))
    expect(getCtx().canRunCommand).toBe(true)

    let ok = false
    await act(async () => {
      ok = await getCtx().runCommand('echo one\r\necho two\r\n', { language: 'bash' })
    })

    expect(ok).toBe(true)
    expect(calls.filter((call) => call.route === 'terminal.create')).toHaveLength(0)
    const runCall = calls.find((call) => call.route === 'terminal.run_command')
    expect(runCall?.payload).toMatchObject({
      ref: { id: idle.id, host: idle.host },
      command: 'echo one\necho two',
      waitForPromptMs: 0
    })
    expect(getCtx().tabs.selectedTerminalId).toBe(idle.id)
    expect(getCtx().showSeq).toBe(1)
  })

  it('creates a new compatible terminal when existing terminals are busy or have an incompatible shell', async () => {
    const busyZsh = makeTerminal({
      id: '11111111-1111-4111-8111-111111111111' as TerminalResourceView['id'],
      shell: 'zsh',
      shellFacts: { kind: 'program', commandId: 'cmd-1', programRevision: 1, command: 'sleep 10' }
    })
    const idlePowershell = makeTerminal({
      id: '44444444-4444-4444-8444-444444444444' as TerminalResourceView['id'],
      shell: 'powershell'
    })
    resources = [busyZsh, idlePowershell]
    const getCtx = mountProvider()

    await waitFor(() => expect(getCtx().resources).toHaveLength(2))

    let ok = false
    await act(async () => {
      ok = await getCtx().runCommand('ls -la', { language: 'bash' })
    })

    expect(ok).toBe(true)
    const createCall = calls.find((call) => call.route === 'terminal.create')
    expect(createCall?.payload).toMatchObject({ sessionId: SESSION_ID, shell: 'posix' })
    const runCall = calls.find((call) => call.route === 'terminal.run_command')
    expect(runCall?.payload).toMatchObject({
      ref: { id: '33333333-3333-4333-8333-333333333333' },
      command: 'ls -la',
      waitForPromptMs: 15_000
    })
  })

  it('falls back to creating a new terminal when the reused candidate rejects as busy', async () => {
    const candidate = makeTerminal({ shell: 'zsh' })
    resources = [candidate]
    nextRunReceipt = (payload) => {
      const { ref } = payload as { ref: { id: string } }
      if (ref.id === candidate.id) return { kind: 'rejected', reason: 'busy' }
      const target = resources.find((item) => item.id === ref.id)!
      return { kind: 'resource', resource: { ...target, revision: target.revision + 1 } }
    }
    const getCtx = mountProvider()

    await waitFor(() => expect(getCtx().resources).toHaveLength(1))

    let ok = false
    await act(async () => {
      ok = await getCtx().runCommand('pwd', { language: 'zsh' })
    })

    expect(ok).toBe(true)
    expect(calls.filter((call) => call.route === 'terminal.create')).toHaveLength(1)
    expect(calls.filter((call) => call.route === 'terminal.run_command')).toHaveLength(2)
    expect(calls.filter((call) => call.route === 'terminal.run_command')[1]?.payload).toMatchObject({
      ref: { id: '33333333-3333-4333-8333-333333333333' },
      waitForPromptMs: 15_000
    })
  })

  it('creates a powershell terminal for pwsh blocks and rejects oversized commands before creating a terminal', async () => {
    const getCtx = mountProvider()
    await waitFor(() => expect(getCtx().canRunCommand).toBe(true))

    let tooLarge = true
    await act(async () => {
      tooLarge = await getCtx().runCommand('a'.repeat(32 * 1024 + 1), { language: 'bash' })
    })
    expect(tooLarge).toBe(false)
    expect(calls.filter((call) => call.route === 'terminal.create')).toHaveLength(0)

    let ok = false
    await act(async () => {
      ok = await getCtx().runCommand('Get-Location', { language: 'pwsh' })
    })
    expect(ok).toBe(true)
    expect(calls.find((call) => call.route === 'terminal.create')?.payload).toMatchObject({
      sessionId: SESSION_ID,
      shell: 'powershell'
    })
  })

  it('disables running when the terminal panel capability is unavailable', () => {
    const getCtx = mountProvider('unavailable')
    expect(getCtx().canRunCommand).toBe(false)
  })
})
