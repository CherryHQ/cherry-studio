import type { UIMessageChunk } from 'ai'

import type { UniqueModelId } from '@shared/data/types/model'

export type MultiModelForkBranchStatus = 'queued' | 'forking' | 'running' | 'completed' | 'error' | 'aborted'
export type MultiModelForkRunStatus = 'running' | 'completed' | 'partial_error' | 'aborted'

export interface MultiModelForkBranchState {
  index: number
  modelId: UniqueModelId
  status: MultiModelForkBranchStatus
  sessionId?: string
  assistantMessageId?: string
  replyText?: string
  error?: string
  startedAt?: number
  finishedAt?: number
}

export interface MultiModelForkRunSnapshot {
  runId: string
  sourceSessionId: string
  anchorMessageId: string | null
  status: MultiModelForkRunStatus
  branches: readonly MultiModelForkBranchState[]
  createdAt: number
  finishedAt?: number
}

export type MultiModelForkRunEvent =
  | { type: 'run-started'; runId: string; snapshot: MultiModelForkRunSnapshot }
  | { type: 'branch-forked'; runId: string; index: number; modelId: UniqueModelId; sessionId: string }
  | { type: 'branch-started'; runId: string; index: number; modelId: UniqueModelId; sessionId: string }
  | {
      type: 'branch-chunk'
      runId: string
      index: number
      modelId: UniqueModelId
      sessionId: string
      chunk: UIMessageChunk
    }
  | {
      type: 'branch-settled'
      runId: string
      index: number
      modelId: UniqueModelId
      sessionId?: string
      status: 'completed' | 'error' | 'aborted'
      replyText?: string
      error?: string
    }
  | { type: 'run-completed'; runId: string; snapshot: MultiModelForkRunSnapshot }
