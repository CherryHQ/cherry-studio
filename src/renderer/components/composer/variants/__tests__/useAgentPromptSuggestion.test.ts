import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import { ipcApi } from '@renderer/ipc'
import type { CherryUIMessage } from '@shared/data/types/message'
import type { Model } from '@shared/data/types/model'

import { useAgentPromptSuggestion } from '../agent/useAgentPromptSuggestion'

vi.unmock('@data/CacheService')
vi.unmock('@data/hooks/useCache')
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))

const model: Model = {
  id: 'openai::gpt-test',
  providerId: 'openai',
  name: 'Test',
  capabilities: ['function-call'],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false
}
const reply = (id: string, status = 'success'): CherryUIMessage => ({
  id,
  role: 'assistant',
  parts: [{ type: 'text', text: 'The bug is fixed.' }],
  metadata: { status: status as 'success' }
})
const initial = { sessionId: 'one', messages: [reply('answer')], model, busy: true, blocked: false }
const request = vi.mocked(ipcApi.request)

beforeEach(() => {
  vi.useFakeTimers()
  cacheService.delete('agent.prompt_suggestion.one')
  MockUsePreferenceUtils.resetMocks()
  MockUsePreferenceUtils.setPreferenceValue('agent.input.suggestions.enabled', true)
  request.mockReset()
  request.mockResolvedValue({ text: 'Run the relevant tests.' })
})
afterEach(() => vi.useRealTimers())

async function complete(rerender: (props: typeof initial) => void, props = initial) {
  rerender({ ...props, busy: false })
  await act(() => vi.advanceTimersByTimeAsync(0))
}

it('predicts after completion without adding tools, attachments, or reasoning to context', async () => {
  const messages: CherryUIMessage[] = [
    { id: 'user', role: 'user', parts: [{ type: 'text', text: 'Fix this bug.' }] },
    { ...reply('answer'), parts: [{ type: 'reasoning', text: 'private reasoning' }, ...reply('answer').parts] }
  ]
  const props = { ...initial, messages }
  const { result, rerender } = renderHook(useAgentPromptSuggestion, { initialProps: props })
  await complete(rerender, props)
  expect(result.current.text).toBe('Run the relevant tests.')
  const call = request.mock.calls.find(([route]) => route === 'ai.text.generate')![1] as {
    prompt: string
    uniqueModelId: string
  }
  expect(JSON.parse(call.prompt)).toEqual([
    { role: 'user', text: 'Fix this bug.' },
    { role: 'assistant', text: 'The bug is fixed.' }
  ])
  expect(call.uniqueModelId).toBe(model.id)
  expect(call).toMatchObject({
    disableTools: true,
    reasoningEffort: 'none',
    requestOptions: { maxRetries: 0, timeout: 10_000 }
  })
})

it('renders a native suggestion with no Cherry model and discards it on a native model switch', async () => {
  request.mockResolvedValue({ supported: true, text: 'run the tests' })
  const props = { ...initial, model: undefined, localModelId: 'native-a', busy: false }
  const { result, rerender } = renderHook(useAgentPromptSuggestion, { initialProps: props })
  await act(() => vi.advanceTimersByTimeAsync(0))
  expect(result.current.text).toBe('run the tests')
  expect(request).toHaveBeenCalledWith('ai.agent.session.predict_prompt', {
    sessionId: 'one',
    replyId: 'answer',
    localModelId: 'native-a',
    requestId: expect.any(String)
  })
  request.mockResolvedValue({ supported: true, text: '' })
  rerender({ ...props, localModelId: 'native-b' })
  expect(result.current.text).toBe('')
  await act(() => vi.advanceTimersByTimeAsync(0))
  expect(result.current.text).toBe('')
  expect(request.mock.calls.some(([route]) => route === 'ai.text.generate')).toBe(false)
})

it.each([
  { selectableEfforts: ['high', 'low', 'none'], expected: 'none' },
  { selectableEfforts: ['high', 'low', 'minimal'], expected: 'minimal' },
  { selectableEfforts: ['high', 'medium', 'low'], expected: 'low' }
] as const)('requests the lowest supported reasoning level: $expected', async ({ selectableEfforts, expected }) => {
  const props: typeof initial = {
    ...initial,
    model: {
      ...model,
      capabilities: ['reasoning'] as Model['capabilities'],
      reasoning: { selectableEfforts: [...selectableEfforts] }
    }
  }
  const { rerender } = renderHook(useAgentPromptSuggestion, { initialProps: props })
  await complete(rerender, props)
  expect(request).toHaveBeenCalledWith('ai.text.generate', expect.objectContaining({ reasoningEffort: expected }))
})

