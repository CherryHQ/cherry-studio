import type { RuntimeForkCheckpoint } from '@data/services/agentSessionForkContract'

export interface RuntimeForkInput {
  sourceSessionId: string
  sourceBackendId?: string
  sourceContextId?: string
  isContextHead?: boolean
  checkpoint: RuntimeForkCheckpoint
  checkpoints: RuntimeForkCheckpoint[]
  targetSessionId: string
  targetCwd: string
  artifactDirectory: string
  signal: AbortSignal
  recordNativePreparation?(contextId: string): Promise<void>
}

export interface RuntimeForkResult {
  contextId?: string
  resumeToken: string
  checkpoints: RuntimeForkCheckpoint[]
  publish: Array<{ source: string; target: string }>
  strictContextTail?: boolean
}

export class AgentSessionForkError extends Error {
  constructor(
    readonly reason: string,
    message: string = reason
  ) {
    super(message)
    this.name = 'AgentSessionForkError'
  }
}
