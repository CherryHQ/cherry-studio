import type { GoalStatus } from '../decisions'
import type { ConversationFacts } from '../facts'
import { runningBackground } from '../subagents/subagentLedger'
import { currentGoal, goalUsage } from './goalHistory'
import { hasCapacity } from './goalState'

export function projectGoalStatus(facts: Pick<ConversationFacts, 'history' | 'children'>): GoalStatus | null {
  const goal = currentGoal(facts.history)
  if (!goal) return null
  const usage = goalUsage(facts, goal.id)
  const { id, objective, phase, armed, roundsStarted, maxGoalRounds, budget, lastStop } = goal
  return {
    id,
    objective,
    phase,
    armed,
    canResume: phase !== 'complete' && hasCapacity(goal, usage),
    roundsStarted,
    maxGoalRounds,
    budget,
    lastStop,
    tokensUsed: usage.tokens,
    costUsed: usage.usd,
    runningBackground: runningBackground(facts).length
  }
}
