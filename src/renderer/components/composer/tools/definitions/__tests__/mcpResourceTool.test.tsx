import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ComposerPanelSymbol } from '@renderer/components/composer/quickPanel'
import type { ComposerToolLauncher } from '@renderer/components/composer/toolLauncher'
import type { Assistant } from '@renderer/types/assistant'
import type { McpResource } from '@shared/types/mcp'

const mocks = vi.hoisted(() => ({
  focus: vi.fn(),
  symbol: '',
  insertToken: vi.fn(),
  ipcRequest: vi.fn(),
  open: vi.fn(),
  registerLaunchers: vi.fn<(launchers: ComposerToolLauncher[]) => () => void>(() => () => undefined),
  updateList: vi.fn()
}))

vi.mock('@renderer/components/QuickPanel', () => ({
  useQuickPanelSession: () => ({
    isVisible: Boolean(mocks.symbol),
    symbol: mocks.symbol,
    updateList: mocks.updateList
  })
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: (...args: unknown[]) => mocks.ipcRequest(...args) }
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { error: vi.fn() }
}))

vi.mock('@renderer/utils/assistant', () => ({
  isSupportedToolUse: () => true
}))

import { mcpResourceToComposerToken } from '../../../variants/shared/composerTokens'
import { TopicType } from '../../types'
import { isTextLikeMcpResource, MCP_RESOURCES_LAUNCHER_ID, McpResourceComposerRuntime } from '../mcpResourceTool'

const BINARY_RESOURCE: McpResource = {
  serverId: 's1',
  serverName: 'Files',
  uri: 'file:///report.pdf',
  name: 'Report',
  mimeType: 'application/pdf'
}

const t = ((key: string) => key) as any

function findResourceLauncher() {
  const launchers = mocks.registerLaunchers.mock.calls.at(-1)?.[0]
  return launchers?.find((launcher) => launcher.id === MCP_RESOURCES_LAUNCHER_ID)
}

function createChatRuntimeView(mcpMode = 'auto') {
  return (
    <McpResourceComposerRuntime
      context={
        {
          actions: { onTextChange: vi.fn() },
          assistant: { id: 'assistant-1', settings: { mcpMode } },
          launcher: { registerLaunchers: mocks.registerLaunchers },
          model: {},
          scope: TopicType.Chat,
          t
        } as any
      }
    />
  )
}

describe('isTextLikeMcpResource', () => {
  it('treats text-ish and unlabeled resources as inlinable', () => {
    expect(isTextLikeMcpResource('text/markdown')).toBe(true)
    expect(isTextLikeMcpResource('application/json')).toBe(true)
    // Servers routinely omit mimeType for text resources.
    expect(isTextLikeMcpResource(undefined)).toBe(true)
  })

  it('keeps binary resources out of the inline path', () => {
    expect(isTextLikeMcpResource('image/png')).toBe(false)
    expect(isTextLikeMcpResource('application/pdf')).toBe(false)
    expect(isTextLikeMcpResource('application/octet-stream')).toBe(false)
  })
})

describe('mcpResourceToComposerToken', () => {
  it('carries the uri the read tool needs, and names the tool', () => {
    const resource: McpResource = {
      serverId: 's1',
      serverName: 'Files',
      uri: 'file:///report.pdf',
      name: 'Report',
      mimeType: 'application/pdf'
    }

    const token = mcpResourceToComposerToken(resource)

    expect(token.kind).toBe('reference')
    expect(token.label).toBe('Report')
    expect(token.promptText).toContain('file:///report.pdf')
    expect(token.promptText).toContain('mcp_resource_read')
    expect(token.promptText).toContain('s1')
    expect(token.id).toBe('mcp-resource:s1:file:///report.pdf')
  })

  it('falls back to the uri when the server publishes no name', () => {
    const token = mcpResourceToComposerToken({ serverId: 's1', serverName: 'Files', uri: 'x://a', name: '' })
    expect(token.label).toBe('x://a')
  })

  it('keys the chip by server id, so same-uri resources on two servers do not collide', () => {
    const onA = mcpResourceToComposerToken({ serverId: 's1', serverName: 'dup', uri: 'x://a', name: 'A' })
    const onB = mcpResourceToComposerToken({ serverId: 's2', serverName: 'dup', uri: 'x://a', name: 'A' })

    expect(onA.id).not.toBe(onB.id)
  })
})

