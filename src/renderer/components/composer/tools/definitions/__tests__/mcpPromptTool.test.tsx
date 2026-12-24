import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { act, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { TFunction } from 'i18next'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import ConversationComposerSlot from '@renderer/components/composer/ConversationComposerSlot'
import type { ComposerToolLauncher } from '@renderer/components/composer/toolLauncher'
import { McpInteractionHost } from '@renderer/components/McpInteractionHost'
import { QuickPanelProvider, useQuickPanel } from '@renderer/components/QuickPanel'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { Assistant } from '@renderer/types/assistant'

import { type ToolStateMap, TopicType } from '../../types'
import {
  collectMcpPromptArgs,
  mcpPromptNeedsArgumentForm,
  mcpPromptRequiredArgsFilled
} from '../mcpPromptArgumentDialog'
import mcpPromptTool, { flattenMcpPromptMessages, restoreMcpPromptConsumedQuery } from '../mcpPromptTool'

vi.unmock('@data/hooks/useDataApi')
vi.unmock('@cherrystudio/ui')
vi.mock('@renderer/services/toast', () => ({ toast: { error: vi.fn(), errorFromException: vi.fn() } }))

it('inserts the prompt from a server enabled while the panel was closed', async () => {
  const Runtime = mcpPromptTool.composer?.runtime
  if (!Runtime) throw new Error('Missing MCP prompt runtime')
  const server = { id: 's1', name: 'Docs', isActive: false }
  MockDataApiUtils.setCustomResponse('/mcp-servers', 'GET', { items: [server] })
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

  MockDataApiUtils.setCustomResponse('/mcp-servers', 'GET', { items: [{ ...server, isActive: true }] })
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

async function pickPrompt({
  agent = false,
  owner = agent ? undefined : 'chat-topic-1',
  withArgs = false
}: {
  agent?: boolean
  owner?: string
  withArgs?: boolean
} = {}) {
  const Runtime = mcpPromptTool.composer?.runtime
  if (!Runtime) throw new Error('Missing MCP prompt runtime')
  vi.mocked(toast.error).mockClear()
  vi.mocked(toast.errorFromException).mockClear()
  const user = userEvent.setup()
  const listeners = new Map<string, Set<(data: unknown) => void>>()
  const subscription = vi.spyOn(ipcApi, 'on').mockImplementation((event, callback) => {
    const set = listeners.get(event) ?? new Set()
    set.add(callback)
    listeners.set(event, set)
    return () => set.delete(callback)
  })
  const emit = (event: string, data: unknown) =>
    act(() => {
      listeners.get(event)?.forEach((handler) => handler(data))
    })
  const pending = Promise.withResolvers<{ messages: { content: { type: string; text: string } }[] }>()
  MockDataApiUtils.setCustomResponse('/mcp-servers', 'GET', { items: [{ id: 's1', name: 'Docs', isActive: true }] })
  const request = vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
    if (route === 'mcp.server.list_prompts')
      return [
        {
          serverId: 's1',
          serverName: 'Docs',
          name: 'qa-answer',
          arguments: withArgs ? [{ name: 'language', required: true }] : []
        },
        { serverId: 's1', serverName: 'Docs', name: 'translate', arguments: [{ name: 'language', required: true }] }
      ]
    if (route === 'mcp.server.get_prompt') return pending.promise
    if (
      route === 'mcp.interaction.respond' ||
      route === 'mcp.request.cancel' ||
      route === 'system.shell.open_external_website'
    )
      return true
    throw new Error(route)
  })
  onTestFinished(() => {
    subscription.mockRestore()
    request.mockRestore()
  })
  const { Wrapper } = createSWRTestWrapper()
  const registerLaunchers = vi.fn<(entries: ComposerToolLauncher[]) => () => void>(() => () => undefined)
  const { result, rerender } = renderHook(useQuickPanel, {
    wrapper: ({ children }) => (
      <Wrapper>
        <McpInteractionHost>
          <div data-testid="owner">
            <ConversationComposerSlot
              topicId={owner}
              fallback={
                <QuickPanelProvider>
                  <Runtime
                    context={{
                      actions: { onTextChange: vi.fn() },
                      launcher: { registerLaunchers },
                      state: {} as ToolStateMap,
                      t: ((key: string) => key) as TFunction,
                      scope: agent ? TopicType.Session : TopicType.Chat,
                      topicId: owner,
                      assistant: agent
                        ? undefined
                        : ({ settings: { mcpMode: 'manual' }, mcpServerIds: ['s1'] } as Assistant),
                      session: agent ? { sessionId: 's1', mcpServerIds: ['s1'] } : undefined
                    }}
                  />
                  {children}
                </QuickPanelProvider>
              }
            />
          </div>
          <div data-testid="other">
            <ConversationComposerSlot topicId="chat-topic-2" fallback={<input aria-label="Other draft" />} />
          </div>
        </McpInteractionHost>
      </Wrapper>
    )
  })
  const inputAdapter = { insertText: vi.fn(), deleteTriggerRange: vi.fn(), getText: vi.fn(), focus: vi.fn() }
  const select = async (index: number) => {
    act(() =>
      registerLaunchers.mock.calls.at(-1)?.[0][0].action?.({ quickPanel: result.current, source: 'root-panel' })
    )
    await waitFor(() => expect(result.current.list[0]?.label).toBe('qa-answer'))
    const item = result.current.list[index]
    act(() => {
      item.action?.({ context: result.current, action: 'enter', item, inputAdapter })
      result.current.close('esc')
    })
  }
  await select(0)
  if (withArgs) {
    await user.type(await screen.findByRole('textbox', { name: /language/ }), 'Go')
    await user.click(screen.getByRole('button', { name: /Insert|插入/ }))
  }
  const call = request.mock.calls.find(([route]) => route === 'mcp.server.get_prompt')?.[1] as {
    requestId: string
    topicId?: string
  }
  const ask = (params: Record<string, unknown> = {}, requestId = 'question') =>
    emit('mcp.interaction.requested', {
      requestId,
      sourceRequestId: call.requestId,
      topicId: call.topicId ?? call.requestId,
      kind: 'elicitation',
      serverId: 's1',
      serverName: 'Docs',
      payload: {
        params: {
          mode: 'form',
          message: 'Project name',
          requestedSchema: {
            type: 'object',
            properties: { name: { type: 'string', title: 'Name' } },
            required: ['name']
          },
          ...params
        }
      }
    })
  const end = (requestId = 'question') => emit('mcp.interaction.ended', { requestId })
  return {
    user,
    request,
    call,
    ask,
    end,
    pending,
    select,
    insert: inputAdapter.insertText,
    switchTopic: () => {
      owner = 'chat-topic-2'
      rerender()
    }
  }
}

describe('Quick Panel MCP elicitation', () => {
  it.each([false, true])(
    'answers only in the originating chat and inserts the result (arguments: %s)',
    async (withArgs) => {
      const { user, request, call, ask, end, pending, insert } = await pickPrompt({ withArgs })
      expect(call).toMatchObject({ topicId: 'chat-topic-1', args: withArgs ? { language: 'Go' } : undefined })
      if (withArgs) expect(screen.getByRole('dialog')).toBeVisible()
      ask()
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      const owner = within(screen.getByTestId('owner'))
      expect(owner.getByRole('region', { name: 'Project name' })).toBeVisible()
      expect(within(screen.getByTestId('other')).queryByRole('region')).toBeNull()
      await user.type(owner.getByRole('textbox', { name: 'Name' }), 'Cherry')
      await user.click(owner.getByRole('button', { name: /Confirm|确认/ }))
      await waitFor(() =>
        expect(request).toHaveBeenCalledWith('mcp.interaction.respond', {
          requestId: 'question',
          decision: 'accept',
          value: { name: 'Cherry' }
        })
      )
      expect(insert).not.toHaveBeenCalled()
      end()
      await act(async () => pending.resolve({ messages: [{ content: { type: 'text', text: 'Review Cherry' } }] }))
      expect(insert).toHaveBeenCalledWith('Review Cherry', { tokenizeVariables: false })
      expect(screen.queryByRole('region')).toBeNull()
      expect(screen.queryByRole('dialog')).toBeNull()
    }
  )

  it('keeps a newly selected argument form when the previous prompt asks and then resolves', async () => {
    const { user, select, request, call, ask, pending, insert } = await pickPrompt()
    await select(1)
    await user.type(await screen.findByRole('textbox', { name: /language/ }), 'Go')
    ask()
    expect.soft(screen.queryByRole('region')).toBeNull()
    await act(async () => pending.resolve({ messages: [{ content: { type: 'text', text: 'late' } }] }))
    expect.soft(insert).not.toHaveBeenCalled()
    expect.soft(screen.queryByRole('textbox', { name: /language/ })).toHaveValue('Go')
    expect(request).toHaveBeenCalledWith('mcp.request.cancel', { requestId: call.requestId })
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.errorFromException).not.toHaveBeenCalled()
  })

  it('keeps the first question answerable when a concurrent question ends first', async () => {
    const { user, request, ask, end, pending, insert } = await pickPrompt({ withArgs: true })
    ask()
    ask({ message: 'Second' }, 'second')
    end('second')
    expect(screen.queryByRole('dialog')).toBeNull()
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Cherry')
    await user.click(screen.getByRole('button', { name: /Confirm|确认/ }))
    expect(request).toHaveBeenCalledWith('mcp.interaction.respond', {
      requestId: 'question',
      decision: 'accept',
      value: { name: 'Cherry' }
    })
    end()
    await act(async () => pending.resolve({ messages: [{ content: { type: 'text', text: 'Done' } }] }))
    expect(insert).toHaveBeenCalledWith('Done', { tokenizeVariables: false })
  })

  it('holds a racing prompt result until Cancel is acknowledged without reopening the form', async () => {
    const { user, request, call, ask, end, pending, insert } = await pickPrompt({ withArgs: true })
    ask()
    const response = Promise.withResolvers<boolean>()
    request.mockReturnValueOnce(response.promise)
    await user.click(screen.getByRole('button', { name: /Cancel|取消/ }))
    end()
    expect.soft(screen.queryByRole('dialog')).toBeNull()
    await act(async () => pending.resolve({ messages: [{ content: { type: 'text', text: 'early' } }] }))
    expect.soft(insert).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalledWith('mcp.request.cancel', { requestId: call.requestId })
    await act(async () => response.resolve(true))
    expect(insert).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledWith('mcp.request.cancel', { requestId: call.requestId })
  })

  it('keeps the question answerable if the host rejects Cancel', async () => {
    const { user, request, call, ask, end, pending, insert } = await pickPrompt()
    ask()
    request.mockResolvedValueOnce(false)
    await user.click(screen.getByRole('button', { name: /Cancel|取消/ }))
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(request).not.toHaveBeenCalledWith('mcp.request.cancel', { requestId: call.requestId })
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Cherry')
    await user.click(screen.getByRole('button', { name: /Confirm|确认/ }))
    expect(request).toHaveBeenCalledWith('mcp.interaction.respond', {
      requestId: 'question',
      decision: 'accept',
      value: { name: 'Cherry' }
    })
    end()
    await act(async () => pending.resolve({ messages: [{ content: { type: 'text', text: 'Done' } }] }))
    expect(insert).toHaveBeenCalledWith('Done', { tokenizeVariables: false })
  })

  it.each(['cancel', 'decline'])('handles follow-up questions and fallback text after %s', async (decision) => {
    const { user, request, ask, end, pending, insert, call } = await pickPrompt()
    ask()
    const response = Promise.withResolvers<boolean>()
    request.mockReturnValueOnce(response.promise)
    await user.click(screen.getByRole('button', { name: decision === 'cancel' ? /Cancel|取消/ : /Decline|不同意/ }))
    expect(request).toHaveBeenCalledWith('mcp.interaction.respond', { requestId: 'question', decision })
    end()
    const cancellation = ['mcp.request.cancel', { requestId: call.requestId }] as const
    expect(request).not.toHaveBeenCalledWith(...cancellation)
    await act(async () => response.resolve(true))
    ask({ message: 'Follow up' }, 'next')
    if (decision === 'cancel') {
      expect.soft(screen.queryByRole('region')).toBeNull()
      expect.soft(request).toHaveBeenCalledWith(...cancellation)
    } else {
      expect(screen.getByRole('region', { name: 'Follow up' })).toBeVisible()
      expect(request).not.toHaveBeenCalledWith(...cancellation)
      await user.click(screen.getByRole('button', { name: /Decline|不同意/ }))
    }
    end('next')
    await act(async () => pending.resolve({ messages: [{ content: { type: 'text', text: 'fallback' } }] }))
    if (decision === 'cancel') expect(insert).not.toHaveBeenCalled()
    else expect(insert).toHaveBeenCalledWith('fallback', { tokenizeVariables: false })
  })

  it.each([
    ['cancel', false],
    ['cancel', true],
    ['decline', false],
    ['decline', true]
  ] as const)('handles %s when the server fails (%s) or returns no messages', async (decision, failed) => {
    const { user, request, ask, end, pending, insert } = await pickPrompt({ withArgs: true })
    ask()
    await user.click(screen.getByRole('button', { name: decision === 'cancel' ? /Cancel|取消/ : /Decline|不同意/ }))
    expect(request).toHaveBeenCalledWith('mcp.interaction.respond', { requestId: 'question', decision })
    end()
    const error = new Error('prompt failed')
    await act(async () => {
      if (failed) pending.reject(error)
      else pending.resolve({ messages: [] })
    })
    expect(insert).not.toHaveBeenCalled()
    if (decision === 'cancel') {
      expect.soft(toast.error).not.toHaveBeenCalled()
      expect.soft(toast.errorFromException).not.toHaveBeenCalled()
      expect(screen.queryByRole('dialog')).toBeNull()
    } else if (failed)
      expect(toast.errorFromException).toHaveBeenCalledWith(error, expect.objectContaining({ category: 'mcp' }))
    else expect(toast.error).toHaveBeenCalledWith('chat.input.mcp_prompts.empty')
  })

  it('cancels the old chat request and ignores its late result', async () => {
    const { request, call, switchTopic, pending, insert } = await pickPrompt()
    switchTopic()
    expect(request).toHaveBeenCalledWith('mcp.request.cancel', { requestId: call.requestId })
    await act(async () => pending.resolve({ messages: [{ content: { type: 'text', text: 'late' } }] }))
    expect(insert).not.toHaveBeenCalled()
  })

  it('clears the argument dialog and suppresses a late error after switching chats', async () => {
    const { request, call, switchTopic, pending } = await pickPrompt({ withArgs: true })
    switchTopic()
    expect(request).toHaveBeenCalledWith('mcp.request.cancel', { requestId: call.requestId })
    await act(async () => pending.reject(new Error('old chat')))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(toast.errorFromException).not.toHaveBeenCalled()
  })

  it('keeps structured fields and URL authorization interactive', async () => {
    const { ask, end, user, request, pending } = await pickPrompt()
    ask({
      requestedSchema: {
        type: 'object',
        properties: { name: { type: 'string' }, city: { type: 'string' } },
        required: ['name', 'city']
      }
    })
    const fields = within(screen.getByTestId('owner')).getAllByRole('textbox')
    await user.type(fields[0], 'Sam')
    await user.type(fields[1], 'Paris')
    await user.click(screen.getByRole('button', { name: /Confirm|确认/ }))
    expect(request).toHaveBeenCalledWith('mcp.interaction.respond', {
      requestId: 'question',
      decision: 'accept',
      value: { name: 'Sam', city: 'Paris' }
    })
    end()
    ask({ mode: 'url', url: 'https://example.com/auth', requestedSchema: undefined }, 'auth')
    await user.click(screen.getByRole('button', { name: /^Open$|打开/ }))
    expect(request).toHaveBeenCalledWith('system.shell.open_external_website', 'https://example.com/auth')
    await user.click(screen.getByRole('button', { name: /Confirm|确认/ }))
    expect(request).toHaveBeenCalledWith('mcp.interaction.respond', {
      requestId: 'auth',
      decision: 'accept',
      value: {}
    })
    end('auth')
    await act(async () => pending.resolve({ messages: [{ content: { type: 'text', text: 'Done' } }] }))
  })

  it.each(['agent-session:s1', 'agent-session:s1/context/c1', undefined])(
    'uses the session stream topic for %s',
    async (owner) => {
      const { call, pending } = await pickPrompt({ agent: true, owner })
      expect(call.topicId).toBe(owner ?? 'agent-session:s1')
      await act(async () => pending.resolve({ messages: [{ content: { type: 'text', text: 'Done' } }] }))
    }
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
