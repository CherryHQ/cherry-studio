import type { TFunction } from 'i18next'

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
  delete dto.sourcePluginEnabled
  delete dto.sourcePluginId
  return dto
}

export const toCreateMcpServerDto = (server: CreateMcpServerDraft): CreateMcpServerDto => {
  const { baseUrl, ...fields } = stripReadonlyMcpServerFields(server)
  const dto: CreateMcpServerDto = { ...fields, name: server.name, baseUrl: baseUrl ?? undefined }

  if (dto.baseUrl === undefined && server.url !== undefined) {
    dto.baseUrl = server.url
  }

  return dto
}

export const toUpdateMcpServerDto = (server: McpServerDraft): UpdateMcpServerDto => {
  // Tool switches are patched independently and may have changed since the form opened.
  const dto = stripReadonlyMcpServerFields(server)
  delete dto.toolSettings
  return dto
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
