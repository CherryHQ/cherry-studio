import type { TFunction } from 'i18next'
import type { ZodError } from 'zod'

import { isMcpConfigValidationParams, MCP_CONFIG_VALIDATION_ERRORS } from '@renderer/types/mcp'
import { formatZodError } from '@renderer/utils/error'
import { ErrorCode, isDataApiError, isSerializedDataApiError, toDataApiError } from '@shared/data/api/errors'
import type { CreateMcpServerDto, UpdateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import type { McpServer } from '@shared/data/types/mcpServer'

type McpServerDraft = Partial<McpServer> & { url?: string }
type CreateMcpServerDraft = McpServerDraft & Pick<McpServer, 'name'>

const stripReadonlyMcpServerFields = (server: McpServerDraft): UpdateMcpServerDto => {
  const dto = { ...server }
  // Keep this aligned with fields that strict create/update DTO schemas reject.
  delete dto.id
  delete dto.createdAt
  delete dto.updatedAt
  delete dto.url
  delete dto.sourcePluginId
  return dto
}

export const toCreateMcpServerDto = (server: CreateMcpServerDraft): CreateMcpServerDto => {
  const dto: CreateMcpServerDto = { ...stripReadonlyMcpServerFields(server), name: server.name }

  if (dto.baseUrl === undefined && server.url !== undefined) {
    dto.baseUrl = server.url
  }

  return dto
}

export const toUpdateMcpServerDto = (server: McpServerDraft): UpdateMcpServerDto => {
  return stripReadonlyMcpServerFields(server)
}

export function formatMcpConfigValidationError(error: ZodError, t: TFunction): string {
  return formatZodError(error, t('settings.mcp.addServer.importFrom.invalid'), (issue) => {
    if (issue.code !== 'custom' || !isMcpConfigValidationParams(issue.params)) return issue.message

    switch (issue.params.code) {
      case MCP_CONFIG_VALIDATION_ERRORS.IN_MEMORY_NOT_BUILTIN:
        return t('settings.mcp.addServer.importFrom.inMemoryNotBuiltin')
      case MCP_CONFIG_VALIDATION_ERRORS.IN_MEMORY_PRESET_TRANSPORT_REQUIRED:
        return t('settings.mcp.addServer.importFrom.inMemoryPresetTransportRequired', {
          transport: issue.params.transport
        })
      case MCP_CONFIG_VALIDATION_ERRORS.IN_MEMORY_PRESET_UNSUPPORTED:
        return t('settings.mcp.addServer.importFrom.inMemoryPresetUnsupported')
    }
  })
}

export function mcpImportConflictMessage(error: unknown, t: TFunction): string | undefined {
  if (!isDataApiError(error) && !isSerializedDataApiError(error)) return
  const apiError = toDataApiError(error)
  if (apiError.code !== ErrorCode.CONFLICT) return
  const details = apiError.details
  const name =
    details && 'identifiers' in details && Array.isArray(details.identifiers) && details.identifiers.join(', ')
  return name ? t('settings.mcp.addServer.importFrom.alreadyExists', { name }) : apiError.message
}

export async function createMcpServersSequentially(
  dtos: CreateMcpServerDto[],
  addMcpServer: (dto: CreateMcpServerDto) => Promise<McpServer>
): Promise<McpServer[]> {
  const created: McpServer[] = []
  for (const dto of dtos) created.push(await addMcpServer(dto))
  return created
}
