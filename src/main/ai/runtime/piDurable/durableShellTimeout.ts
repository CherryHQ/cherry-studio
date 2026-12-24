import type { createBashTool } from '@earendil-works/pi-durable/tools'

import { PI_SHELL_TIMEOUT_SECONDS } from './piShellTimeout'

type ShellTool = ReturnType<typeof createBashTool>

export function withDurableShellTimeout<T extends ShellTool>(tool: T, canManage: () => boolean = () => false): T {
  const managed = canManage()
  const properties = tool.parameters.properties as Record<string, object>
  const timeoutDescription = managed
    ? 'Optional execution limit in seconds from launch, including background time. No default execution limit.'
    : 'Timeout in seconds (default: 120)'
  return {
    ...tool,
    description: managed
      ? `${tool.description} Foreground waits up to ${PI_SHELL_TIMEOUT_SECONDS} seconds, then continues in the background. ${timeoutDescription} Use shell_task_list, shell_task_read and shell_task_stop to track or stop tasks. Confirm completion before using results.`
      : `${tool.description} Commands default to a 120-second timeout; set timeout explicitly for longer work.`,
    parameters: {
      ...tool.parameters,
      properties: {
        ...properties,
        timeout: { ...properties.timeout, description: timeoutDescription }
      }
    },
    execute: (args, api, context) =>
      tool.execute(canManage() ? args : { ...args, timeout: args.timeout ?? PI_SHELL_TIMEOUT_SECONDS }, api, context)
  }
}
