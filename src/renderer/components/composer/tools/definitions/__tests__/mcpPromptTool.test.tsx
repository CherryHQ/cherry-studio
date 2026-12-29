import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { TFunction } from 'i18next'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import {
  ComposerToolRuntimeHost,
  ComposerToolRuntimeProvider,
  useComposerToolLauncherController
} from '@renderer/components/composer/ComposerToolRuntime'
import ConversationComposerSlot from '@renderer/components/composer/ConversationComposerSlot'
import type { ComposerToolLauncher } from '@renderer/components/composer/toolLauncher'
import { McpInteractionHost } from '@renderer/components/McpInteractionHost'
import { QuickPanelProvider, useQuickPanel } from '@renderer/components/QuickPanel'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import { ipcApi } from '@renderer/ipc'
import type { Assistant } from '@renderer/types/assistant'
import type { Model } from '@shared/data/types/model'

import { type ToolStateMap, TopicType } from '../../types'
import {
  collectMcpPromptArgs,
  mcpPromptNeedsArgumentForm,
  mcpPromptRequiredArgsFilled
} from '../mcpPromptArgumentDialog'
import mcpPromptTool, {
  flattenMcpPromptMessages,
  MCP_PROMPTS_LAUNCHER_ID,
  restoreMcpPromptConsumedQuery
} from '../mcpPromptTool'
import mcpResourceTool, { MCP_RESOURCES_LAUNCHER_ID } from '../mcpResourceTool'

vi.unmock('@data/hooks/useDataApi')
vi.unmock('@cherrystudio/ui')
vi.mock('@renderer/components/composer/tools/builtinTools', () => ({
  getToolsForScope: () => [mcpPromptTool, mcpResourceTool]
}))

it('inserts the prompt from a server enabled while the panel was closed', async () => {
  const Runtime = mcpPromptTool.composer?.runtime
  if (!Runtime) throw new Error('Missing MCP prompt runtime')
  const server = { id: 's1', name: 'Docs', isActive: false }
  const hosted = { id: 'review', name: 'Review', isActive: true, type: 'inMemory', sourcePluginId: 'cherry.github' }
  MockDataApiUtils.setCustomResponse('/mcp-servers', 'GET', { items: [server, hosted] })
  const request = vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
    if (route === 'mcp.server.list_prompts') return [{ serverId: 's1', serverName: 'Docs', name: 'Summarize' }]
    if (route === 'mcp.server.get_prompt') return { messages: [{ content: { type: 'text', text: 'Summarize this.' } }] }
    throw new Error(`Unexpected IPC route: ${route}`)
  })
  onTestFinished(() => request.mockRestore())

  const { Wrapper } = createSWRTestWrapper()
  const registerLaunchers = vi.fn<(entries: ComposerToolLauncher[]) => () => void>(() => () => undefined)
  const { result } = renderHook(useQuickPanel, {
    wrapper: ({ children }) => (
      <Wrapper>
        <QuickPanelProvider>
          <Runtime
            context={{
              actions: { onTextChange: vi.fn() },
              assistant: { settings: { mcpMode: 'auto' } } as Assistant,
              launcher: { registerLaunchers },
              scope: TopicType.Chat,
              state: {} as ToolStateMap,
              t: ((key: string) => key) as TFunction
            }}
          />
          {children}
        </QuickPanelProvider>
      </Wrapper>
    )
  })
  const currentLauncher = () => registerLaunchers.mock.calls.at(-1)?.[0][0]
  const open = () =>
    act(() =>
      registerLaunchers.mock.calls.at(-1)?.[0][0].action?.({ quickPanel: result.current, source: 'root-panel' })
    )
  open()
  await waitFor(() => expect(result.current.list[0]?.label).toBe('chat.input.mcp_prompts.empty'))
  act(() => result.current.close('esc'))
  expect(currentLauncher()?.rootSearchLoading).toBe(false)

  expect(request).not.toHaveBeenCalledWith('mcp.server.list_prompts', expect.objectContaining({ serverId: 'review' }))
  MockDataApiUtils.setCustomResponse('/mcp-servers', 'GET', { items: [{ ...server, isActive: true }, hosted] })
  act(() => MockDataApiUtils.emitDataChange([{ endpoint: '/mcp-servers', kind: 'membership', entityIds: ['s1'] }]))
  open()
  await waitFor(() => expect(result.current.list[0]?.label).toBe('Summarize'))

  act(() => result.current.close('esc'))
  const pending = Promise.withResolvers<{ serverId: string; serverName: string; name: string }[]>()
  request.mockReturnValueOnce(pending.promise)
  open()
  expect(currentLauncher()?.rootSearchLoading).toBe(true)
  expect(currentLauncher()?.rootSearchItems).toMatchObject([{ disabled: true, label: 'common.loading' }])
  expect(result.current.isLoading).toBe(true)
  await act(async () => pending.resolve([{ serverId: 's1', serverName: 'Docs', name: 'Summarize' }]))
  expect(currentLauncher()?.rootSearchLoading).toBe(false)
  expect(result.current.isLoading).toBe(false)
  const item = result.current.list[0]
  const inputAdapter = { insertText: vi.fn(), deleteTriggerRange: vi.fn(), getText: vi.fn(), focus: vi.fn() }
  act(() => item.action?.({ context: result.current, action: 'enter', item, inputAdapter }))
  expect(request).toHaveBeenCalledWith(
    'mcp.server.get_prompt',
    expect.objectContaining({ serverId: 's1', name: 'Summarize' })
  )
  await waitFor(() =>
    expect(inputAdapter.insertText).toHaveBeenCalledWith('Summarize this.', { tokenizeVariables: false })
  )
})

