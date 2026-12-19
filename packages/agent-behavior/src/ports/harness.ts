import type { ItemId, JsonValue, ThreadId } from '@cherrystudio/agent-runtime'

import type { Effect, JobKind, JobSpec, Step, StopCause, TurnInput } from '../core/decisions'
import type { CallKey, ConversationFacts, GateCall, GateFacts, RunEndFacts, ToolResultFact } from '../core/facts'
import type { Key } from '../core/keys'

export type ModelContext = readonly {
  readonly role: 'system' | 'user' | 'assistant' | 'toolResult'
  readonly content: string | readonly { readonly type: string }[]
}[]

export type TransactResult<R extends JsonValue> = {
  readonly result: R
  /** The step's effects, for the caller to run in order after the commit. */
  readonly effects: readonly Effect[]
  /** Children this commit created, by the key of their spawn-child operation. */
  readonly spawned: readonly { readonly key: Key; readonly child: ThreadId }[]
}

/**
 * H1. See what happened, decide, and commit the writes the decision asks for, together.
 *
 * @harness durable `api.commit` in tools, `runtime.commit` in jobs, `Conversation.commit` in host entries: scan entries
 * (full lineage) and read documents first, then call `decide`, then write; records are `tx.appendEntry` with
 * `{ kind, data }`; `ensure-job` is `tx.createTask`.
 * @harness fake An in-memory log behind one lock; a throwing `decide` or an operation that cannot apply writes nothing.
 * @keys Every operation carries a key. Applied keys show in `keysSeen` of the thread they landed on: records and quiet
 * inputs as `data.key`, a spawn through the parent's run record and the child's origin record, a job on the transacting
 * thread while the job lives. Callers drop operations whose key is already seen.
 */
export interface Ledger {
  /** Full-lineage facts of `thread`. */
  read(thread: ThreadId): Promise<ConversationFacts>
  /**
   * Reads `thread`'s facts, calls `decide` synchronously, applies its operations in one commit and returns the result
   * and effects. Rejects, writing nothing, when `decide` throws or an operation cannot apply (an unknown thread, or
   * `append-quiet` on a conversation that is not idle). A `spawn-child` with `fork` always reports a new conversation id
   * in `spawned`, never `fork.from` itself.
   */
  transact<R extends JsonValue>(
    thread: ThreadId,
    decide: (facts: ConversationFacts) => Step<R>
  ): Promise<TransactResult<R>>
  /** What the model would see next on `thread`, including a compaction summary, for the verifier. */
  modelContext(thread: ThreadId): Promise<ModelContext>
}

export type StartResult = 'started' | 'queued' | 'busy'
export type RetractResult = 'withdrawn' | 'already-started' | 'settled' | 'not-found'
/**
 * H2. Give the agent a turn, take back one that has not started, stop the current one or only the one a stop names.
 *
 * @harness durable `submit({ type: 'input', whenBusy: 'reject', entry: { kind, data: { ...data, key } }, requestId: key })`:
 * `ConversationBusy` is 'busy'; an idle conversation with inbox items queues the input behind them; `retract` aborts the
 * submission; `stop` is `conversation(id).abort()`, except before resume (H12), where it is
 * `Harness.abortTask(pi.live.run.taskId)` plus `abortSubmission` for each queued input, neither of which enables
 * scheduling; with `turn`, it first checks that the latest run, `pi.live.run` or else the last one, began with that
 * entry.
 * @harness fake A per-thread inbox in front of the scripted model, with Durable's admission rules; `stop` with `turn`
 * acts only while the thread's latest run began with that entry.
 * @keys The key is the request id: the same key returns the original admission and never adds a second input; a
 * 'busy' answer records nothing, so the key stays usable; a withdrawn key is spent. `stop` takes no key: `turn` names
 * the run it may stop, so repeating a stop never reaches a later turn.
 * @waits `stop` resolves once the conversation is idle, or at once when its `turn` is no longer the latest run. Before
 * resume (H12) it ends the run a restart interrupted as aborted before any resumed work and may resolve as soon as that
 * mark is durable; until resume the stopped run and its foreground children may still appear active in the facts, so
 * `onOpen` must not decide on facts read after its own stop.
 */
export interface Turns {
  /** 'started' when idle; 'queued' behind inbox items a failed run left; 'busy', recording nothing, while a run is active. */
  start(thread: ThreadId, input: TurnInput, key: Key): Promise<StartResult>
  retract(thread: ThreadId, key: Key): Promise<RetractResult>
  /**
   * Aborts the active run, and the foreground children its tool calls own, and withdraws queued input. With `turn`,
   * only while the conversation's latest run, active or ended, is the one that began with entry `turn`; once a later
   * run has begun it does nothing. A child's completed foreground run gives this turn no ownership of later child runs.
   */
  stop(thread: ThreadId, cause: StopCause, turn?: ItemId): Promise<void>
}

