import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import type { OutputFor } from '@shared/ipc/types'

import { AgentSubscriptionUsage, resetAgentSubscriptionUsageCacheForTest } from '../AgentSubscriptionUsage'

type SubscriptionUsage = OutputFor<'ai.local_agents.subscription_usage'>

const usage = (agentLabel: string, usedRatio: number): SubscriptionUsage => ({
  status: 'available',
  readAt: 1,
  windows: [{ id: '5h', label: agentLabel, usedRatio, resetsAt: Date.UTC(2026, 10, 28) }]
})

beforeEach(async () => {
  resetAgentSubscriptionUsageCacheForTest()
  await i18n.changeLanguage('en-US')
})

afterEach(() => vi.restoreAllMocks())

it('keeps the section hidden while the first lookup is pending and after it reports unsupported', async () => {
  const waiting = Promise.withResolvers<SubscriptionUsage>()
  vi.spyOn(ipcApi, 'request').mockReturnValue(waiting.promise)
  render(<AgentSubscriptionUsage agentId="account-without-quotas" />)

  expect(screen.queryByRole('region', { name: 'Subscription quota' })).not.toBeInTheDocument()
  await act(async () => waiting.resolve({ status: 'unsupported' }))
  expect(screen.queryByRole('region', { name: 'Subscription quota' })).not.toBeInTheDocument()
})

it('shows the model group once and labels each quota bar by its period', async () => {
  vi.spyOn(ipcApi, 'request').mockResolvedValue({
    status: 'available',
    readAt: 1,
    windows: [
      { id: 'five-hour', groupLabel: 'Gemini', label: 'Five Hour Limit', durationMinutes: 300, usedRatio: 0.25 },
      { id: 'week', groupLabel: 'Gemini', label: 'Weekly Limit', durationMinutes: 10080, usedRatio: 0.1 }
    ]
  })
  render(<AgentSubscriptionUsage agentId="antigravity" />)

  expect(await screen.findByRole('heading', { name: 'Gemini' })).toBeVisible()
  expect(screen.getAllByText('Gemini')).toHaveLength(1)
  expect(screen.getByRole('progressbar', { name: 'Gemini · 5 hours' })).toHaveAttribute(
    'aria-valuetext',
    '75% remaining'
  )
  expect(screen.getByRole('progressbar', { name: 'Gemini · Weekly limit' })).toHaveAttribute(
    'aria-valuetext',
    '90% remaining'
  )
})

it('refreshes the quota bar and discards a result that belongs to the previously selected Agent', async () => {
  const waiting = Promise.withResolvers<OutputFor<'ai.local_agents.subscription_usage'>>()
  const request = vi
    .spyOn(ipcApi, 'request')
    .mockResolvedValueOnce(usage('Native five-hour limit', 0.25))
    .mockReturnValueOnce(waiting.promise)
    .mockResolvedValueOnce({ status: 'unsupported' })
  const user = userEvent.setup()
  const { rerender } = render(<AgentSubscriptionUsage key="local-a" agentId="local-a" />)
  const bar = await screen.findByRole('progressbar', { name: 'Native five-hour limit' })
  expect(bar).toHaveAttribute('aria-valuetext', '75% remaining')
  const refresh = screen.getByRole('button', { name: 'Refresh' })
  await user.click(refresh)
  expect(refresh).toBeDisabled()
  expect(bar).toBeVisible()
  expect(request).toHaveBeenLastCalledWith('ai.local_agents.subscription_usage', {
    agentId: 'local-a',
    force: true
  })
  rerender(<AgentSubscriptionUsage key="local-b" agentId="local-b" />)
  await act(async () => waiting.resolve(usage('Old limit', 0.5)))
  expect(screen.queryByRole('progressbar', { name: 'Old limit' })).not.toBeInTheDocument()
  expect(screen.queryByRole('region', { name: 'Subscription quota' })).not.toBeInTheDocument()
})

