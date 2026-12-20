import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import Color from 'color'
import postcss from 'postcss'
import type { ReactNode } from 'react'
import { type Cache, SWRConfig } from 'swr'
import { compile } from 'tailwindcss'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import type { OutputFor } from '@shared/ipc/types'

import { AgentSubscriptionUsage } from '../AgentSubscriptionUsage'

vi.unmock('@cherrystudio/ui')

type SubscriptionUsage = OutputFor<'ai.local_agents.subscription_usage'>

let cache: Cache

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

const usage = (agentLabel: string, usedRatio: number): SubscriptionUsage => ({
  status: 'available',
  readAt: 1,
  windows: [{ id: '5h', label: agentLabel, usedRatio, resetsAt: Date.UTC(2026, 10, 28) }]
})

async function expandUsage() {
  const trigger = await screen.findByRole('button', { name: /Subscription quota/ })
  expect(trigger).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(trigger)
}

function renderUsage(ui: ReactNode) {
  const wrap = (node: ReactNode) => (
    <SWRConfig value={{ provider: () => cache, focusThrottleInterval: 0 }}>{node}</SWRConfig>
  )
  const result = render(wrap(ui))
  return {
    ...result,
    rerender: (next: ReactNode) => result.rerender(wrap(next))
  }
}

beforeEach(async () => {
  cache = new Map()
  await i18n.changeLanguage('en-US')
})

afterEach(() => vi.restoreAllMocks())

it('keeps the section hidden while the first lookup is pending and after it reports unsupported', async () => {
  const waiting = Promise.withResolvers<SubscriptionUsage>()
  vi.spyOn(ipcApi, 'request').mockReturnValue(waiting.promise)
  renderUsage(<AgentSubscriptionUsage agentId="account-without-quotas" />)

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
  renderUsage(<AgentSubscriptionUsage agentId="antigravity" />)
  await expandUsage()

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
  const { rerender } = renderUsage(<AgentSubscriptionUsage key="local-a" agentId="local-a" />)
  await expandUsage()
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

  const firstMount = renderUsage(
    <AgentSubscriptionUsage agentId="agent-swr" sessionId="session-1" cacheKey="route-1" />
  )
  await expandUsage()
  expect(await screen.findByRole('progressbar', { name: 'Cached quota' })).toHaveAttribute(
    'aria-valuetext',
    '80% remaining'
  )
  firstMount.unmount()
  await act(tick)

  renderUsage(<AgentSubscriptionUsage agentId="agent-swr" sessionId="session-2" cacheKey="route-1" />)
  await expandUsage()
  expect(screen.getByRole('progressbar', { name: 'Cached quota' })).toHaveAttribute('aria-valuetext', '80% remaining')
  // SWR schedules background revalidation via requestAnimationFrame when cached data is already present.
  await vi.waitFor(() =>
    expect(request).toHaveBeenLastCalledWith('ai.local_agents.subscription_usage', {
      agentId: 'agent-swr',
      sessionId: 'session-2'
    })
  )

  await act(async () => pendingRevalidate.resolve(revalidated))
  expect(screen.getByRole('progressbar', { name: 'Cached quota' })).toHaveAttribute('aria-valuetext', '40% remaining')
})

it('keeps cached quota visible and revalidates when sessionId changes without remounting', async () => {
  const pendingSwitch = Promise.withResolvers<SubscriptionUsage>()
  const request = vi
    .spyOn(ipcApi, 'request')
    .mockResolvedValueOnce(usage('Switch quota', 0.2))
    .mockReturnValueOnce(pendingSwitch.promise)

  const { rerender } = renderUsage(
    <AgentSubscriptionUsage agentId="agent-switch" sessionId="session-1" cacheKey="route-1" />
  )
  await expandUsage()
  expect(await screen.findByRole('progressbar', { name: 'Switch quota' })).toHaveAttribute(
    'aria-valuetext',
    '80% remaining'
  )

  rerender(<AgentSubscriptionUsage agentId="agent-switch" sessionId="session-2" cacheKey="route-1" />)
  expect(screen.getByRole('progressbar', { name: 'Switch quota' })).toHaveAttribute('aria-valuetext', '80% remaining')
  expect(request).toHaveBeenLastCalledWith('ai.local_agents.subscription_usage', {
    agentId: 'agent-switch',
    sessionId: 'session-2'
  })

  await act(async () => pendingSwitch.resolve(usage('Switch quota', 0.5)))
  expect(screen.getByRole('progressbar', { name: 'Switch quota' })).toHaveAttribute('aria-valuetext', '50% remaining')
})

