import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { act, fireEvent, renderHook, screen, waitFor } from '@testing-library/react'
import type { TFunction } from 'i18next'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import type { ComposerToolLauncher } from '@renderer/components/composer/toolLauncher'
import { QuickPanelProvider, useQuickPanel } from '@renderer/components/QuickPanel'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import { ipcApi } from '@renderer/ipc'
import type { Assistant } from '@renderer/types/assistant'

import { type ToolStateMap, TopicType } from '../../types'
import {
  collectMcpPromptArgs,
  mcpPromptNeedsArgumentForm,
  mcpPromptRequiredArgsFilled
} from '../mcpPromptArgumentDialog'
import mcpPromptTool, { flattenMcpPromptMessages, restoreMcpPromptConsumedQuery } from '../mcpPromptTool'

vi.unmock('@data/hooks/useDataApi')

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
  const endPendingEdit = vi.fn()
  const inputAdapter = {
    insertText: vi.fn(),
    deleteTriggerRange: vi.fn(),
    getText: vi.fn(),
    focus: vi.fn(),
    beginPendingEdit: vi.fn(() => endPendingEdit)
  }
  act(() => item.action?.({ context: result.current, action: 'enter', item, inputAdapter }))
  expect(inputAdapter.beginPendingEdit).toHaveBeenCalledOnce()
  expect(endPendingEdit).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledWith(
    'mcp.server.get_prompt',
    expect.objectContaining({ serverId: 's1', name: 'Summarize' })
  )
  await waitFor(() =>
    expect(inputAdapter.insertText).toHaveBeenCalledWith('Summarize this.', { tokenizeVariables: false })
  )
  expect(endPendingEdit).toHaveBeenCalledOnce()
})

it('announces a pending edit from the argument form until the prompt is inserted', async () => {
  const Runtime = mcpPromptTool.composer!.runtime!
  const server = { id: 's1', name: 'Docs', isActive: true }
  MockDataApiUtils.setCustomResponse('/mcp-servers', 'GET', { items: [server] })
  const rendered = Promise.withResolvers<{ messages: { content: { type: string; text: string } }[] }>()
  const request = vi
    .spyOn(ipcApi, 'request')
    .mockImplementation((async (route: string) =>
      route === 'mcp.server.get_prompt'
        ? rendered.promise
        : [{ serverId: 's1', serverName: 'Docs', name: 'Review', arguments: [{ name: 'language' }] }]) as never)
  onTestFinished(() => request.mockRestore())
  const { Wrapper } = createSWRTestWrapper()
  const registerLaunchers = vi.fn<(entries: ComposerToolLauncher[]) => () => void>(() => () => undefined)
  const context = {
    actions: { onTextChange: vi.fn() },
    assistant: { settings: { mcpMode: 'auto' } } as Assistant,
    launcher: { registerLaunchers },
    scope: TopicType.Chat,
    state: {} as ToolStateMap,
    t: ((key: string) => key) as TFunction
  }
  const { result } = renderHook(useQuickPanel, {
    wrapper: ({ children }) => (
      <Wrapper>
        <QuickPanelProvider>
          <Runtime context={context} />
          {children}
        </QuickPanelProvider>
      </Wrapper>
    )
  })
  act(() => registerLaunchers.mock.calls.at(-1)?.[0][0].action?.({ quickPanel: result.current, source: 'root-panel' }))
  await waitFor(() => expect(result.current.list[0]?.label).toBe('Review'))

  let pendingEdits = 0
  const inputAdapter = {
    getText: () => '',
    insertText: vi.fn(),
    deleteTriggerRange: vi.fn(),
    focus: vi.fn(),
    beginPendingEdit: () => {
      pendingEdits += 1
      return () => void (pendingEdits -= 1)
    }
  }
  const item = result.current.list[0]
  act(() => item.action?.({ context: result.current, action: 'enter', item, inputAdapter }))
  expect(request).not.toHaveBeenCalledWith('mcp.server.get_prompt', expect.anything())
  expect(pendingEdits).toBe(1)

  fireEvent.submit(screen.getByRole('textbox').closest('form')!)
  expect(pendingEdits).toBeGreaterThan(0)
  await act(async () => rendered.resolve({ messages: [{ content: { type: 'text', text: 'Review this.' } }] }))
  await waitFor(() => expect(inputAdapter.insertText).toHaveBeenCalledOnce())
  await waitFor(() => expect(pendingEdits).toBe(0))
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