describe('collectMcpPromptArgs', () => {
  it('omits empty optionals so the server can apply its own default', () => {
    expect(
      collectMcpPromptArgs(
        { arguments: [{ name: 'language', required: true }, { name: 'style' }] },
        { language: ' Go ', style: '  ' }
      )
    ).toEqual({ language: ' Go ' })
  })

  it('sends filled optionals and returns undefined when nothing was provided', () => {
    expect(
      collectMcpPromptArgs(
        { arguments: [{ name: 'language', required: true }, { name: 'style' }] },
        {
          language: 'Go',
          style: 'terse'
        }
      )
    ).toEqual({ language: 'Go', style: 'terse' })
    expect(collectMcpPromptArgs({ arguments: [{ name: 'style' }] }, { style: '' })).toBeUndefined()
    expect(collectMcpPromptArgs({ arguments: [] }, {})).toBeUndefined()
  })
})

describe('mcpPromptNeedsArgumentForm', () => {
  it('opens a form for any declared argument, including optionals', () => {
    expect(mcpPromptNeedsArgumentForm({ arguments: [{ name: 'style' }] })).toBe(true)
    expect(mcpPromptNeedsArgumentForm({ arguments: [] })).toBe(false)
    expect(mcpPromptNeedsArgumentForm({})).toBe(false)
  })
})

describe('mcpPromptRequiredArgsFilled', () => {
  it('requires a non-empty value only for required arguments', () => {
    const prompt = { arguments: [{ name: 'language', required: true }, { name: 'style' }] }
    expect(mcpPromptRequiredArgsFilled(prompt, { language: '', style: '' })).toBe(false)
    expect(mcpPromptRequiredArgsFilled(prompt, { language: 'Go', style: '' })).toBe(true)
    expect(mcpPromptRequiredArgsFilled({ arguments: [{ name: 'style' }] }, { style: '' })).toBe(true)
  })
})

describe('flattenMcpPromptMessages', () => {
  it('joins text parts in order and drops parts with no composer form', () => {
    const result = flattenMcpPromptMessages({
      messages: [
        { role: 'user', content: { type: 'text', text: 'Review this' } },
        { role: 'user', content: { type: 'image', data: 'AAAA' } },
        { role: 'assistant', content: { type: 'text', text: 'in detail' } }
      ]
    })

    expect(result).toBe('Review this\n\nin detail')
  })

  it('returns an empty string for a malformed or empty result', () => {
    expect(flattenMcpPromptMessages(undefined)).toBe('')
    expect(flattenMcpPromptMessages({ messages: [] })).toBe('')
    expect(flattenMcpPromptMessages({ messages: [{ content: { type: 'image' } }] })).toBe('')
  })
})

