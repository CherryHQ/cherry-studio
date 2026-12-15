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
  resolve: (command: string, args: unknown) => Invocation | undefined
): CommandTarget {
  const viewId = useId()
  const latest = useRef({ target, resolve })
  useLayoutEffect(() => {
    latest.current = { target, resolve }
  })
  useLayoutEffect(() => {
    let mounted = true
    const dispose = commandService.registerView(
      viewId,
      (id, origin, args) => {
        function current() {
          if (
            !mounted ||
            Object.entries(latest.current.target).some(([key, value]) => Reflect.get(origin, key) !== value)
          )
            return
          return latest.current.resolve(id, args)
        }
        return runConfirmed(current)
      },
      ids
    )
    return () => {
      mounted = false
      dispose()
    }
  }, [viewId, ids])
  return { ...target, viewId }
}

export function runConfirmed(current: () => Invocation | undefined) {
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
    action: async () => {
      await current()?.run()
    }
  })
}
