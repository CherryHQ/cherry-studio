import { act, render, screen } from '@testing-library/react'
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

it('dispatches goal controls from the collapsed bar without expanding it', async () => {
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

  expect(screen.getByRole('button', { expanded: false, name: /Verify the release checklist/ })).toBeVisible()
  expect(request.mock.calls).toEqual(
    ['pause', 'resume', 'clear'].map((command) => [
      'ai.agent.session.run_slash_command',
      { sessionId, contextId: 'context', commandName: 'goal', text: `/goal ${command}` }
    ])
  )
})

it('shows only declared controls that apply to the current goal state', async () => {
  await i18n.changeLanguage('en-US')
  const user = userEvent.setup()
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
  await user.click(screen.getByRole('button', { expanded: false, name: /Verify the release checklist/ }))
  expect(screen.getByRole('button', { expanded: true, name: /Completed/ })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Start new goal' })).not.toBeInTheDocument()
})

it('renders native token accounting and only offers commands supported by the harness', async () => {
  await i18n.changeLanguage('en-US')
  const user = userEvent.setup()
  const sessionId = 'native-goal-metrics'
  cacheService.setShared(AGENT_SESSION_GOAL_CACHE_KEY(sessionId), {
    contextId: 'codex-context',
    status: {
      id: 'goal',
      phase: 'active',
      canResume: false,
      objective: 'Verify the deployment',
      tokensUsed: 512,
      budget: { tokens: 4000 }
    }
  })
  render(<AgentGoalPanel sessionId={sessionId} active={false} subcommands={['pause', 'resume', 'clear']} />)
  await user.click(screen.getByRole('button', { name: /Verify the deployment/ }))
  expect(screen.getByRole('button', { name: /^Pause$/ })).toBeVisible()
  expect(screen.getByText('4,000 Tokens')).toBeVisible()
  expect(screen.queryByText(/Round (?:undefined|0)/)).not.toBeInTheDocument()
  expect(screen.queryByText(/Automatic continuation/)).not.toBeInTheDocument()
  for (const name of ['Edit', 'Round limit', 'Budget'])
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
})
