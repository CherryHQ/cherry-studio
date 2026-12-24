import { onTestFinished, vi } from 'vitest'

import { builtinPluginState } from '@main/services/plugins/builtinPluginState'
import type { BuiltinComponentOverrides } from '@shared/data/types/mcpServer'

export function mockBuiltinPlugins(
  disabled: readonly string[] = [],
  overrides: Record<string, BuiltinComponentOverrides> = {}
) {
  const spy = vi
    .spyOn(builtinPluginState, 'get')
    .mockImplementation((id) => ({ enabled: !disabled.includes(id), components: overrides[id] ?? {} }))
  onTestFinished(() => spy.mockRestore())
}
