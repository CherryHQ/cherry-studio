import { eq } from 'drizzle-orm'

import { application } from '@application'
import { builtinPluginTable } from '@data/db/schemas/builtinPlugin'
import type { ComponentChange } from '@shared/data/api/schemas/mcpServers'

type State = Pick<typeof builtinPluginTable.$inferSelect, 'enabled' | 'components'>
type Change = ComponentChange | { kind: 'plugin'; enabled: boolean }

function toggleDisabled(names: string[] = [], name: string, enabled: boolean) {
  const remaining = new Set(names)
  if (enabled) remaining.delete(name)
  else remaining.add(name)
  return remaining.size ? [...remaining] : undefined
}

function applyChange(state: State, change: Change, defaultValue: boolean) {
  const data = state.components
  switch (change.kind) {
    case 'plugin':
      state.enabled = change.enabled
      return
    case 'skill':
      data.disabledSkills = toggleDisabled(data.disabledSkills, change.name, change.enabled)
      if (!data.disabledSkills) delete data.disabledSkills
      return
    case 'server':
      data.disabledServers = toggleDisabled(data.disabledServers, change.server, change.enabled)
      if (!data.disabledServers) delete data.disabledServers
      return
    case 'tool': {
      const { server, name, field, value } = change
      const tools = (data.tools ??= {})
      const entries = (tools[server] ??= {})
      const tool = (entries[name] ??= {})
      if (value === null || value === defaultValue) delete tool[field]
      else tool[field] = value
      if (!Object.keys(tool).length) delete entries[name]
      if (!Object.keys(entries).length) delete tools[server]
      if (!Object.keys(tools).length) delete data.tools
    }
  }
}

class BuiltinPluginService {
  private states = new Map<string, State>()

  // Hydrate all presets before registration. Session tool filtering reads this snapshot synchronously.
  initialize(ids: readonly string[]) {
    const rows = application.get('DbService').withWriteTx((tx) => {
      if (ids.length)
        tx.insert(builtinPluginTable)
          .values(ids.map((id) => ({ id })))
          .onConflictDoNothing()
          .run()
      return tx.select().from(builtinPluginTable).all()
    })
    this.states = new Map(
      rows.filter((row) => ids.includes(row.id)).map(({ id, enabled, components }) => [id, { enabled, components }])
    )
  }

  get(id: string): State {
    return this.states.get(id) ?? { enabled: true, components: {} }
  }

  signature() {
    return [...this.states]
      .filter(([, state]) => Object.keys(state.components).length)
      .map(([id, state]) => [id, state.components])
  }

  update(id: string, change: Change, defaultValue = true) {
    const state = application.get('DbService').withWriteTx((tx) => {
      const row = tx.select().from(builtinPluginTable).where(eq(builtinPluginTable.id, id)).get()
      const next: State = { enabled: row?.enabled ?? true, components: row?.components ?? {} }
      applyChange(next, change, defaultValue)
      tx.insert(builtinPluginTable)
        .values({ id, ...next })
        .onConflictDoUpdate({ target: builtinPluginTable.id, set: next })
        .run()
      return next
    })
    this.states.set(id, state)
  }
}
export const builtinPluginService = new BuiltinPluginService()
