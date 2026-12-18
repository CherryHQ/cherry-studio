import { onTestFinished, vi } from 'vitest'

import { builtinPluginService } from '@data/services/BuiltinPluginService'
import type { BuiltinComponentOverrides } from '@shared/data/api/schemas/mcpServers'

export function mockBuiltinPlugins(
  disabled: readonly string[] = [],
  overrides: Record<string, BuiltinComponentOverrides> = {}
) {
  const spy = vi
    .spyOn(builtinPluginService, 'get')
    .mockImplementation((id) => ({ enabled: !disabled.includes(id), components: overrides[id] ?? {} }))
  onTestFinished(() => spy.mockRestore())
}
