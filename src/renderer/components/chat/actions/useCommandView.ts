import { useId, useLayoutEffect, useRef } from 'react'

import type { CommandTarget } from '@cherrystudio/protocol/domain/command-target'
import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import { commandService } from '@renderer/services/command'

import type { ResolvedActionConfirm } from './menuPresentation'

type Invocation = { confirm?: ResolvedActionConfirm; run: () => void | Promise<unknown> }

/** Keep routing stable while always consulting the latest committed view, including after confirmation. */
export function useCommandView(
  target: CommandTarget,
  ids: readonly string[],
  resolve: (command: string, args: unknown, origin: CommandTarget) => Invocation | undefined
): CommandTarget {
  const viewId = useId()
  const latest = useRef<{ target: CommandTarget; ids: readonly string[]; resolve: typeof resolve } | null>(null)
  useLayoutEffect(() => {
    latest.current = { target, ids, resolve }
    return () => {
      latest.current = null
    }
  })
  useLayoutEffect(() => {
    return commandService.registerView(
      viewId,
      (id, origin, args) => {
        function current() {
          if (
            !latest.current?.ids.includes(id) ||
            Object.entries(latest.current.target).some(([key, value]) => Reflect.get(origin, key) !== value)
          )
            return
          return latest.current.resolve(id, args, origin)
        }
        return runConfirmed(id, current)
      },
      ids
    )
  }, [viewId, ids])
  return { ...target, viewId }
}

function runConfirmed(command: string, current: () => Invocation | undefined) {
  const invocation = current()
  if (!invocation) return
  const { confirm } = invocation
  if (!confirm) return invocation.run()
  return ConfirmActionPopup.show({
    title: confirm.title,
    content: confirm.description ?? confirm.content,
    okText: confirm.confirmText,
    cancelText: confirm.cancelText,
    danger: confirm.destructive,
    operation: command,
    action: async () => {
      await current()?.run()
    }
  })
}