describe('McpResourceComposerRuntime', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.symbol = ComposerPanelSymbol.McpResources
    MockUseDataApiUtils.mockQueryData('/mcp-servers', {
      items: [
        { id: 's1', name: 'Files', isActive: true },
        { id: 's2', name: 'Docs', isActive: true }
      ],
      total: 2,
      page: 1
    })
    mocks.ipcRequest.mockImplementation(async (route: string, { serverId }: { serverId: string }) => {
      if (route === 'mcp.server.list_resources')
        return [{ ...BINARY_RESOURCE, serverId, serverName: serverId === 's1' ? 'Files' : 'Docs' }]
      throw new Error(`unexpected IPC route: ${route}`)
    })
  })

  it.each([
    [TopicType.Chat, 'chat-1', 'chat-1'],
    [TopicType.Session, 'agent-session:s1/context/c1', 'agent-session:s1/context/c1'],
    [TopicType.Session, undefined, 'agent-session:s1']
  ] as const)('routes %s previews to %s and drops late results after switching', async (scope, topicId, expected) => {
    const pending = Promise.withResolvers<{ text: string; totalChars: number }>()
    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'mcp.server.list_resources') return [{ ...BINARY_RESOURCE, mimeType: 'text/plain' }]
      if (route === 'mcp.server.read_resource_preview') return pending.promise
      if (route === 'mcp.request.cancel') return true
      throw new Error(route)
    })
    const onTextChange = vi.fn()
    const view = (owner?: string) => (
      <McpResourceComposerRuntime
        context={{
          scope,
          topicId: owner,
          actions: { onTextChange },
          state: {},
          t,
          assistant:
            scope === TopicType.Chat
              ? ({ mcpServerIds: ['s1'], settings: { mcpMode: 'manual' } } as Assistant)
              : undefined,
          session: scope === TopicType.Session ? { sessionId: 's1', mcpServerIds: ['s1'] } : undefined,
          launcher: { registerLaunchers: mocks.registerLaunchers }
        }}
      />
    )
    const { rerender } = render(view(topicId))
    await waitFor(() => expect(findResourceLauncher()?.rootSearchItems?.[0]?.action).toBeTypeOf('function'))
    act(() => findResourceLauncher()?.rootSearchItems?.[0]?.action?.({} as never))
    const preview = mocks.ipcRequest.mock.calls.find(([route]) => route === 'mcp.server.read_resource_preview')?.[1]
    expect(preview).toMatchObject({ topicId: expected })
    rerender(view('other'))
    expect(mocks.ipcRequest).toHaveBeenCalledWith('mcp.request.cancel', { requestId: preview.requestId })
    await act(async () => pending.resolve({ text: 'late', totalChars: 4 }))
    expect(onTextChange).not.toHaveBeenCalled()
  })

  it('lists only current agent resources and ignores a late response after the last server disappears', async () => {
    mocks.symbol = ComposerPanelSymbol.Root
    const listedServers = () =>
      new Set(
        findResourceLauncher()
          ?.rootSearchItems?.filter((item) => item.action && !item.disabled)
          .map((item) => item.suffix)
      )
    const createSessionRuntimeView = (mcpServerIds: string[]) => (
      <McpResourceComposerRuntime
        context={{
          actions: { onTextChange: vi.fn() },
          state: {},
          session: { agentId: 'agent-1', agentType: 'claude-code', mcpServerIds },
          scope: TopicType.Session,
          launcher: { registerLaunchers: mocks.registerLaunchers },
          t
        }}
      />
    )
    const { rerender } = render(createSessionRuntimeView(['s1']))
    await waitFor(() => expect(listedServers()).toEqual(new Set(['Files'])))

    const pending = Promise.withResolvers<McpResource[]>()
    mocks.ipcRequest.mockReturnValueOnce(pending.promise)
    mocks.symbol = ComposerPanelSymbol.McpResources
    rerender(createSessionRuntimeView(['s2']))
    expect(mocks.updateList.mock.calls.at(-1)?.[0]).toMatchObject([{ label: 'common.loading', disabled: true }])
    expect(findResourceLauncher()?.rootSearchLoading).toBe(true)
    rerender(createSessionRuntimeView([]))
    expect(findResourceLauncher()?.rootSearchLoading).toBe(false)
    await act(async () => pending.resolve([{ ...BINARY_RESOURCE, serverId: 's2' }]))
    expect(mocks.updateList.mock.calls.at(-1)?.[0]).toMatchObject([
      { label: 'chat.input.mcp_resources.empty', disabled: true }
    ])
    expect(listedServers().size).toBe(0)
  })

  it('picks up a new catalog on reopen even when server bindings are unchanged', async () => {
    mocks.symbol = ComposerPanelSymbol.Root
    const view = render(createChatRuntimeView())
    mocks.symbol = ComposerPanelSymbol.McpResources
    view.rerender(createChatRuntimeView())
    const labels = () => mocks.updateList.mock.calls.at(-1)?.[0].map((item: { label: string }) => item.label)
    await waitFor(() => expect(labels()).toContain('Report'))

    mocks.symbol = ''
    view.rerender(createChatRuntimeView())
    mocks.ipcRequest.mockImplementation(async (_route: string, { serverId }: { serverId: string }) =>
      serverId === 's1' ? [{ ...BINARY_RESOURCE, name: 'New report', uri: 'file:///new.pdf' }] : []
    )
    mocks.symbol = ComposerPanelSymbol.McpResources
    view.rerender(createChatRuntimeView())
    expect(findResourceLauncher()?.rootSearchLoading).toBe(true)
    expect(labels()).not.toContain('Report')
    await waitFor(() => expect(labels()).toEqual(['New report']))
    expect(findResourceLauncher()?.rootSearchLoading).toBe(false)
  })

  it('does not wait for disabled MCP or keep waiting after rejected directory requests', async () => {
    mocks.symbol = ''
    const view = render(createChatRuntimeView('disabled'))
    expect(findResourceLauncher()?.rootSearchLoading).toBe(false)
    mocks.ipcRequest.mockRejectedValue(new Error('offline'))
    mocks.symbol = ComposerPanelSymbol.Root
    view.rerender(createChatRuntimeView())
    expect(findResourceLauncher()?.rootSearchLoading).toBe(true)
    await waitFor(() => expect(findResourceLauncher()?.rootSearchLoading).toBe(false))
    expect(findResourceLauncher()?.rootSearchItems).toMatchObject([
      { disabled: true, label: 'chat.input.mcp_resources.empty' }
    ])
  })

  it('lets users attach a binary resource as a deferred read without downloading it into the renderer', async () => {
    render(createChatRuntimeView())

    const launcher = findResourceLauncher()
    act(() => {
      launcher?.action?.({ quickPanel: { open: mocks.open }, source: 'root-panel' } as any)
    })

    let item: { action?: (options: unknown) => void; disabled?: boolean; description?: string } | undefined
    await waitFor(() => {
      item = mocks.updateList.mock.calls
        .map(([items]) => items)
        .flat()
        .find((candidate) => candidate.id === 'mcp-resource:s1:file:///report.pdf')
      expect(item?.action).toBeTypeOf('function')
    })

    expect(item).toMatchObject({ description: 'application/pdf' })
    expect(item?.disabled).not.toBe(true)
    act(() => {
      item?.action?.({ inputAdapter: { insertToken: mocks.insertToken, focus: mocks.focus } })
    })

    expect(mocks.insertToken).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'mcp-resource:s1:file:///report.pdf',
        promptText: expect.stringContaining('mcp_resource_read')
      })
    )
    expect(mocks.focus).toHaveBeenCalled()
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('mcp.server.read_resource_preview', expect.anything())
  })
})