it('bounds prediction context while retaining the latest text from each message', async () => {
  const props: typeof initial = {
    ...initial,
    messages: [{ ...reply('long'), parts: [{ type: 'text' as const, text: 'old'.repeat(1000) + 'LATEST' }] }]
  }
  const { rerender } = renderHook(useAgentPromptSuggestion, { initialProps: props })
  await complete(rerender, props)
  const call = request.mock.calls.find(([route]) => route === 'ai.text.generate')![1] as { prompt: string }
  const context = JSON.parse(call.prompt)
  expect(context[0].text).toHaveLength(1000)
  expect(context[0].text.endsWith('LATEST')).toBe(true)
})

it('only reads session state on history opening and does not generate when disabled or unsuccessful', async () => {
  const { rerender } = renderHook(useAgentPromptSuggestion, { initialProps: { ...initial, busy: false } })
  await act(() => vi.advanceTimersByTimeAsync(300))
  rerender({ ...initial, messages: [reply('failed', 'error')], busy: false })
  await act(() => vi.advanceTimersByTimeAsync(300))
  MockUsePreferenceUtils.setPreferenceValue('agent.input.suggestions.enabled', false)
  rerender({ ...initial, messages: [reply('new')], busy: false })
  await act(() => vi.advanceTimersByTimeAsync(300))
  expect(request.mock.calls.filter(([route]) => route === 'ai.agent.session.predict_prompt')).toHaveLength(1)
  expect(request.mock.calls.some(([route]) => route === 'ai.text.generate')).toBe(false)
})

it('ignores a pending prediction cancelled by typing even after the draft is cleared', async () => {
  let resolve!: (value: never) => void
  request.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  const { result, rerender } = renderHook(useAgentPromptSuggestion, { initialProps: initial })
  await complete(rerender)
  const finish = resolve
  rerender({ ...initial, busy: false, blocked: true })
  expect(request).toHaveBeenCalledWith('ai.text.abort', expect.objectContaining({ requestId: expect.any(String) }))
  await act(async () => finish({ text: 'Stale prediction' } as never))
  rerender({ ...initial, busy: false })
  await act(() => vi.advanceTimersByTimeAsync(300))
  expect(result.current.text).toBe('')
  expect(request.mock.calls.filter(([route]) => route === 'ai.agent.session.predict_prompt')).toHaveLength(1)
  expect(request.mock.calls.some(([route]) => route === 'ai.text.generate')).toBe(false)
})

it('ignores a late prediction after switching sessions', async () => {
  let resolve!: (value: never) => void
  request.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  const { result, rerender } = renderHook(useAgentPromptSuggestion, { initialProps: initial })
  await complete(rerender)
  const finish = resolve
  rerender({ ...initial, sessionId: 'two' })
  await act(async () => finish({ text: 'Wrong session' } as never))
  expect(result.current.text).toBe('')
})

it('does not restore an obsolete suggestion when switching models and back', async () => {
  const { result, rerender } = renderHook(useAgentPromptSuggestion, { initialProps: initial })
  await complete(rerender)
  expect(result.current.text).not.toBe('')
  rerender({ ...initial, busy: false, model: { ...model, id: 'openai::other' } })
  expect(result.current.text).toBe('')
  rerender({ ...initial, busy: false })
  await act(() => vi.advanceTimersByTimeAsync(300))
  expect(result.current.text).toBe('')
  expect(request.mock.calls.filter(([route]) => route === 'ai.text.generate')).toHaveLength(1)
})

it('dismisses a suggestion for this reply without requesting it again', async () => {
  const { result, rerender } = renderHook(useAgentPromptSuggestion, { initialProps: initial })
  await complete(rerender)
  expect(result.current.text).not.toBe('')
  act(() => result.current.dismiss())
  rerender({ ...initial, busy: false, messages: [...initial.messages] })
  await act(() => vi.advanceTimersByTimeAsync(300))
  expect(result.current.text).toBe('')
  expect(request.mock.calls.filter(([route]) => route === 'ai.text.generate')).toHaveLength(1)
})

it.each(['', 'First suggestion\nSecond suggestion', 'x'.repeat(121)])('discards unusable output %j', async (text) => {
  request.mockResolvedValue({ text })
  const { result, rerender } = renderHook(useAgentPromptSuggestion, { initialProps: initial })
  await complete(rerender)
  expect(result.current.text).toBe('')
})

it('keeps the composer usable when prediction fails', async () => {
  request.mockRejectedValue(new Error('Unsupported provider'))
  const { result, rerender } = renderHook(useAgentPromptSuggestion, { initialProps: initial })
  await complete(rerender)
  expect(result.current.text).toBe('')
})

