import type { ThreadId } from '@cherrystudio/agent-runtime'

import type { BehaviorEvent } from '../core/decisions'
import type { CallKey, GateCall } from '../core/facts'
import type {
  ApprovalAnswer,
  Autonomy,
  CallRef,
  GoalDefaults,
  ModelFacts,
  PermissionMode,
  QuestionAnswer,
  QuestionItem,
  SubagentModelCandidate,
  VerifierVerdict
} from '../core/hostFacts'
import type { ModelContext } from './harness'

/**
 * P1. Authorize the original call against the current plan and host state.
 *
 * @harness durable The host owns policy and re-evaluation. Only the answer is stored in the native task memo.
 * @harness fake Scripted outcomes can wait for an answer or return immediately.
 * @keys The gate binds `remember` to `cherry.approval:<callKey>` for this call.
 * @waits Pending authorization ends when the user responds or the call aborts.
 */
export interface Approvals {
  authorize(
    call: GateCall & { readonly signal: AbortSignal },
    readPlan: () => Promise<boolean>,
    remember: (ask: () => Promise<ApprovalAnswer>) => Promise<ApprovalAnswer>
  ): Promise<Exclude<ApprovalAnswer, { kind: 'recheck' }> | { kind: 'block'; reason: string }>
}

export type QuestionRequest = { readonly call: CallRef; readonly questions: readonly QuestionItem[] }
/**
 * P2. Ask a person questions (AskUserQuestion).
 *
 * @harness durable The tool is replay-safe and memoizes the answer; a crash while waiting asks once more.
 * @harness fake Scripted answers, pending until one is queued.
 * @keys `CallRef` identifies the call; the answer is memoized under `cherry.ask:<callKey>`.
 * @waits Waits for a person until answered or `signal` aborts.
 */
export interface Questions {
  ask(request: QuestionRequest, signal: AbortSignal): Promise<QuestionAnswer>
}

/**
 * P3. Find models by the name a person said; tell what a conversation's model is now: whether it can call tools, its
 * key and the key a child gets by default.
 *
 * @harness durable Cherry resolves model candidates and capabilities. The adapter configures each child.
 * @harness fake A fixed candidate list and one fixed answer for every conversation.
 */
export interface Models {
  find(query: string, thread: ThreadId): Promise<readonly SubagentModelCandidate[]>
  /**
   * The conversation's model now, both keys non-empty. `onOpen` and `/goal` read `supportsTools`: a goal stops on a
   * model without tool calling, and `/goal` neither creates nor resumes one there. The subagent spawn tool and `/goal`
   * fill `CallInputs.models` with this answer before deciding.
   */
  current(
    thread: ThreadId
  ): Promise<Pick<ModelFacts, 'parentModelKey' | 'defaultChildModelKey'> & { readonly supportsTools: boolean }>
}

export type VerifyRequest = {
  readonly thread: ThreadId
  readonly objective: string
  readonly claim: { readonly evidence?: string }
  readonly context: ModelContext
}
/**
 * P4. Judge whether a goal is met.
 *
 * @harness durable The host verifies the claim against the model context and memoizes the verdict for replay.
 * @harness fake Scripted verdicts, pending until one is queued.
 * @keys `cherry.verdict:<callKey>`.
 * @waits The host owns any timeout; the package sets none.
 */
export interface Verifier {
  verify(request: VerifyRequest, signal: AbortSignal): Promise<VerifierVerdict>
}

export type OutputFile = {
  readonly name: string
  readonly content: string
  readonly key: CallKey
  readonly tool: string
}
/**
 * P5. Store an oversized output and return a path the model's read tool can open.
 *
 * @harness durable The host writes a content-addressed file; it is not transactional, so a crash may leave an orphan file.
 * @harness fake An in-memory list; saving a name again returns the same path.
 * @keys `name` is content-addressed by the core's sha256, so both harnesses name one output alike and a rerun is harmless.
 */
export interface OutputStore {
  save(file: OutputFile): Promise<string>
}

/**
 * P7. Tell the host what happened, for display only; results never reach a parent through here.
 *
 * @harness durable The host forwards events to the owning thread.
 * @harness fake Records events in order.
 */
export interface Observation {
  emit(event: BehaviorEvent): void
}

/**
 * P8. Settings read once per decision.
 *
 * @harness durable The host supplies settings on demand.
 * @harness fake A snapshot the test replaces.
 */
export interface Settings {
  goalDefaults(): GoalDefaults
  autonomy(): Autonomy
  permissionMode(thread: ThreadId): PermissionMode
  maxBackground(): number
  offloadThreshold(): number
}

/** The host side (design §6.3). */
export interface HostPorts {
  readonly approvals: Approvals
  readonly questions: Questions
  readonly models: Models
  readonly verifier: Verifier
  readonly outputStore: OutputStore
  readonly observation: Observation
  readonly settings: Settings
}
