import { type Model, parseUniqueModelId } from '@shared/data/types/model'
import { stripClaudeContextMarker } from '@shared/utils/model'

export function normalizeClaudeCodeModelId(apiModelId: string): string {
  return apiModelId.replace(
    /^(claude-(?:opus|sonnet|haiku|fable)-)([0-9]+)\.([0-9]+)(\[1m\])?$/i,
    (_match, prefix: string, major: string, minor: string, marker: string | undefined) =>
      `${prefix.toLowerCase()}${major}-${minor}${marker ?? ''}`
  )
}

export function getClaudeCodeGatewayApiModelId(model: Model, routableModels: readonly Model[]): string {
  const apiId = (row: Model) => row.apiModelId ?? parseUniqueModelId(row.id).modelId
  const original = apiId(model)
  const alias = normalizeClaudeCodeModelId(original)
  if (alias === original || !routableModels.some((row) => row.id === model.id)) return original
  const bareAlias = stripClaudeContextMarker(alias)
  const matches = routableModels.filter(
    (row) => stripClaudeContextMarker(normalizeClaudeCodeModelId(apiId(row))) === bareAlias
  )
  if (matches.length !== 1 || matches[0].id !== model.id) return original
  return alias
}
