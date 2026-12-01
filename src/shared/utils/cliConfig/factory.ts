import type { EndpointType } from '@shared/data/types/model'
import type { Serializable } from '@shared/types/serializable'
import { formatApiHost } from '@shared/utils/api'

import type { CliConfigAdapter } from './adapters'
import { getDraftFile, makeDraftFile, readAndParseDraftFile, readConfigFilesForDraft } from './draftFiles'
import { parseJsonOrThrow, CliConfigError, readValidatedJsonOrNull, renderJsonFile } from './file'
import { resolveClaudeBaseUrl, resolveSupportedEndpointType } from './resolvers'
import { getCliConfigTargets } from './targets'
import { asRecord, stringValue } from './values'

const ENDPOINTS: EndpointType[] = ['anthropic-messages', 'openai-responses', 'openai-chat-completions']
const LABEL_PREFIX = '[Cherry Studio] '

type FactoryConfigObject = Record<string, Serializable>

interface FactoryCustomModelEntry {
  model: string
  displayName: string
  baseUrl: string
  apiKey: string
  provider: 'anthropic' | 'openai' | 'generic-chat-completion-api'
  maxOutputTokens?: number
  maxContextLimit?: number
}

function modelEntries(config: FactoryConfigObject): FactoryConfigObject[] {
  if (config.customModels === undefined) return []
  if (!Array.isArray(config.customModels))
    throw new CliConfigError('code.cli_config.invalid_model_list', { tool: 'Droid', field: 'customModels' })
  // SAFETY: Checked customModels JSONC array items are objects validated per field by callers.
  return config.customModels as FactoryConfigObject[]
}

function managed(entry: FactoryConfigObject): boolean {
  return typeof entry.displayName === 'string' && entry.displayName.startsWith(LABEL_PREFIX)
}

export const factoryAdapter: CliConfigAdapter = {
  targets: getCliConfigTargets('factory-droid'),
  providerBaseUrls: (provider) =>
    ENDPOINTS.flatMap((type) => {
      const url = provider.endpointConfigs?.[type]?.baseUrl
      return url ? [type === 'anthropic-messages' ? resolveClaudeBaseUrl(provider) : formatApiHost(url)] : []
    }),
  sanitize: () => ({}),
  async buildDraft(args, { provider, apiKey, model, modelLabel, modelRecord }, reader) {
    const endpoint = resolveSupportedEndpointType(provider, modelRecord?.endpointTypes, ENDPOINTS, ENDPOINTS[0])
    const baseUrl =
      endpoint === 'anthropic-messages'
        ? resolveClaudeBaseUrl(provider)
        : formatApiHost(provider.endpointConfigs?.[endpoint]?.baseUrl)
    const read = await readConfigFilesForDraft(reader, this.targets, args.files)
    const settings = readAndParseDraftFile('factory-settings', parseJsonOrThrow, args.files, read)
    const retained = modelEntries(settings).filter((entry) => !managed(entry))
    if (retained.some((entry) => entry.model === model)) {
      throw new CliConfigError('code.cli_config.model_conflict', { tool: 'Droid' })
    }
    const entry: FactoryCustomModelEntry = {
      model,
      displayName: `${LABEL_PREFIX}${modelLabel ?? model}`,
      baseUrl,
      apiKey,
      provider:
        endpoint === 'anthropic-messages'
          ? 'anthropic'
          : endpoint === 'openai-responses'
            ? 'openai'
            : 'generic-chat-completion-api'
    }
    if (modelRecord?.maxOutputTokens) entry.maxOutputTokens = modelRecord.maxOutputTokens
    if (modelRecord?.maxInputTokens) entry.maxContextLimit = modelRecord.maxInputTokens
    return [
      makeDraftFile(
        'factory-settings',
        renderJsonFile({
          ...settings,
          customModels: [...retained, entry],
          sessionDefaultSettings: { ...asRecord(settings.sessionDefaultSettings), model: `custom:${model}` }
        }),
        read
      )
    ]
  },
  assertCredentials(context) {
    if (!context.apiKey || !this.providerBaseUrls(context.provider).length) {
      throw new CliConfigError('code.cli_config.missing_credentials', { tool: 'Droid' })
    }
  },
  updateDraftConfig: (files) => files,
  async buildClearFiles(reader) {
    const read = await reader(this.targets)
    const settings = readValidatedJsonOrNull('factory-settings', read, 'Droid settings')
    if (!settings) return []
    const entries = modelEntries(settings)
    const defaults = { ...asRecord(settings.sessionDefaultSettings) }
    if (entries.some((entry) => managed(entry) && defaults.model === `custom:${entry.model}`)) delete defaults.model
    return [
      {
        target: 'factory-settings',
        content: renderJsonFile({
          ...settings,
          customModels: entries.filter((entry) => !managed(entry)),
          sessionDefaultSettings: defaults
        })
      }
    ]
  },
  extractConnection(files) {
    const settings = parseJsonOrThrow(getDraftFile(files, 'factory-settings')?.content ?? '')
    const entry = modelEntries(settings).find(managed)
    return entry
      ? { baseUrl: stringValue(entry.baseUrl), apiKey: stringValue(entry.apiKey), model: stringValue(entry.model) }
      : null
  },
  extractConfig: () => ({})
}