it('revalidates the visible session on matching main-process push updates and handles unsupported', async () => {
  let handler: ((payload: { agentId: string; usage: SubscriptionUsage }) => void) | undefined
  const request = vi
    .spyOn(ipcApi, 'request')
    .mockResolvedValueOnce(usage('Live quota', 0.25))
    .mockResolvedValueOnce(usage('Live quota', 0.5))
  vi.spyOn(ipcApi, 'on').mockImplementation((event, cb) => {
    if (event === 'ai.local_agents.subscription_usage_updated') {
      handler = cb as typeof handler
    }
    return () => {}
  })

  renderUsage(<AgentSubscriptionUsage agentId="agent-live" sessionId="session-live" />)
  await expandUsage()
  expect(await screen.findByRole('progressbar', { name: 'Live quota' })).toHaveAttribute(
    'aria-valuetext',
    '75% remaining'
  )

  act(() => {
    handler?.({ agentId: 'other-agent', usage: usage('Live quota', 0.9) })
  })
  expect(request).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('progressbar', { name: 'Live quota' })).toHaveAttribute('aria-valuetext', '75% remaining')

  await act(async () => {
    handler?.({ agentId: 'agent-live', usage: usage('Live quota', 0.5) })
  })
  expect(request).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenLastCalledWith('ai.local_agents.subscription_usage', {
    agentId: 'agent-live',
    sessionId: 'session-live'
  })
  expect(screen.getByRole('progressbar', { name: 'Live quota' })).toHaveAttribute('aria-valuetext', '50% remaining')

  await act(async () => {
    handler?.({ agentId: 'agent-live', usage: { status: 'unsupported' } })
  })
  expect(screen.queryByRole('region', { name: 'Subscription quota' })).not.toBeInTheDocument()
})

it('triggers a non-forced refresh on window focus', async () => {
  const request = vi
    .spyOn(ipcApi, 'request')
    .mockResolvedValueOnce(usage('Focus quota', 0.25))
    .mockResolvedValueOnce(usage('Focus quota', 0.45))

  renderUsage(<AgentSubscriptionUsage agentId="agent-focus" />)
  await expandUsage()
  expect(await screen.findByRole('progressbar', { name: 'Focus quota' })).toHaveAttribute(
    'aria-valuetext',
    '75% remaining'
  )

  await act(async () => {
    await tick()
    window.dispatchEvent(new Event('focus'))
    await tick()
  })
  expect(request).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenLastCalledWith('ai.local_agents.subscription_usage', { agentId: 'agent-focus' })
  expect(await screen.findByRole('progressbar', { name: 'Focus quota' })).toHaveAttribute(
    'aria-valuetext',
    '55% remaining'
  )
})

it('allows retry after a forced read settles unavailable during window refocus', async () => {
  const pendingForced = Promise.withResolvers<SubscriptionUsage>()
  const request = vi
    .spyOn(ipcApi, 'request')
    .mockResolvedValueOnce(usage('Manual quota', 0.25))
    .mockReturnValueOnce(pendingForced.promise)
  const user = userEvent.setup()

  renderUsage(<AgentSubscriptionUsage agentId="agent-focus-during-refresh" />)
  await expandUsage()
  expect(await screen.findByRole('progressbar', { name: 'Manual quota' })).toHaveAttribute(
    'aria-valuetext',
    '75% remaining'
  )

  const refresh = screen.getByRole('button', { name: 'Refresh' })
  await user.click(refresh)
  expect(refresh).toBeDisabled()

  await act(async () => {
    await tick()
    window.dispatchEvent(new Event('focus'))
    await tick()
  })
  expect(request).toHaveBeenCalledTimes(2)

  await act(async () => pendingForced.resolve({ status: 'unavailable' }))
  expect(screen.getByRole('status')).toHaveTextContent('Unable to load subscription usage')
  request.mockResolvedValueOnce(usage('Restored quota', 0.1))
  await user.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByRole('progressbar', { name: 'Restored quota' })).toBeVisible()
  expect(request).toHaveBeenLastCalledWith('ai.local_agents.subscription_usage', {
    agentId: 'agent-focus-during-refresh',
    force: true
  })
})

