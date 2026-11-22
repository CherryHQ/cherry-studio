import type { PathKey } from '@main/core/paths/pathRegistry'

export const SYSTEM_TOOL_LOCATIONS = {
  agy: 'external.antigravity.cli.file'
} as const satisfies Record<string, PathKey>