describe('restoreMcpPromptConsumedQuery', () => {
  it('restores the input-trigger query when the argument dialog is cancelled', () => {
    const insertText = vi.fn()
    const focus = vi.fn()

    expect(
      restoreMcpPromptConsumedQuery({
        context: { triggerInfo: { type: 'input', originalText: '/' } } as never,
        action: 'click',
        item: {} as never,
        searchText: 'review',
        inputAdapter: {
          getText: vi.fn(),
          insertText,
          deleteTriggerRange: vi.fn(),
          focus
        }
      })
    ).toBe(true)

    expect(insertText).toHaveBeenCalledWith('/review', { tokenizeVariables: false })
    expect(focus).toHaveBeenCalledTimes(1)
  })

  it('does not restore button-trigger picks because no composer query was consumed', () => {
    const insertText = vi.fn()

    expect(
      restoreMcpPromptConsumedQuery({
        context: { triggerInfo: { type: 'button' } } as never,
        action: 'click',
        item: {} as never,
        searchText: 'review',
        inputAdapter: {
          getText: vi.fn(),
          insertText,
          deleteTriggerRange: vi.fn(),
          focus: vi.fn()
        }
      })
    ).toBe(false)

    expect(insertText).not.toHaveBeenCalled()
  })
})

function renderMcpChat(kind: 'prompt' | 'resource' = 'prompt') {
  MockDataApiUtils.setCustomResponse('/mcp-servers', 'GET', { items: [{ id: 's1', name: 'Docs', isActive: true }] })
  const { Wrapper } = createSWRTestWrapper()
  const assistant = { settings: { mcpMode: 'auto' } } as Assistant
  const model: Model = {
    id: 'test::model',
    providerId: 'test',
    name: 'Model',
    capabilities: [],
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false
  }
  const routeName = kind === 'prompt' ? 'mcp.server.get_prompt' : 'mcp.server.read_resource_preview'
  const launcherId = kind === 'prompt' ? MCP_PROMPTS_LAUNCHER_ID : MCP_RESOURCES_LAUNCHER_ID
  const actions = { addNewTopic: vi.fn(), onTextChange: vi.fn() }
  const prompt = { serverId: 's1', serverName: 'Docs', name: 'Summarize' }
  const pending = [Promise.withResolvers<unknown>(), Promise.withResolvers<unknown>()]
  let index = 0
  const request = vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
    if (route === 'mcp.server.list_prompts')
      return [prompt, { ...prompt, name: 'Review', arguments: [{ name: 'language' }] }]
    if (route === 'mcp.server.list_resources')
      return [{ ...prompt, name: 'Report', uri: 'file:///report.txt', mimeType: 'text/plain' }]
    if (route === routeName) return pending[index++].promise
    if (route === 'mcp.request.cancel' || route === 'mcp.interaction.respond') return true
    throw new Error(route)
  })
  const listeners = new Set<(data: unknown) => void>()
  const on = vi.spyOn(ipcApi, 'on').mockImplementation((event, callback) => {
    if (event === 'mcp.interaction.requested') listeners.add(callback)
    return () => listeners.delete(callback)
  })
  onTestFinished(() => {
    request.mockRestore()
    on.mockRestore()
  })
  let draft = 'A'
  const inputAdapter = {
    getText: () => draft,
    insertText: (text: string) => {
      draft += text
    },
    focus: vi.fn(),
    deleteTriggerRange: vi.fn()
  }
  let panel: ReturnType<typeof useQuickPanel>
  let tools: ReturnType<typeof useComposerToolLauncherController>
  function Menu() {
    panel = useQuickPanel()
    tools = useComposerToolLauncherController()
    return null
  }
  const compose = (topicId: string) => (
    <Wrapper>
      <QuickPanelProvider>
        <McpInteractionHost>
          <ConversationComposerSlot
            topicId={topicId}
            fallback={
              <ComposerToolRuntimeProvider actions={actions}>
                <ComposerToolRuntimeHost scope={TopicType.Chat} topicId={topicId} assistant={assistant} model={model} />
                <Menu />
              </ComposerToolRuntimeProvider>
            }
          />
        </McpInteractionHost>
      </QuickPanelProvider>
    </Wrapper>
  )
  const view = render(compose('topic-a'))
  const pick = async (name: string) => {
    act(() =>
      tools
        .getLaunchers('root-panel')
        .find((launcher) => launcher.id === launcherId)!
        .action?.({ quickPanel: panel, source: 'root-panel' })
    )
    await waitFor(() => expect(panel.list.some((item) => item.label === name)).toBe(true))
    const item = panel.list.find((item) => item.label === name)!
    act(() => {
      item.action?.({
        context: { ...panel, triggerInfo: { type: 'input', originalText: '/' } },
        action: 'enter',
        item,
        inputAdapter,
        searchText: 'review'
      })
      panel.close('esc')
    })
  }
  const ask = (index: number) => {
    const call = request.mock.calls.filter(([route]) => route === routeName)[index][1] as {
      topicId?: string
      requestId: string
    }
    expect.soft(call.topicId).toBe('topic-a')
    act(() =>
      listeners.forEach((listener) =>
        listener({
          ...prompt,
          topicId: call.topicId,
          requestId: call.requestId,
          kind: 'elicitation',
          payload: {
            params: { mode: 'form', message: 'Continue?', requestedSchema: { type: 'object', properties: {} } }
          }
        })
      )
    )
    return call.requestId
  }
  const resolve = async (index: number) =>
    act(async () =>
      pending[index].resolve(
        kind === 'resource'
          ? { text: ' result', totalChars: 7 }
          : { messages: [{ content: { type: 'text', text: ' result' } }] }
      )
    )
  const switchTopic = () => {
    draft = 'B'
    view.rerender(compose('topic-b'))
  }
  return { pick, ask, request, resolve, switchTopic, inputAdapter, actions }
}

