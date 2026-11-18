import type { CreateAssistantDto } from '@shared/data/api/schemas/assistants'
import {
  type AssistantReplyLanguage,
  type AssistantSettings,
  DEFAULT_ASSISTANT_SETTINGS
} from '@shared/data/types/assistant'
import type { UniqueModelId } from '@shared/data/types/model'

/** The avatar a new Assistant starts with when none (or no valid emoji) was chosen. */
export const DEFAULT_ASSISTANT_CREATE_AVATAR = '💬'

/** The values every Assistant create entry point (wizard, auto create, conversation tools) collects. */
export type AssistantCreateValues = {
  avatar: string
  name: string
  modelId: UniqueModelId
  description: string
  prompt: string
  knowledgeBaseIds: string[]
  mcpServerIds?: string[]
  enableWebSearch?: boolean
  /** Absent leaves the Assistant unconstrained, like one saved before the setting existed. */
  replyLanguage?: AssistantReplyLanguage
}

/** Map the shared create values to the Assistant DataApi contract. */
export function buildCreateAssistantDto(values: AssistantCreateValues): CreateAssistantDto {
  const dto: CreateAssistantDto = {
    name: values.name,
    emoji: values.avatar,
    modelId: values.modelId,
    description: values.description,
    prompt: values.prompt,
    knowledgeBaseIds: values.knowledgeBaseIds
  }
  if (values.mcpServerIds?.length) dto.mcpServerIds = values.mcpServerIds
  if (values.enableWebSearch || values.replyLanguage) {
    const settings: AssistantSettings = { ...DEFAULT_ASSISTANT_SETTINGS }
    if (values.enableWebSearch) settings.enableWebSearch = true
    if (values.replyLanguage) settings.replyLanguage = values.replyLanguage
    dto.settings = settings
  }
  return dto
}
