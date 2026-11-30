import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import i18n from '@renderer/i18n/resolver'
import { AGENT_SESSION_GOAL_CACHE_KEY, type AgentSessionGoal } from '@shared/ai/agentSessionGoal'

import { AgentGoalPanel } from '../AgentGoalPanel'

vi.unmock('@renderer/data/hooks/useCache')

const goal: AgentSessionGoal = {
  contextId: 'context',
  status: {
    id: 'goal',
    objective: 'Verify the release checklist',
    phase: 'active',
    canResume: true,
    armed: true,
    roundsStarted: 1,
    maxGoalRounds: 10,
    tokensUsed: 0,
    costUsed: 0,
    runningBackground: 0
  }
}

it('dispatches the declared native commands from the goal bar', async () => {
  await i18n.changeLanguage('en-US')
  const user = userEvent.setup()
  const request = vi.mocked(window.api.ipcApi.request).mockResolvedValue({ ok: true, data: { accepted: true } })
  const sessionId = 'goal-controls'
  const key = AGENT_SESSION_GOAL_CACHE_KEY(sessionId)
  cacheService.setShared(key, goal)
  render(<AgentGoalPanel sessionId={sessionId} active={false} subcommands={['pause', 'resume', 'clear']} />)

  await user.click(screen.getByRole('button', { name: /^Pause$/ }))
  act(() => cacheService.setShared(key, { ...goal, status: { ...goal.status, phase: 'paused', armed: false } }))
  await user.click(screen.getByRole('button', { name: /^Resume$/ }))
  await user.click(screen.getByRole('button', { name: /^Clear$/ }))

  expect(screen.getByText('Verify the release checklist')).toBeVisible()
  expect(request.mock.calls).toEqual(
    ['pause', 'resume', 'clear'].map((command) => [
      'ai.agent.session.run_slash_command',
      { sessionId, contextId: 'context', commandName: 'goal', text: `/goal ${command}` }
    ])
  )
})

it('shows only declared controls that apply to the current goal state', async () => {
  await i18n.changeLanguage('en-US')
  const sessionId = 'goal-command-availability'
  const key = AGENT_SESSION_GOAL_CACHE_KEY(sessionId)
  cacheService.setShared(key, goal)
  const view = render(<AgentGoalPanel sessionId={sessionId} active={false} subcommands={['clear']} />)
  expect(screen.queryByRole('button', { name: /^Pause$/ })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: /^Clear$/ })).toBeVisible()

  view.rerender(<AgentGoalPanel sessionId={sessionId} active={false} subcommands={['pause', 'resume']} />)
  expect(screen.getByRole('button', { name: /^Pause$/ })).toBeVisible()
  expect(screen.queryByRole('button', { name: /^Clear$/ })).not.toBeInTheDocument()

  act(() =>
    cacheService.setShared(key, {
      ...goal,
      status: { ...goal.status, phase: 'blocked', canResume: false, armed: false }
    })
  )
  expect(screen.queryByRole('button', { name: /^Resume$/ })).not.toBeInTheDocument()

  act(() =>
    cacheService.setShared(key, {
      ...goal,
      status: { ...goal.status, phase: 'complete', canResume: false, armed: false }
    })
  )
  view.rerender(<AgentGoalPanel sessionId={sessionId} active={false} subcommands={['pause', 'resume', 'clear']} />)
  expect(screen.getByText('Completed')).toBeVisible()
  expect(screen.getByRole('button', { name: /^Clear$/ })).toBeVisible()
  expect(screen.getAllByRole('button')).toHaveLength(1)
})

it('keeps the goal bar to its objective, phase and controls when the harness reports details', async () => {
  await i18n.changeLanguage('en-US')
  const sessionId = 'native-goal-metrics'
  cacheService.setShared(AGENT_SESSION_GOAL_CACHE_KEY(sessionId), {
    contextId: 'codex-context',
    status: {
      id: 'goal',
      phase: 'active',
      canResume: false,
      objective: 'Verify the deployment',
      roundsStarted: 1,
      maxGoalRounds: 10,
      tokensUsed: 512,
      costUsed: 0.12,
      budget: { tokens: 4000 }
    }
  })
  render(<AgentGoalPanel sessionId={sessionId} active={false} subcommands={['pause', 'resume', 'clear']} />)
  const bar = within(screen.getByRole('region', { name: 'Goal Mode' }))
  expect(bar.getByText('Verify the deployment')).toBeVisible()
  expect(bar.getByText('Active')).toBeVisible()
  expect(bar.getByRole('button', { name: /^Pause$/ })).toBeVisible()
  expect(bar.getByRole('button', { name: /^Clear$/ })).toBeVisible()
  expect(bar.queryByText(/Round|512|4,000|\$0\.12/)).not.toBeInTheDocument()
})
