import type { JsonValue, ThreadId } from '@cherrystudio/agent-runtime'

import type { JobKind } from '../../src/behavior/core/decisions'
import type { UsageFact } from '../../src/behavior/core/facts'
import type {
  GateHandlers,
  RequestMeterHandler,
  LifecycleHandlers,
  BehaviorHandlers,
  BoundPorts,
  JobHandler,
  ToolDefinition
} from '../../src/behavior/ports/harness'

export interface HarnessPorts {
  readonly jobs: { register(kind: JobKind, handler: JobHandler): void }
  readonly tools: { register(tool: ToolDefinition): void }
  readonly toolGate: { register(gate: GateHandlers): void }
  readonly requestMeter: { register(meter: RequestMeterHandler): void }
  readonly lifecycle: { register(lifecycle: LifecycleHandlers): void }
}
type TestPorts = BoundPorts & HarnessPorts
/** Every harness port method as `port.method`; the contract must cover each one (guardrail 5). */
export type PortMethod = {
  [P in keyof TestPorts]: `${P}.${Extract<keyof TestPorts[P], string>}`
}[keyof TestPorts]

export type ScriptedToolCall = { readonly name: string; readonly args: JsonValue }
/** One model reply: text with optional tool calls and usage, or a failed request. */
export type ScriptedReply =
  | { readonly text: string; readonly toolCalls?: readonly ScriptedToolCall[]; readonly usage?: UsageFact }
  | { readonly error: string }

/** What an adapter's test setup implements so the contract cases can drive its harness. */
export interface ContractHarness {
  /** Creates a root conversation; `onOpen(reopened: false)` has run for it when this resolves. */
  createThread(): Promise<ThreadId>
  /** Runs `use` with outbound ports bound to a fresh job-like call on `thread`; they expire when `use` settles. */
  withCall<T>(thread: ThreadId, use: (ports: BoundPorts) => Promise<T>): Promise<T>
  /** Appends replies the model gives `thread`'s runs, in order; a request past the end fails its run. */
  script(thread: ThreadId, replies: readonly ScriptedReply[]): void
  /**
   * Delivers a person's text as user input; if the conversation is busy it stays in the inbox and is handled with
   * leftover semantics.
   */
  sendUser(thread: ThreadId, text: string): Promise<void>
  /**
   * Compacts `thread` now using a scripted native summary and calls `onCompacted` after a successful compaction.
   */
  compact(thread: ThreadId): Promise<void>
  /** Resolves once no run is active and no job is live; inbox items a failed run left do not count. */
  settle(): Promise<void>
  /**
   * Loses everything in memory and reopens from storage: install runs again, 'abandon' jobs are dropped,
   * `onOpen(reopened: true)` runs for every conversation, then runs and 'resume' jobs continue.
   */
  restart(): Promise<void>
  close(): Promise<void>
}
/** Opens a fresh harness; `install` registers handlers at open and again after each restart. */
export type OpenContractHarness = (install: (ports: HarnessPorts) => void) => Promise<ContractHarness>
export interface ContractCase {
  readonly name: string
  readonly covers: readonly PortMethod[]
  run(open: OpenContractHarness): Promise<void>
}

/** A contract case can supply just the callbacks it exercises, on either harness. */
export function testHandlers(install?: (ports: HarnessPorts) => void): BehaviorHandlers {
  const jobs = new Map<JobKind, JobHandler>()
  const tools: ToolDefinition[] = []
  let gate: GateHandlers = { before: async () => ({}), after: async () => undefined }
  let meter: RequestMeterHandler = { allow: () => ({ ok: true }) }
  let lifecycle: LifecycleHandlers = { onOpen: async () => {}, onCompacted: async () => {} }
  install?.({
    jobs: { register: (kind, handler) => jobs.set(kind, handler) },
    tools: { register: (tool) => tools.push(tool) },
    toolGate: {
      register: (handler) => {
        gate = handler
      }
    },
    requestMeter: {
      register: (handler) => {
        meter = handler
      }
    },
    lifecycle: {
      register: (handler) => {
        lifecycle = handler
      }
    }
  })
  return { jobs, tools, gate, meter, lifecycle }
}

/** Let scripted scenarios decorate a complete set of handlers with test probes. */
export function registerHandlers(harness: HarnessPorts, behavior: BehaviorHandlers) {
  for (const tool of behavior.tools) harness.tools.register(tool)
  for (const [kind, handler] of behavior.jobs) harness.jobs.register(kind, handler)
  harness.toolGate.register(behavior.gate)
  harness.requestMeter.register(behavior.meter)
  harness.lifecycle.register(behavior.lifecycle)
}