/** The run that consumed the message, or the active/prospective run when cancellation withdrew it. */
export type MessageResult = { readonly run: number; readonly status: 'started' | 'queued' | 'withdrawn' }
/**
 * H3. Message a child, wait for its answer, stop it.
 *
 * A message joins a running child at its next input boundary. If that run completes before taking it, the message
 * starts or joins a subsequent run. Normal completion never withdraws it. `message` returns the run that actually
 * took the input: 'started' if the input began that run, 'queued' if it joined one. Cancellation withdraws an
 * unconsumed message, including a foreground child's first input sent after its owning tool call aborted.
 * `ChildFacts.runUsage` partitions usage by run. Before a message starts a run, the child's last assistant entry's
 * open calls receive `INTERRUPTED_CALL_RESULT` with `isError: true`, unless that entry failed or was aborted.
 * Background continuation keeps the child id and native history. `message` never forks or aliases the child.
 *
 * @harness durable Submit with `whenBusy: 'steer'` and `requestId: key`; native admission and final-boundary handling
 * determine which run takes the input. The adapter aborts unconsumed input when its calling tool task aborts.
 * `awaitAnswer` looks up the submission by request id and waits for its answer. A completed foreground child's
 * immutable owner prevents independent continuation. Reject it before recording or starting another run.
 * @harness fake Queue for the next input boundary, carrying pending messages past normal completion; cancellation
 * withdraws them. A foreground child's first input after its owning call aborted starts nothing. `awaitAnswer`
 * follows the input's actual run; `stop` acts only on the named active run.
 * @keys The same message key returns the original result and adds no input, even after its run ended. A message
 * keeps its request key across a run boundary. `awaitAnswer` follows that key, not the run observed before sending.
 * @waits `message` resolves when input starts or joins a run, or cancellation withdraws it. `awaitAnswer` waits for
 * that input's run to end; a withdrawn message answers with the end of `run`. `stop` resolves when its run ends or
 * immediately if it is no longer active.
 */
export interface Helpers {
  /**
   * Message a child; normal completion carries unconsumed input forward. `reservedRun` is a minimum for a new run,
   * preserving numbering after a recorded run never started; it never restricts a message to an active run.
   */
  message(child: ThreadId, input: TurnInput, key: Key, reservedRun?: number): Promise<MessageResult>
  awaitAnswer(child: ThreadId, run: number, key: Key): Promise<RunEndFacts>
  /**
   * Stops run `run` of `child` if it is the child's active run, otherwise does nothing; a later step re-decides from
   * fresh facts.
   */
  stop(child: ThreadId, run: number): Promise<void>
}

export type JobHandler = (ports: BoundPorts, job: JobSpec) => Promise<void>
/**
 * H4. Finish what a call started after it returns, across restarts.
 *
 * @harness durable One `cherry.job` task definition, owned by the conversation, `background: true`, with
 * `abandonOnRestart` for 'abandon' jobs; its single phase runs the handler, which reruns safely because every step is
 * keyed. Jobs are deduplicated by op key, never by kind; an 'abandon' job created before a reopen counts as ended from
 * that reopen on, although Durable marks it only once scheduling resumes.
 * @harness fake An in-memory job table; on restart 'abandon' jobs are dropped before any `onOpen` and 'resume' jobs
 * rerun from the start after it.
 * @keys Only the `ensure-job` operation creates a job; its key stays in `keysSeen` while the job lives and leaves when
 * it finishes, fails or is abandoned. A restart abandons an `'abandon'` job from the reopen on, before `onOpen`, and
 * resumes a `'resume'` job. A key whose job ended creates a new job. The idle driver's key is
 * `keys.idleDriver(thread, n)`, where `n` counts the thread's `idle-driver-exit` records (`idleDriverGeneration`): the
 * driver's final decide, the one that decides it stops, writes its exit record under `keys.idleDriverExit(thread, n)`
 * in that same transaction. An ensure committed before that transaction is seen by the decide, so the driver goes on;
 * one committed after it computes `n + 1` and creates a new job, so no wakeup is lost.
 */
export interface Jobs {
  /** Called during install. */
  register(kind: JobKind, handler: JobHandler): void
}

