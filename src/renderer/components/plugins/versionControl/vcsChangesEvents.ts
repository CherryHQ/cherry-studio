import type { PluginEventToken } from '@cherrystudio/plugin-sdk'

export type ChangeEvent = PluginEventToken<{ workspacePath: string }>

export function workspaceChanges(event: ChangeEvent | undefined, workspacePath: string | null) {
  return event
    ? [
        {
          token: event,
          force: true,
          match: (payload: { workspacePath: string }) => payload?.workspacePath === workspacePath
        }
      ]
    : undefined
}
