import { writeFileSync } from 'node:fs'

import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { McpInteractionHost } from '@renderer/components/McpInteractionHost'
import i18n from '@renderer/i18n/resolver'
import type { EventPayload } from '@shared/ipc/types'

import McpResourcePreview from '../McpResourcePreview'

vi.mock('@cherrystudio/ui', async (original) => original<typeof CherryStudioUi>())
const ipc = vi.hoisted(() => ({ request: vi.fn(), on: vi.fn() }))
vi.mock('@renderer/ipc/ipcApi', () => ({ ipcApi: ipc }))

type Change = EventPayload<'mcp.resource.changed'>
const listeners = new Map<string, Set<(event: unknown) => void>>()
const observers = new Set<string>()
let body: string
let cachedBody: string
let pendingStarted: boolean
let confirmation: 'subscribed' | 'unsupported' | undefined
let rateLimited: boolean
let pendingRead: Promise<unknown> | undefined
let binaryResource: boolean
// A binary resource has no text form, so the preview never renders any previously loaded content.
const preview = (text: string) =>
  binaryResource ? { text: '', totalChars: 0, isBinary: true } : { text, totalChars: text.length, isBinary: false }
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
  confirmation = 'subscribed'
  rateLimited = false
  pendingRead = undefined
  binaryResource = false
  ipc.on.mockImplementation((channel, listener) => {
    const entries = listeners.get(channel) ?? new Set()
    entries.add(listener)
    listeners.set(channel, entries)
    return () => entries.delete(listener)
  })
  ipc.request.mockImplementation(async (channel, input) => {
    if (channel === 'mcp.resource.observe') {
      observers.add(input.requestId)
      if (confirmation) notify(confirmation, input.requestId)
    }
    if (channel === 'mcp.request.cancel') observers.delete(input.requestId)
    if (channel === 'mcp.server.read_resource_preview') {
      if (!input.refresh) return preview(cachedBody)
      if (rateLimited) throw new Error('Rate limited')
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
  it('re-reads on reopen after a failed refresh and recovers across two versions', async () => {
    const user = userEvent.setup()
    confirmation = 'unsupported'
    let view = render(<McpResourcePreview serverId="server" uri="docs://version" />)
    await screen.findByText(body)

    for (const nextBody of ['Resource body v9.0.0', 'Resource body v10.0.0']) {
      rateLimited = true
      await user.click(screen.getByRole('button', { name: 'Refresh' }))
      await waitFor(() =>
        expect(screen.getByRole('status')).toHaveTextContent(i18n.t('settings.mcp.resources.refreshFailed'))
      )
      view.unmount()
      view = render(<McpResourcePreview serverId="server" uri="docs://version" />)
      expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('common.error'))
      expect(screen.queryByText(body)).not.toBeInTheDocument()

      rateLimited = false
      body = nextBody
      await user.click(screen.getByRole('button', { name: 'Refresh' }))
      expect(await screen.findByText(body)).toBeVisible()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
    }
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

  async function restartBeforeConfirmation() {
    render(<McpResourcePreview serverId="server" uri="docs://version" />)
    await screen.findByText(body)
    act(() => notify('closed'))
    confirmation = undefined
    body = '5.0.0'
    act(() => catalog())
    await screen.findByText(body)
  }

  it('keeps the restarted body on a rate-limited confirmation read and recovers via refresh and updates', async () => {
    const user = userEvent.setup()
    await restartBeforeConfirmation()
    rateLimited = true
    await act(async () => notify('subscribed'))

    expect(screen.getByText('5.0.0')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(i18n.t('settings.mcp.resources.refreshFailed'))
    expect(screen.getByText('Live updates enabled')).toBeVisible()

    rateLimited = false
    body = '5.0.1'
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText(body)).toBeVisible()
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    expect(screen.queryByText(i18n.t('settings.mcp.resources.refreshFailed'))).not.toBeInTheDocument()

    body = '5.0.2'
    act(() => notify('updated'))
    expect(await screen.findByText(body)).toBeVisible()
  })

  it('picks up changes between the restart read and subscription confirmation', async () => {
    await restartBeforeConfirmation()
    body = '5.0.1'
    act(() => notify('subscribed'))
    expect(await screen.findByText(body)).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    expect(screen.queryByText(i18n.t('settings.mcp.resources.refreshFailed'))).not.toBeInTheDocument()
  })

  it('updates the existing live region on refresh failure and keeps keyboard focus on Refresh', async () => {
    const user = userEvent.setup()
    const warning = i18n.t('settings.mcp.resources.refreshFailed')
    render(<McpResourcePreview serverId="server" uri="docs://version" />)
    await screen.findByText(body)
    const region = screen.getByRole('status')
    expect(region).toHaveAttribute('aria-live', 'polite')
    expect(region).toHaveAttribute('aria-atomic', 'true')
    expect(region).toBeEmptyDOMElement()

    const refresh = screen.getByRole('button', { name: 'Refresh' })
    refresh.focus()
    rateLimited = true
    await user.keyboard('{Enter}')

    const message = await screen.findByText(warning)
    expect(message).toBeVisible()
    expect(screen.getByRole('status')).toBe(region)
    expect(region).toContainElement(message)
    expect(screen.getByText(body)).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(refresh).toHaveFocus()

    rateLimited = false
    body = 'Resource body v8.0.1'
    await user.keyboard('{Enter}')
    expect(await screen.findByText(body)).toBeVisible()
    expect(screen.queryByText(warning)).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toBe(region)
    expect(region).toBeEmptyDOMElement()

    body = 'Resource body v8.0.2'
    act(() => notify('updated'))
    expect(await screen.findByText(body)).toBeVisible()
  })

  it('keeps the truncation notice separate from refresh failures', async () => {
    pendingRead = Promise.resolve({ ...preview(body), totalChars: body.length + 1 })
    render(<McpResourcePreview serverId="server" uri="docs://version" />)
    const notice = await screen.findByText(i18n.t('settings.mcp.instructions.truncated'))
    expect(notice).toBeVisible()
    const statuses = screen.getAllByRole('status')
    expect(statuses).toHaveLength(2)
    expect(statuses[0]).toBeEmptyDOMElement()
    expect(statuses[1]).toContainElement(notice)
  })

  it('does not claim to show the last loaded content when a binary refresh fails', async () => {
    const user = userEvent.setup()
    binaryResource = true
    render(<McpResourcePreview serverId="server" uri="docs://version" />)
    expect(await screen.findByText(i18n.t('settings.mcp.resources.blobInvisible'))).toBeVisible()

    rateLimited = true
    await user.click(screen.getByRole('button', { name: 'Refresh' }))

    const warning = await screen.findByRole('status')
    expect(warning).not.toHaveTextContent(i18n.t('settings.mcp.resources.refreshFailed'))
    expect(screen.getByText(i18n.t('settings.mcp.resources.blobInvisible'))).toBeVisible()
  })

  it('shows an error when the first read fails', async () => {
    rateLimited = true
    render(<McpResourcePreview serverId="server" uri="docs://version" />)
    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('common.error'))
  })

  it.each([
    ['another-server', 'docs://version'],
    ['server', 'docs://other']
  ])('never shows the previous body after switching to %s %s', async (serverId, uri) => {
    const view = render(<McpResourcePreview serverId="server" uri="docs://version" />)
    await screen.findByText(body)
    rateLimited = true
    view.rerender(<McpResourcePreview serverId={serverId} uri={uri} />)
    expect(screen.queryByText(body)).not.toBeInTheDocument()
    expect(await screen.findByRole('alert')).toBeVisible()
  })

  it('reads the new body when the restarted server no longer supports subscriptions', async () => {
    render(<McpResourcePreview serverId="server" uri="docs://version" />)
    await screen.findByText(body)
    act(() => notify('closed'))
    confirmation = 'unsupported'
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

  it('keeps an active live subscription intact when unrelated directory entries change', async () => {
    render(<McpResourcePreview serverId="server" uri="docs://version" />)
    await screen.findByText(body)
    const initialObserver = [...observers][0]
    const observeCallsBefore = ipc.request.mock.calls.filter(([channel]) => channel === 'mcp.resource.observe').length
    const readCallsBefore = ipc.request.mock.calls.filter(
      ([channel]) => channel === 'mcp.server.read_resource_preview'
    ).length

    act(() => catalog('server', 'resources'))

    expect(observers.has(initialObserver)).toBe(true)
    expect(observers.size).toBe(1)
    expect(ipc.request).not.toHaveBeenCalledWith('mcp.request.cancel', { requestId: initialObserver })
    expect(ipc.request.mock.calls.filter(([channel]) => channel === 'mcp.resource.observe')).toHaveLength(
      observeCallsBefore
    )
    expect(ipc.request.mock.calls.filter(([channel]) => channel === 'mcp.server.read_resource_preview')).toHaveLength(
      readCallsBefore
    )
    expect(screen.getByText('Live updates enabled')).toBeInTheDocument()

    body = 'Resource body v8.0.1'
    act(() => notify('updated', initialObserver))
    expect(await screen.findByText(body)).toBeVisible()
  })

  it('completes a manual refresh under repeated directory notifications when subscriptions are unsupported', async () => {
    const user = userEvent.setup()
    confirmation = 'unsupported'
    render(<McpResourcePreview serverId="server" uri="docs://version" />)
    await screen.findByText(body)
    expect(screen.getByText('Live updates unavailable; refresh manually')).toBeInTheDocument()

    const initialObserver = [...observers][0]
    let finishRefresh!: (value: unknown) => void
    pendingRead = new Promise((resolve) => {
      finishRefresh = resolve
    })

    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(pendingStarted).toBe(true))
    const refreshReadCall = ipc.request.mock.calls
      .filter(([channel]) => channel === 'mcp.server.read_resource_preview')
      .at(-1)
    const refreshRequestId = refreshReadCall?.[1]?.requestId as string

    act(() => {
      catalog('server', 'resources')
      catalog('server', 'resources')
      catalog('server', 'resources')
    })

    expect(observers.has(initialObserver)).toBe(true)
    expect(ipc.request).not.toHaveBeenCalledWith('mcp.request.cancel', { requestId: initialObserver })
    expect(ipc.request).not.toHaveBeenCalledWith('mcp.request.cancel', { requestId: refreshRequestId })

    await act(async () => finishRefresh(preview('Resource body v8.1.0')))
    expect(await screen.findByText('Resource body v8.1.0')).toBeVisible()
    expect(screen.queryByText('Resource body v8.0.0')).not.toBeInTheDocument()
  })

  it('does not reset an in-flight reconnecting observation on directory notifications', async () => {
    confirmation = undefined
    render(<McpResourcePreview serverId="server" uri="docs://version" />)
    await screen.findByText(body)
    const initialObserver = [...observers][0]

    act(() => catalog('server', 'resources'))

    expect(observers.has(initialObserver)).toBe(true)
    expect(observers.size).toBe(1)
    expect(ipc.request).not.toHaveBeenCalledWith('mcp.request.cancel', { requestId: initialObserver })

    act(() => notify('subscribed', initialObserver))
    expect(screen.getByText('Live updates enabled')).toBeInTheDocument()
  })

  it('re-observes and reloads after a restart when the previous connection did not support subscriptions', async () => {
    confirmation = 'unsupported'
    render(<McpResourcePreview serverId="server" uri="docs://version" />)
    await screen.findByText(body)
    expect(screen.getByText('Live updates unavailable; refresh manually')).toBeInTheDocument()

    const oldObserver = [...observers][0]
    act(() => notify('closed', oldObserver))
    confirmation = 'subscribed'
    body = 'Resource body v9.0.0 with subscriptions'
    act(() => catalog('server', 'resources'))

    expect(await screen.findByText(body)).toBeVisible()
    expect(observers.has(oldObserver)).toBe(false)
    expect(observers.size).toBe(1)
    expect(screen.getByText('Live updates enabled')).toBeInTheDocument()
  })
})

it('resumes the initial preview and refreshes after window answers and dismisses an abandoned read', async () => {
  const user = userEvent.setup()
  let finish!: (result: unknown) => void
  let readId = ''
  ipc.request.mockImplementation(async (channel, input) => {
    if (channel === 'mcp.server.read_resource_preview') {
      readId = input.requestId
      return new Promise((resolve) => {
        finish = resolve
      })
    }
    if (channel === 'mcp.interaction.respond') {
      finish(preview('Result: ' + input.decision))
      return true
    }
    return undefined
  })
  const ask = (requestId: string) =>
    act(() =>
      emit('mcp.interaction.requested', {
        requestId,
        sourceRequestId: readId,
        serverId: 'server',
        serverName: 'Docs',
        kind: 'elicitation',
        payload: {
          params: {
            mode: 'form',
            message: 'Project',
            requestedSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }
          }
        }
      })
    )
  const view = render(
    <McpInteractionHost>
      <McpResourcePreview serverId="server" uri="qa://form" />
    </McpInteractionHost>
  )
  expect(screen.getByText('Loading...')).toBeVisible()
  ask('initial')
  expect(screen.getByRole('dialog', { name: 'Project' })).toBeVisible()
  await user.type(screen.getByRole('textbox'), 'Cherry')
  await user.click(screen.getByRole('button', { name: 'Confirm' }))
  expect(await screen.findByText('Result: accept')).toBeVisible()
  expect(ipc.request).toHaveBeenCalledWith('mcp.interaction.respond', {
    requestId: 'initial',
    decision: 'accept',
    value: { name: 'Cherry' }
  })
  for (const [button, decision] of [
    ['Decline', 'decline'],
    ['Cancel', 'cancel']
  ]) {
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(screen.getByText(/^Result:/)).toBeVisible()
    ask(button)
    await user.click(screen.getByRole('button', { name: button }))
    expect(ipc.request).toHaveBeenCalledWith('mcp.interaction.respond', { requestId: button, decision })
    expect(await screen.findByText('Result: ' + decision)).toBeVisible()
    expect(screen.queryByRole('dialog')).toBeNull()
  }
  await user.click(screen.getByRole('button', { name: 'Refresh' }))
  ask('abandoned')
  view.rerender(
    <McpInteractionHost>
      <div />
    </McpInteractionHost>
  )
  expect(ipc.request).toHaveBeenCalledWith('mcp.request.cancel', { requestId: readId })
  expect(screen.getByRole('dialog')).toBeVisible()
  act(() => emit('mcp.interaction.ended', { requestId: 'abandoned' }))
  expect(screen.queryByRole('dialog')).toBeNull()
})
