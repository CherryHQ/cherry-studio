/**
 * Main-process defaults for agent task runs. Kept out of the shared layer:
 * no renderer code consumes them, and shared modules are cross-process.
 */

/** Run timeout for an agent task turn (heartbeat and user tasks alike). */
export const DEFAULT_AGENT_TASK_TIMEOUT_MINUTES = 2

/**
 * Reserved prompt marking a schedule as an agent heartbeat rather than a
 * user-authored task. It is the only heartbeat marker that survives the v1→v2
 * migration intact — the schedule name does not, because `job_schedule` is
 * UNIQUE on (type, name) while v1 gave every agent its own `heartbeat` row, so
 * all but the first are renamed to `task_<v1Id>`.
 */
export const HEARTBEAT_PROMPT_SENTINEL = '__heartbeat__'