it('displays native predictions without making a second model request', async () => {
  request.mockResolvedValue({ supported: true, text: 'run the tests' })
  const { result, rerender } = renderHook(useAgentPromptSuggestion, { initialProps: initial })
  await complete(rerender)
  expect(result.current.text).toBe('run the tests')
  expect(request.mock.calls.some(([route]) => route === 'ai.text.generate')).toBe(false)
  act(() => result.current.dismiss())
  expect(result.current.text).toBe('')
})

it('does not replace native suppression with a renderer model request', async () => {
  request.mockResolvedValue({ supported: true, text: '' })
  const { result, rerender } = renderHook(useAgentPromptSuggestion, { initialProps: initial })
  await complete(rerender)
  expect(result.current.text).toBe('')
  expect(request.mock.calls.some(([route]) => route === 'ai.text.generate')).toBe(false)
})

it('seeds the composer from an existing session prediction without generating another', async () => {
  request.mockResolvedValue({ supported: true, text: 'run the tests' })
  const { result } = renderHook(useAgentPromptSuggestion, { initialProps: { ...initial, busy: false } })
  await act(() => vi.advanceTimersByTimeAsync(0))
  expect(result.current.text).toBe('run the tests')
  expect(request.mock.calls.some(([route]) => route === 'ai.text.generate')).toBe(false)
})

it('does not request predictions when supported is false and aborts when support drops', async () => {
  const { result: unsupportedResult } = renderHook(useAgentPromptSuggestion, {
    initialProps: { ...initial, busy: false, supported: false }
  })
  await act(() => vi.advanceTimersByTimeAsync(300))
  expect(request).not.toHaveBeenCalled()
  expect(unsupportedResult.current.text).toBe('')

  let resolve!: (value: never) => void
  request.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  const { result, rerender } = renderHook(
    (props: typeof initial & { supported: boolean }) => useAgentPromptSuggestion(props),
    { initialProps: { ...initial, supported: true } }
  )
  await complete(rerender as (props: typeof initial) => void, { ...initial, supported: true } as typeof initial)
  rerender({ ...initial, busy: false, supported: false })
  expect(request).toHaveBeenCalledWith(
    'ai.agent.session.abort_prediction',
    expect.objectContaining({ sessionId: 'one', requestId: expect.any(String) })
  )
  await act(async () => resolve({ supported: true, text: 'Late text' } as never))
  expect(result.current.text).toBe('')
})

it('restores the last prediction after A → B → A and keeps Escape scoped to its reply', async () => {
  const open = (sessionId: string) =>
    renderHook(useAgentPromptSuggestion, {
      initialProps: { ...initial, sessionId, busy: false }
    })
  request.mockResolvedValue({ supported: true, text: 'Next for A' })
  const a = open('session-a')
  await act(() => vi.advanceTimersByTimeAsync(0))
  expect(a.result.current.text).toBe('Next for A')
  a.unmount()

  request.mockResolvedValue({ supported: true, text: 'Next for B' })
  const b = open('session-b')
  expect(b.result.current.text).toBe('')
  await act(() => vi.advanceTimersByTimeAsync(0))
  expect(b.result.current.text).toBe('Next for B')
  b.unmount()

  const back = open('session-a')
  expect(back.result.current.text).toBe('Next for A')
  act(() => back.result.current.dismiss())
  back.unmount()
  const dismissed = open('session-a')
  await act(() => vi.advanceTimersByTimeAsync(0))
  expect(dismissed.result.current.text).toBe('')
  dismissed.unmount()
  expect(open('session-b').result.current.text).toBe('Next for B')
  expect(request.mock.calls.filter(([route]) => route === 'ai.agent.session.predict_prompt')).toHaveLength(2)
})

it('hides cached text while editing and drops it when a new turn starts', async () => {
  const { result, rerender } = renderHook(useAgentPromptSuggestion, { initialProps: initial })
  await complete(rerender)
  expect(result.current.text).toBe('Run the relevant tests.')
  rerender({ ...initial, busy: false, blocked: true })
  expect(result.current.text).toBe('')
  rerender({ ...initial, busy: false })
  expect(result.current.text).toBe('Run the relevant tests.')
  rerender(initial)
  expect(result.current.text).toBe('')
  request.mockResolvedValue({ supported: true, text: 'Next reply' })
  await complete(rerender, { ...initial, messages: [reply('answer-2')] })
  expect(result.current.text).toBe('Next reply')
  expect(request.mock.calls.filter(([route]) => route === 'ai.agent.session.predict_prompt')).toHaveLength(2)
})