/**
 * H5. Wait until a conversation has no run, or until an input submitted under a key has run to its end; waiting keeps
 * no state.
 *
 * @harness durable `untilIdle` reads `pi.live.run` in a commit; while it exists, `waitForTask(pi.live.run.taskId)` and
 * read it again. A run hands over to a new generation task after every tool round, and queued input starts the next
 * run in the commit that ends this one, so the wait loops until `pi.live.run` is gone. `untilDone` refetches the
 * submission by request id and waits the same way for the run it joined. Both are re-established when a phase reruns.
 * @harness fake Resolved by the fake's run loop: `untilIdle` once the thread has no active run, `untilDone` once the
 * submission settled or was withdrawn.
 * @keys `untilDone` takes the key `Turns.start` was called with, the input's request id.
 * @waits `untilIdle` resolves at once when no run is active, even while inputs a failed run left are still queued
 * (`LiveFacts.leftoverInputs`). `untilDone` resolves once the input submitted under `key` has run to its end in
 * whatever run it joined, after any inputs queued before it; at once when it was withdrawn, or when nothing was
 * submitted under `key` (a 'busy' start records nothing).
 */
export interface Waits {
  untilIdle(thread: ThreadId): Promise<void>
  untilDone(thread: ThreadId, key: Key): Promise<void>
}

/**
 * H6. Remember an answer from a person or a model so a restart never asks again.
 *
 * @harness durable `api.memo(name, candidate)`: persistent, first writer wins; hooks and tasks share one namespace,
 * hence the `cherry.` prefix.
 * @harness fake A map that survives simulated restarts.
 * @keys Names are memo keys from `core/keys.ts` (`cherry.approval:`, `cherry.ask:`, `cherry.verdict:`, `cherry.summary:`).
 */
export interface Memory {
  /** Returns the stored value, or runs `produce` and stores what it resolves to; a rejection stores nothing. */
  remember<T extends JsonValue>(name: Key, produce: () => Promise<T>): Promise<T>
}

/**
 * H7. Read the time. Nothing mints ids; ids derive from keys.
 *
 * @harness durable `Date.now()` in the adapter.
 * @harness fake A fixed clock that always reads 0.
 */
export interface Clock {
  /** Whole milliseconds since the epoch, non-decreasing. */
  now(): number
}

export interface ToolCall {
  readonly key: CallKey
  readonly thread: ThreadId
  readonly args: JsonValue
  readonly signal: AbortSignal
}
export type ToolOutcome = ToolResultFact
export interface ToolDefinition {
  readonly name: string
  readonly description: string
  readonly schema: JsonValue
  /** After a crash a 'safe' call reruns; an 'unsafe' one gets an interrupted result. */
  readonly replay: 'safe' | 'unsafe'
  readonly executionMode: 'parallel' | 'sequential'
  /**
   * `'parent-only'` tools are not registered in child conversations. Adapters filter a child's tools by this field only,
   * never by tool name.
   */
  readonly availability: 'all' | 'parent-only'
  run(call: ToolCall, ports: BoundPorts): Promise<ToolOutcome>
}
/**
 * H8. Put the package's tools on the harness.
 *
 * @harness durable Tools of an extension installed through `HarnessOptions.registry`, declaring `replay` and `callers: ['model']`.
 * @harness fake Called by the fake's run loop, which applies Durable's replay rules after a restart.
 */
export interface Tools {
  /** Called during install. */
  register(tool: ToolDefinition): void
}

export type GateVerdict = { readonly block?: string; readonly args?: JsonValue }
/** Read the current plan on each review, even when a call has been waiting for consent. */
export type GatePorts = Pick<HarnessPorts, 'memory'> & { readPlan(): Promise<boolean> }
export interface GateHandlers {
  /**
   * Block the call (the reason becomes its error result) or rewrite its arguments. `call.signal` aborts when the call's
   * turn stops, and whatever `before` waits for (a person's approval) is withdrawn then.
   */
  before(call: GateCall & { readonly signal: AbortSignal }, facts: GateFacts, ports: GatePorts): Promise<GateVerdict>
  /**
   * Replace the result, or keep it by returning `undefined`. `call` is the call `before` saw, `nested` included, with
   * the arguments it ran with.
   */
  after(call: GateCall, result: ToolResultFact): Promise<ToolResultFact | undefined>
}
/**
 * H9. Before a call runs, ask the rules whether to allow it or change its arguments; after it ran, whether to replace
 * its result.
 *
 * @harness durable `beforeTool` reads goal-round calls and supplies a live plan reader from the history fold. The tool task supplies
 * the abort signal. `afterTool` applies any replacement result.
 * @harness fake Called by the run loop with facts computed from its log; the window is kept in memory; the signal is
 * the run's abort signal.
 * @keys The call key is `callKeyOf` applied to Durable's tool task id.
 * History carries the same key as `callKey` on the call and on its result; approvals are memoized under
 * `cherry.approval:<callKey>`.
 * @waits `before` may wait for a person through the host's `Approvals` until `call.signal` aborts; on Durable a crash
 * while waiting asks again.
 */
