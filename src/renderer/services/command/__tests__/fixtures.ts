import type { MenuId } from '@cherrystudio/protocol/ui/menu'

import {
  type CommandHandler,
  type CommandBatch,
  buildIndex,
  compileMenu,
  compileBinding,
  pluginCommandHost
} from '../contributions'
import type { MenuEntry } from '../MenuRegistryService'

export function fixtures(owner = pluginCommandHost) {
  const batches = new Set<CommandBatch>()
  const publish = (batch: CommandBatch) => {
    const index = buildIndex([...batches, batch])
    batches.add(batch)
    owner.replace(index)
    return () => {
      if (batches.delete(batch)) owner.replace(buildIndex(batches))
    }
  }
  return {
    command(id: string, run: CommandHandler['run'], activate?: CommandHandler['activate']) {
      return publish({ commands: [[id, { run, activate }]] })
    },
    menu(location: MenuId, entry: MenuEntry) {
      return publish({ menus: [[location, compileMenu(entry)]] })
    },
    binding(rule: Parameters<typeof compileBinding>[0]) {
      return publish({ bindings: [compileBinding(rule)] })
    },
    replace(builtin: string, command: string, enabled: () => boolean) {
      return publish({ replacements: [{ builtin, command, enabled }] })
    }
  }
}
export const fixture = fixtures()
