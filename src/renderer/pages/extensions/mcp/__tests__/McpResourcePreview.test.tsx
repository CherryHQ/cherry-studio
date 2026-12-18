import { writeFileSync } from 'node:fs'

import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import i18n from '@renderer/i18n/resolver'
import type { EventPayload } from '@shared/ipc/types'

import McpResourcePreview from '../McpResourcePreview'

vi.mock('@cherrystudio/ui', async (original) => original<typeof CherryStudioUi>())
const ipc = vi.hoisted(() => ({ request: vi.fn(), on: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: ipc }))

type Change = EventPayload<'mcp.resource.changed'>
const listeners = new Map<string, Set<(event: unknown) => void>>()
const observers = new Set<string>()
let body: string
let cachedBody: string
let pendingStarted: boolean
let supported: boolean
let pendingRead: Promise<unknown> | undefined
const preview = (text: string) => ({ text, totalChars: text.length, isBinary: false })
const emit = (channel: string, event: unknown) => {
  for (const listener of listeners.get(channel) ?? []) listener(event)
}
const notify = (state: Change['state'], requestId = [...observers].at(-1)!) =>
  emit('mcp.resource.changed', { serverId: 'server', uri: 'docs://version', requestId, state })
const catalog = (serverId = 'server', kind = 'resources') => emit('mcp.catalog.changed', { serverId, kind })
const capture = (name: string) => {
  if (process.env.MCP_PREVIEW_EVIDENCE_DIR)
    writeFileSync(`${process.env.MCP_PREVIEW_EVIDENCE_DIR}/${name}.html`, document.body.innerHTML)
}

beforeEach(async () => {
  await i18n.changeLanguage('en-us')
  listeners.clear()
  observers.clear()
  body = 'Resource body v8.0.0'
  cachedBody = body
  pendingStarted = false
  supported = true
  pendingRead = undefined
  ipc.on.mockImplementation((channel, listener) => {
    const entries = listeners.get(channel) ?? new Set()
    entries.add(listener)
    listeners.set(channel, entries)
    return () => entries.delete(listener)
  })
  ipc.request.mockImplementation(async (channel, input) => {
    if (channel === 'mcp.resource.observe') {
      observers.add(input.requestId)
      notify(supported ? 'subscribed' : 'unsupported', input.requestId)
    }
    if (channel === 'mcp.request.cancel') observers.delete(input.requestId)
    if (channel === 'mcp.server.read_resource_preview') {
      if (pendingRead) {
        pendingStarted = true
        return pendingRead
      }
      if (input.refresh) cachedBody = body
      return preview(cachedBody)
    }
    return undefined
  })
})

describe('McpResourcePreview restart recovery', () => {
  it('restores live updates on Refresh after stop without reopening the preview', async () => {
    const user = userEvent.setup()
    render(<McpResourcePreview serverId="server" uri="docs://version" />)
    await screen.findByText(body)
    const refresh = screen.getByRole('button', { name: 'Refresh' })
    const oldObserver = [...observers][0]
    body = 'Resource body /13'
    await user.click(refresh)
    await screen.findByText(body)
    expect(observers).toEqual(new Set([oldObserver]))
    expect(screen.getByText('Live updates enabled')).toBeInTheDocument()

    act(() => notify('closed'))
    expect(screen.getByText('Live updates stopped; refresh manually')).toBeInTheDocument()
    body = 'Resource body /14'
    await user.click(refresh)
    await screen.findByText(body)
    act(() => notify('closed', oldObserver))
    expect(screen.getByText('Live updates enabled')).toBeInTheDocument()
    expect(observers.has(oldObserver)).toBe(false)
    expect(observers.size).toBe(1)

    body = 'Resource body /15'
    act(() => notify('updated'))
    await screen.findByText(body)
  })

  it('keeps manual refresh working when the new connection lacks subscriptions', async () => {
    const user = userEvent.setup()
    render(<McpResourcePreview serverId="server" uri="docs://version" />)
    await screen.findByText(body)
    const refresh = screen.getByRole('button', { name: 'Refresh' })
    act(() => notify('closed'))
    supported = false
    body = 'Manual only'
    await user.click(refresh)
    await screen.findByText(body)
    expect(screen.getByText('Live updates unavailable; refresh manually')).toBeInTheDocument()

    const observer = [...observers][0]
    body = 'Next manual revision'
    await user.click(refresh)
    await screen.findByText(body)
    expect(observers).toEqual(new Set([observer]))
  })

  it('ignores a late read from before Refresh reconnected the preview', async () => {
    const user = userEvent.setup()
    render(<McpResourcePreview serverId="server" uri="docs://version" />)
    await screen.findByText(body)
    const oldRead = Promise.withResolvers<unknown>()
    pendingRead = oldRead.promise
    act(() => notify('updated'))
    await waitFor(() => expect(pendingStarted).toBe(true))
    pendingRead = undefined
    act(() => notify('closed'))

    body = 'Reconnected body'
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    await screen.findByText(body)
    await act(async () => oldRead.resolve(preview('Late old body')))
    expect(screen.getByText(body)).toBeInTheDocument()
  })

  it('refreshes the same URI after restart, restores updates, and releases observers on close', async () => {
    const view = render(<McpResourcePreview serverId="server" uri="docs://version" />)
    await screen.findByText(body)
    const oldObserver = [...observers][0]
    act(() => notify('closed'))
    body = 'Resource body v9.0.0'
    act(() => catalog())
    await act(async () => {})
    capture('restart')
    await screen.findByText(body)
    expect(observers.has(oldObserver)).toBe(false)
    expect(observers.size).toBe(1)
    expect(screen.queryByText('Resource body v8.0.0')).not.toBeInTheDocument()
    act(() => notify('closed', oldObserver))
    expect(screen.getByText('Live updates enabled')).toBeInTheDocument()
    body = 'Resource body v9.0.1'
    act(() => notify('updated'))
    await screen.findByText(body)
    view.unmount()
    expect(observers.size).toBe(0)
    render(<McpResourcePreview serverId="server" uri="docs://version" />)
    await screen.findByText(body)
    expect(observers.size).toBe(1)
  })

  it('reads the new body when the restarted server no longer supports subscriptions', async () => {
    render(<McpResourcePreview serverId="server" uri="docs://version" />)
    await screen.findByText(body)
    act(() => notify('closed'))
    supported = false
    body = 'Resource body v9.0.0 without subscriptions'
    act(() => catalog())
    await screen.findByText(body)
    expect(screen.getByText('Live updates unavailable; refresh manually')).toBeInTheDocument()
  })

  it('ignores other catalogs and late reads from the old connection', async () => {
    render(<McpResourcePreview serverId="server" uri="docs://version" />)
    await screen.findByText(body)
    let finish!: (value: unknown) => void
    pendingRead = new Promise((resolve) => {
      finish = resolve
    })
    act(() => notify('updated'))
    await waitFor(() => expect(pendingStarted).toBe(true))
    pendingRead = undefined
    body = 'Resource body v9.0.0'
    act(() => {
      catalog('another-server')
      catalog('server', 'prompts')
    })
    expect(screen.getByText('Resource body v8.0.0')).toBeInTheDocument()
    act(() => {
      notify('closed')
      catalog()
    })
    await screen.findByText(body)
    await act(async () => finish(preview('Late old body')))
    expect(screen.queryByText('Late old body')).not.toBeInTheDocument()
    expect(screen.getByText(body)).toBeInTheDocument()
  })
})