export interface ToolGate {
  /** Called during install. */
  register(handlers: GateHandlers): void
}

export type RequestAllowance = { readonly ok: true } | { readonly ok: false; readonly text: string }
export interface RequestMeterHandler {
  /**
   * `requestsInRun` counts the requests this run already made, compaction requests included. `lineage` is `'child'`
   * for a conversation spawned as a child and `'root'` otherwise.
   */
  allow(thread: ThreadId, requestsInRun: number, lineage: 'root' | 'child'): RequestAllowance
}
/**
 * H11. Refuse a child's next model request once its run reached the cap.
 *
 * Every conversation's requests are metered, each with its lineage, so the cap applies to children only.
 *
 * @harness durable The model bridge counts per session id, rebuilt from the run's entries, and fails a refused request
 * with a non-retryable `quota exceeded` error; the adapter reports such a child run as `limit_reached`. A conversation
 * with a parent is `'child'`.
 * @harness fake Counts the scripted model's requests per run; a refusal ends the run with an error carrying its text. A
 * spawned conversation is `'child'`.
 */
export interface RequestMeter {
  /** Called during install. */
  register(handler: RequestMeterHandler): void
}

export interface LifecycleHandlers {
  onOpen(thread: ThreadId, open: { readonly reopened: boolean }, ports: BoundPorts): Promise<void>
  /** A committed child's native session failed to open; runs before that commit's jobs start. */
  onChildOpenFailed?(parent: ThreadId, child: ThreadId, error: string, ports: BoundPorts): Promise<void>
  onCompacted(thread: ThreadId, ports: BoundPorts): Promise<void>
}
/**
 * H12. Let the package settle a conversation when it opens and after it is compacted.
 *
 * On reopen the harness restores every conversation with its runs and jobs, and `onOpen` decides what to stop; the
 * rules stay in the package. `onOpen` calls only `ledger.*`, `turns.stop`, `helpers.stop` and `clock.now`: no submits,
 * no waits.
 * Stop before resume: a run a restart interrupted, stopped from `onOpen`, ends as aborted before any resumed work (no
 * open call reruns, no further model request), and the stop may resolve as soon as that mark is durable. Until resume
 * the stopped run and its foreground children may still appear active in the facts, so `onOpen` must not decide on
 * facts read after its own stop. No conversation's interrupted run resumes before its own `onOpen` has run.
 *
 * Each runtime owns compaction and its summary. Every native summary request is metered individually, and reported
 * usage is attributed to the initiating goal and child run even when compaction outlives that run.
 *
 * `onCompacted` schedules the idle driver so the status lands only when the conversation is idle.
 *
 * @harness durable The host calls `onOpen` for every conversation after `Harness.open` and `inspect()` and before
 * `resume()`. Stops there only mark (`abortTask`, `abortSubmission`), because `abort()`, `submit` and the waits enable
 * scheduling; compaction completion is observed through a watch.
 * @harness fake `onOpen` at creation and, on every restart, for every conversation before any resumed run or job,
 * with ports that reject every method outside the list above; a stop there only marks the restored run, which resume
 * ends as aborted, and a job ensured there starts after the last `onOpen`.
 */
export interface Lifecycle {
  /** Called during install. */
  register(handlers: LifecycleHandlers): void
}

/** The harness side (design §6.1–6.2), bound to the installation; each call gets its own `BoundPorts`. */
export interface HarnessPorts {
  readonly ledger: Ledger
  readonly turns: Turns
  readonly helpers: Helpers
  readonly jobs: Jobs
  readonly waits: Waits
  readonly memory: Memory
  readonly clock: Clock
  readonly tools: Tools
  readonly toolGate: ToolGate
  readonly requestMeter: RequestMeter
  readonly lifecycle: Lifecycle
}
/** Outbound ports bound to one tool call, job run or lifecycle callback; they reject once it returns. */
export type BoundPorts = Pick<HarnessPorts, 'ledger' | 'turns' | 'helpers' | 'waits' | 'memory' | 'clock'>
/** Every harness port method as `port.method`; the contract must cover each one (guardrail 5). */
export type PortMethod = {
  [P in keyof HarnessPorts]: `${P}.${Extract<keyof HarnessPorts[P], string>}`
}[keyof HarnessPorts]