it('isolates cached snapshots by route and ignores sibling pushes while a route read is pending', async () => {
  let handler: ((payload: { agentId: string; usage: SubscriptionUsage }) => void) | undefined
  const pendingRouteB = Promise.withResolvers<SubscriptionUsage>()
  const request = vi
    .spyOn(ipcApi, 'request')
    .mockResolvedValueOnce(usage('Route A quota', 0.2))
    .mockReturnValueOnce(pendingRouteB.promise)
    .mockResolvedValueOnce(usage('Route B quota', 0.4))
  vi.spyOn(ipcApi, 'on').mockImplementation((event, cb) => {
    if (event === 'ai.local_agents.subscription_usage_updated') {
      handler = cb as typeof handler
    }
    return () => {}
  })

  const first = renderUsage(<AgentSubscriptionUsage agentId="agent-multi" sessionId="session-a" cacheKey="route-a" />)
  await expandUsage()
  expect(await screen.findByRole('progressbar', { name: 'Route A quota' })).toHaveAttribute(
    'aria-valuetext',
    '80% remaining'
  )
  first.unmount()

  renderUsage(<AgentSubscriptionUsage agentId="agent-multi" sessionId="session-b" cacheKey="route-b" />)
  expect(screen.queryByRole('progressbar', { name: 'Route A quota' })).not.toBeInTheDocument()
  expect(screen.queryByRole('region', { name: 'Subscription quota' })).not.toBeInTheDocument()

  // Sibling push while route-b read is in flight must not overwrite or discard route-b's pending read.
  act(() => {
    handler?.({ agentId: 'agent-multi', usage: usage('Route A quota', 0.9) })
  })
  expect(request).toHaveBeenCalledTimes(2)

  await act(async () => pendingRouteB.resolve(usage('Route B quota', 0.3)))
  await expandUsage()
  expect(screen.getByRole('progressbar', { name: 'Route B quota' })).toHaveAttribute('aria-valuetext', '70% remaining')

  // Subsequent push while idle revalidates session-b instead of applying route-a's payload.
  await act(async () => {
    handler?.({ agentId: 'agent-multi', usage: usage('Route A quota', 0.95) })
  })
  expect(request).toHaveBeenLastCalledWith('ai.local_agents.subscription_usage', {
    agentId: 'agent-multi',
    sessionId: 'session-b'
  })
  expect(screen.getByRole('progressbar', { name: 'Route B quota' })).toHaveAttribute('aria-valuetext', '60% remaining')
})

it('clears cached quota on verified unavailable result and preserves it on IPC rejection', async () => {
  const request = vi
    .spyOn(ipcApi, 'request')
    .mockResolvedValueOnce(usage('Focus quota', 0.25))
    .mockRejectedValueOnce(new Error('IPC transient error'))
    .mockResolvedValueOnce({ status: 'unavailable' })

  const view = renderUsage(<AgentSubscriptionUsage agentId="agent-focus-mismatch" />)
  await expandUsage()
  const bar = await screen.findByRole('progressbar', { name: 'Focus quota' })
  expect(bar).toHaveAttribute('aria-valuetext', '75% remaining')

  // IPC rejection keeps the last cached quota on screen.
  await act(async () => {
    await tick()
    window.dispatchEvent(new Event('focus'))
    await tick()
  })
  expect(request).toHaveBeenCalledTimes(2)
  expect(bar).toBeVisible()
  expect(bar).toHaveAttribute('aria-valuetext', '75% remaining')

  // Main-reported unavailable (e.g. verified account mismatch) replaces and clears the snapshot.
  await act(async () => {
    await tick()
    window.dispatchEvent(new Event('focus'))
    await tick()
  })
  expect(request).toHaveBeenCalledTimes(3)
  expect(screen.queryByRole('progressbar', { name: 'Focus quota' })).not.toBeInTheDocument()
  expect(screen.getByRole('status')).toHaveTextContent('Unable to load subscription usage')

  // Remounting does not resurrect the cleared snapshot.
  view.unmount()
  vi.spyOn(ipcApi, 'request').mockReturnValueOnce(Promise.withResolvers<SubscriptionUsage>().promise)
  renderUsage(<AgentSubscriptionUsage agentId="agent-focus-mismatch" />)
  expect(screen.queryByRole('progressbar', { name: 'Focus quota' })).not.toBeInTheDocument()
  expect(screen.getByRole('status')).toHaveTextContent('Unable to load subscription usage')
})

