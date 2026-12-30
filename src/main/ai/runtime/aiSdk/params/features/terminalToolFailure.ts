import { stopOnTerminalToolFailure } from '../../loop/toolLoopTermination'
import type { RequestFeature } from '../feature'

/**
 * End the loop after a trusted local tool reports that retrying cannot
 * succeed. The stop condition scans every step; failures from
 * approval-resumed executions never become steps, so `Agent.prepareStep`
 * additionally stops on the per-request record those executions leave
 * behind (see `localToolTerminalOutcome`).
 */
export const terminalToolFailureFeature: RequestFeature = {
  name: 'terminal-tool-failure',
  contributeStopConditions: () => [stopOnTerminalToolFailure]
}