it('shows cached quota immediately on remount and updates after revalidation resolves', async () => {
  const initial = usage('Cached quota', 0.2)
  const revalidated = usage('Cached quota', 0.6)
  const pendingRevalidate = Promise.withResolvers<SubscriptionUsage>()
  const request = vi
    .spyOn(ipcApi, 'request')
    .mockResolvedValueOnce(initial)
    .mockReturnValueOnce(pendingRevalidate.promise)

  const firstMount = render(<AgentSubscriptionUsage agentId="agent-swr" sessionId="session-1" />)
  expect(await screen.findByRole('progressbar', { name: 'Cached quota' })).toHaveAttribute(
    'aria-valuetext',
    '80% remaining'
  )
  firstMount.unmount()

  render(<AgentSubscriptionUsage agentId="agent-swr" sessionId="session-2" />)
  expect(screen.getByRole('progressbar', { name: 'Cached quota' })).toHaveAttribute('aria-valuetext', '80% remaining')
  expect(request).toHaveBeenLastCalledWith('ai.local_agents.subscription_usage', {
    agentId: 'agent-swr',
    sessionId: 'session-2'
  })

  await act(async () => pendingRevalidate.resolve(revalidated))
  expect(screen.getByRole('progressbar', { name: 'Cached quota' })).toHaveAttribute('aria-valuetext', '40% remaining')
})

it('applies main-process push updates for the matching agent and ignores other agents', async () => {
  let handler: ((payload: { agentId: string; usage: SubscriptionUsage }) => void) | undefined
  vi.spyOn(ipcApi, 'request').mockResolvedValueOnce(usage('Live quota', 0.25))
  vi.spyOn(ipcApi, 'on').mockImplementation((event, cb) => {
    if (event === 'ai.local_agents.subscription_usage_updated') {
      handler = cb as typeof handler
    }
    return () => {}
  })

  render(<AgentSubscriptionUsage agentId="agent-live" />)
  expect(await screen.findByRole('progressbar', { name: 'Live quota' })).toHaveAttribute(
    'aria-valuetext',
    '75% remaining'
  )

  act(() => {
    handler?.({ agentId: 'other-agent', usage: usage('Live quota', 0.9) })
  })
  expect(screen.getByRole('progressbar', { name: 'Live quota' })).toHaveAttribute('aria-valuetext', '75% remaining')

  act(() => {
    handler?.({ agentId: 'agent-live', usage: usage('Live quota', 0.5) })
  })
  expect(screen.getByRole('progressbar', { name: 'Live quota' })).toHaveAttribute('aria-valuetext', '50% remaining')
})

it('triggers a non-forced refresh on window focus', async () => {
  const request = vi
    .spyOn(ipcApi, 'request')
    .mockResolvedValueOnce(usage('Focus quota', 0.25))
    .mockResolvedValueOnce(usage('Focus quota', 0.45))

  render(<AgentSubscriptionUsage agentId="agent-focus" />)
  expect(await screen.findByRole('progressbar', { name: 'Focus quota' })).toHaveAttribute(
    'aria-valuetext',
    '75% remaining'
  )

  await act(async () => {
    window.dispatchEvent(new Event('focus'))
  })
  expect(request).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenLastCalledWith('ai.local_agents.subscription_usage', { agentId: 'agent-focus' })
  expect(await screen.findByRole('progressbar', { name: 'Focus quota' })).toHaveAttribute(
    'aria-valuetext',
    '55% remaining'
  )
})

it('keeps the last quota when a focus revalidation reports unavailable', async () => {
  const request = vi
    .spyOn(ipcApi, 'request')
    .mockResolvedValueOnce(usage('Focus quota', 0.25))
    .mockResolvedValueOnce({ status: 'unavailable' })

  render(<AgentSubscriptionUsage agentId="agent-focus-failure" />)
  const bar = await screen.findByRole('progressbar', { name: 'Focus quota' })
  expect(bar).toHaveAttribute('aria-valuetext', '75% remaining')

  await act(async () => {
    window.dispatchEvent(new Event('focus'))
  })
  expect(request).toHaveBeenCalledTimes(2)
  expect(bar).toBeVisible()
  expect(bar).toHaveAttribute('aria-valuetext', '75% remaining')
})
