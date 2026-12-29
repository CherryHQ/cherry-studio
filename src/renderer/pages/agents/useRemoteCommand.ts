import { useRef } from 'react'

import type { CommandReceipt } from '@cherrystudio/remote-protocol/agent'

export function useRemoteCommand() {
  const pending = useRef<{ key: string; submit: () => Promise<CommandReceipt> } | undefined>(undefined)

  function reset() {
    pending.current = undefined
  }

  async function run(key: string, submit: (commandId: string) => Promise<CommandReceipt>) {
    // Retain the original render's payload, including preconditions, until the action settles or is edited.
    if (pending.current?.key !== key) {
      const commandId = crypto.randomUUID()
      pending.current = { key, submit: () => submit(commandId) }
    }
    const action = pending.current
    const receipt = await action.submit()
    if (receipt.status !== 'accepted' && pending.current === action) reset()
    return receipt
  }

  return { run, reset }
}