it('sorts shorter duration windows before weekly windows and displays group count', async () => {
  vi.spyOn(ipcApi, 'request').mockResolvedValue({
    status: 'available',
    readAt: 1,
    windows: [
      { id: 'week', groupLabel: 'Gemini', label: 'Weekly Limit', durationMinutes: 10080, usedRatio: 0.07 },
      { id: 'five-hour', groupLabel: 'Gemini', label: 'Five Hour Limit', durationMinutes: 300, usedRatio: 0.06 },
      { id: 'claude-5h', groupLabel: 'Claude/GPT', label: 'Five Hour Limit', durationMinutes: 300, usedRatio: 0 }
    ]
  })

  renderUsage(<AgentSubscriptionUsage agentId="antigravity" />)
  await expandUsage()

  const bars = await screen.findAllByRole('progressbar')
  expect(bars.map((bar) => bar.getAttribute('aria-label'))).toEqual([
    'Gemini · 5 hours',
    'Gemini · Weekly limit',
    'Claude/GPT · 5 hours'
  ])
  expect(screen.getByText('2')).toBeVisible()
})

function quotaColor(value: string, tokens: Map<string, string>): ReturnType<typeof Color> {
  const token = /^var\((--[\w-]+)\)$/.exec(value)
  if (token) return quotaColor(tokens.get(token[1]) ?? token[1], tokens)
  const mix = /^color-mix\(in oklab, (.+) ([\d.]+)%, transparent\)$/.exec(value)
  if (mix) {
    const color = quotaColor(mix[1], tokens)
    return color.alpha((color.alpha() * Number(mix[2])) / 100)
  }
  const oklch = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)$/.exec(value)
  if (!oklch) return Color(value)
  const [, lightness, chroma, hue] = oklch.map(Number)
  const a = chroma * Math.cos((hue * Math.PI) / 180)
  const b = chroma * Math.sin((hue * Math.PI) / 180)
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3
  const channels = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
  ].map((channel) => 255 * (channel <= 0.0031308 ? 12.92 * channel : 1.055 * channel ** (1 / 2.4) - 0.055))
  return Color.rgb(channels).alpha(Number(oklch[4] ?? 1))
}

it.each(['dark', 'light'])('keeps the low quota balance at 4.5:1 in %s mode with the countdown open', async (mode) => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 27))
  vi.spyOn(ipcApi, 'request').mockResolvedValue({
    status: 'available',
    readAt: 1,
    windows: [
      {
        id: 'codex:primary',
        groupLabel: 'Codex',
        label: 'Codex',
        usedRatio: 0.95,
        durationMinutes: 300,
        resetsAt: Date.UTC(2026, 10, 28)
      }
    ]
  })
  renderUsage(<AgentSubscriptionUsage agentId="low-quota" />)
  await expandUsage()
  const balance = await screen.findByText('5%', { exact: true })
  const chip = balance.closest('[tabindex]')!
  await userEvent.setup().hover(balance)
  expect(await screen.findByRole('tooltip')).toHaveTextContent('Resets in')

  // jsdom doesn't render Tailwind hover styles. Check the generated colors on the Overview popover.
  const compiler = await compile("@import './packages/ui/src/styles/theme.css'; @tailwind utilities;", {
    base: process.cwd(),
    async loadStylesheet(id, base) {
      const path = resolve(base, id)
      return { path, base: dirname(path), content: await readFile(path, 'utf8') }
    }
  })
  const css = postcss.parse(compiler.build([...chip.classList, ...balance.classList]))
  const tokens = new Map<string, string>()
  for (const selector of mode === 'dark' ? [':root', '.dark'] : [':root']) {
    css.walkRules(selector, (rule) => {
      rule.walkDecls(/^--/, (decl) => {
        tokens.set(decl.prop, decl.value)
      })
    })
  }
  const surface = quotaColor('var(--popover)', tokens)
  let ink = 'var(--foreground)'
  css.walkDecls('color', (decl) => {
    ink = decl.value
  })
  const foreground = quotaColor(ink, tokens)
  expect(foreground.red()).toBeGreaterThan(Math.max(foreground.green(), foreground.blue()))
  const tints = { rest: 'transparent', hover: '' }
  css.walkDecls('background-color', (decl) => {
    const hover = decl.parent?.type === 'rule' && decl.parent.selector.endsWith(':hover')
    tints[hover ? 'hover' : 'rest'] = decl.value
  })
  // The chip must still react to hover, otherwise this proves nothing about the hover state.
  expect(tints.hover).not.toBe('')
  for (const [state, value] of Object.entries(tints)) {
    const tint = quotaColor(value || tints.rest, tokens)
    expect.soft(foreground.contrast(surface.mix(tint.alpha(1), tint.alpha())), state).toBeGreaterThanOrEqual(4.5)
  }
})

