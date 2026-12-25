export interface AgentGoalStatus {
  id: string
  objective: string
  phase: 'active' | 'paused' | 'blocked' | 'complete'
  canResume: boolean
  armed?: boolean
  roundsStarted?: number
  maxGoalRounds?: number
  tokensUsed?: number
  costUsed?: number
  budget?: { tokens?: number; usd?: number }
  runningBackground?: number
  lastStop?: { code: string; message?: string }
}

export interface AgentSessionGoal {
  contextId: string
  status: AgentGoalStatus
}

export const AGENT_SESSION_GOAL_CACHE_KEY = (sessionId: string) => `agent.session.goal.${sessionId}` as const