it.each(['prompt', 'resource'] as const)(
  'answers a Chat %s inline and isolates a late question and result after switching topics',
  async (kind) => {
    const user = userEvent.setup()
    const chat = renderMcpChat(kind)
    const name = kind === 'prompt' ? 'Summarize' : 'Report'
    await chat.pick(name)
    const first = chat.ask(0)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('region', { name: 'Continue?' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: /Confirm|确认/ }))
    await waitFor(() =>
      expect(chat.request).toHaveBeenCalledWith(
        'mcp.interaction.respond',
        expect.objectContaining({ requestId: first, decision: 'accept' })
      )
    )
    await chat.resolve(0)
    expect(chat.inputAdapter.getText()).toBe('A result')
    await chat.pick(name)
    chat.switchTopic()
    const second = chat.ask(1)
    expect(chat.request).toHaveBeenCalledWith('mcp.request.cancel', { requestId: second })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('region', { name: 'Continue?' })).toBeNull()
    await chat.resolve(1)
    expect(chat.inputAdapter.getText()).toBe('B')
    expect(chat.actions.onTextChange).not.toHaveBeenCalled()
  }
)

it('discards a pending argument form without restoring the old slash query in another topic', async () => {
  const chat = renderMcpChat()
  await chat.pick('Review')
  expect(await screen.findByRole('textbox', { name: 'language' })).toBeVisible()
  chat.switchTopic()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(chat.inputAdapter.getText()).toBe('B')
})

it('keeps the new topic argument submission pending when an old submission resolves', async () => {
  const user = userEvent.setup()
  const chat = renderMcpChat()
  const submit = async (language: string) => {
    await chat.pick('Review')
    const field = await screen.findByRole('textbox', { name: 'language' })
    await user.type(field, language + '{Enter}')
    expect(field).toBeDisabled()
    return field
  }
  await submit('Go')
  chat.switchTopic()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const current = await submit('Rust')
  await chat.resolve(0)
  expect(current).toBeDisabled()
  expect(current).toHaveValue('Rust')
  expect(chat.inputAdapter.getText()).toBe('B')
  await chat.resolve(1)
  expect(chat.inputAdapter.getText()).toBe('B result')
})