it('shows reset countdown on hover, handles elapsed resets, and refreshes countdown on re-hover', async () => {
  let now = Date.UTC(2026, 11, 17, 10, 0, 0)
  vi.spyOn(Date, 'now').mockImplementation(() => now)

  vi.spyOn(ipcApi, 'request').mockResolvedValue({
    status: 'available',
    readAt: 1,
    windows: [
      {
        id: '5h',
        groupLabel: 'Gemini',
        label: 'Five Hour Limit',
        durationMinutes: 300,
        usedRatio: 0.06,
        resetsAt: now + (2 * 60 + 30) * 60_000
      },
      {
        id: 'week',
        groupLabel: 'Gemini',
        label: 'Weekly Limit',
        durationMinutes: 10080,
        usedRatio: 0.07,
        resetsAt: now + (5 * 24 + 3) * 60 * 60_000
      },
      {
        id: 'elapsed',
        groupLabel: 'Claude/GPT',
        label: 'Five Hour Limit',
        durationMinutes: 300,
        usedRatio: 0.5,
        resetsAt: now - 1000
      }
    ]
  })

  const user = userEvent.setup()
  renderUsage(<AgentSubscriptionUsage agentId="antigravity" />)
  await expandUsage()

  const fiveHourBar = await screen.findByRole('progressbar', { name: 'Gemini · 5 hours' })
  const weeklyBar = screen.getByRole('progressbar', { name: 'Gemini · Weekly limit' })
  const elapsedBar = screen.getByRole('progressbar', { name: 'Claude/GPT · 5 hours' })

  await user.hover(fiveHourBar)
  await vi.waitFor(() => expect(screen.getByRole('tooltip')).toHaveTextContent('Resets in 2h 30m'))

  now += 15 * 60_000
  await user.unhover(fiveHourBar)
  await user.hover(fiveHourBar)
  await vi.waitFor(() => expect(screen.getByRole('tooltip')).toHaveTextContent('Resets in 2h 15m'))

  await user.unhover(fiveHourBar)
  await user.hover(weeklyBar)
  await vi.waitFor(() => expect(screen.getByRole('tooltip')).toHaveTextContent('Resets in 5d 2h'))

  await user.unhover(weeklyBar)
  await user.hover(elapsedBar)
  await vi.waitFor(() => expect(screen.getByRole('tooltip')).toHaveTextContent('Resetting soon'))

  await act(async () => {
    await i18n.changeLanguage('zh-CN')
  })
  await user.unhover(elapsedBar)
  await user.hover(fiveHourBar)
  await vi.waitFor(() => expect(screen.getByRole('tooltip')).toHaveTextContent('2小时15分钟后重置'))
})

it('refreshes the remaining percentage without opening the group', async () => {
  vi.spyOn(ipcApi, 'request').mockResolvedValueOnce(usage('Weekly', 0.3)).mockResolvedValueOnce(usage('Weekly', 0.32))
  renderUsage(<AgentSubscriptionUsage agentId="closed" />)
  expect(await screen.findByText('70% remaining')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByText('68% remaining')).toBeVisible()
  expect(screen.getByRole('button', { name: /Subscription quota/ })).toHaveAttribute('aria-expanded', 'false')
})

it('leaves no empty quota group after an empty response', async () => {
  const waiting = Promise.withResolvers<SubscriptionUsage>()
  vi.spyOn(ipcApi, 'request').mockReturnValue(waiting.promise)
  renderUsage(<AgentSubscriptionUsage agentId="empty" />)
  await act(async () => waiting.resolve({ status: 'available', windows: [], balances: [], readAt: 1 }))
  expect(screen.queryByRole('region', { name: 'Subscription quota' })).toBeNull()
})

it('opens an unavailable quota automatically and folds after a successful retry', async () => {
  vi.spyOn(ipcApi, 'request')
    .mockResolvedValueOnce({ status: 'unavailable' })
    .mockResolvedValueOnce(usage('Weekly', 0.3))
  renderUsage(<AgentSubscriptionUsage agentId="retry" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('70% remaining')).toBeVisible()
  expect(screen.getByRole('button', { name: /Subscription quota/ })).toHaveAttribute('aria-expanded', 'false')
})
