import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { type MaskedApiKey, vaultMask, vaultAddress, revealCredential } from '@renderer/utils/vaultCredentials'
import { cliFallbackToken, getCliConfigTargets, isFileConfiguredCli } from '@shared/cliConfig'
import { getAdapter, resolveCliConfigOptionChanges, sanitizeCliConfigBlob } from '@shared/cliConfig'
import { createCliConfigDraftFiles, validateCliConfigDraftForWrite } from '@shared/cliConfig'
import type {
  CliConfigDraftBuildArgs,
  CliConfigFileDraft,
  CliConfigGatewayContext,
  CliConfigWriteArgs,
  ResolvedCliConfigContext
} from '@shared/cliConfig'
import { isUniqueModelId, type Model, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { CodeCli, normalizeDeepSeekHarnessSettings } from '@shared/types/codeCli'
import { formatGatewayModelId } from '@shared/utils/apiGateway'
import { isSensitiveKey } from '@shared/utils/redaction'

import { isModelConfiguredCli } from './modelSupport'
import { readConfigFiles } from './reader'

const logger = loggerService.withContext('writeCliConfigDraft')

/**
 * Renderer-side CLI config drafting for the file-based CLI tools.
 *
 * This module builds and validates the config-file drafts; the disk write is
 * main-process (`code_cli.write_config`, which owns path resolution, atomic
 * 0600 writes, and snapshot/rollback). Injection runs at the "enable config"
 * trigger (see LocalAgentsPage); launch (`ipcApi.request('code_cli.run', …)`) is
 * terminal-only. OpenClaw config is handled by the main-process
 * OpenClawService, which owns its schema-validated write.
 */

async function resolveContext(args: CliConfigWriteArgs, writing = false): Promise<ResolvedCliConfigContext | null> {
  if (!isModelConfiguredCli(args.cliTool)) return null
  if (!isUniqueModelId(args.modelId)) {
    throw new Error(`Invalid model id: ${args.modelId}`)
  }
  const { providerId, modelId: model } = parseUniqueModelId(args.modelId)

  // Cherry gateway: resolve against the synthetic gateway provider + gateway key instead of the
  // real provider, and write the gateway-addressed model id ("providerId:apiModelId"). The real
  // provider key is never fetched, so it can't land in the CLI config file. Model metadata is still
  // read by the real model id (for contextWindow etc.); a failed read degrades to the raw model id.
  if (args.gateway) {
    const modelRecord = await dataApiService
      .get(`/models/${args.modelId}`)
      .then((record) => record as Model | null)
      .catch((error) => {
        logger.warn(`Failed to load model record for ${args.modelId}`, error as Error)
        return null
      })
    return {
      provider: args.gateway.provider,
      apiKey: !writing && args.gateway.apiKey ? vaultMask : args.gateway.apiKey,
      model: formatGatewayModelId(providerId, modelRecord?.apiModelId ?? model),
      // The gateway addressing id is UUID-prefixed and unreadable; label with the model's
      // display name (falling back to the bare model id) for CLIs that show one.
      modelLabel: modelRecord?.name ?? modelRecord?.apiModelId ?? model,
      modelRecord,
      configBlob: sanitizeCliConfigBlob(args.cliTool, args.configBlob)
    }
  }
  // The three reads are independent; run them concurrently (this resolver reruns
  // on every advanced-field keystroke in the edit panel).
  const [provider, apiKeysRes, modelRecord] = await Promise.all([
    dataApiService.get(`/providers/${providerId}`) as Promise<Provider | undefined>,
    dataApiService.get(`/providers/${providerId}/api-keys`) as Promise<{ keys?: MaskedApiKey[] } | undefined>,
    // Model metadata only tunes optional fields (endpoint pick, context window),
    // so a fetch failure degrades the config quietly — leave a breadcrumb.
    dataApiService.get(`/models/${args.modelId}`).catch((error) => {
      logger.warn(`Failed to load model record for ${args.modelId}`, error as Error)
      return null
    })
  ])
  if (!provider) {
    throw new Error(`Provider not found: ${providerId}`)
  }

  const selected = apiKeysRes?.keys?.find((item) => item.isEnabled && item.hasKey)
  const apiKey = selected
    ? writing
      ? await revealCredential(vaultAddress('providers', providerId, 'api-keys', selected.id))
      : vaultMask
    : ''
  let resolvedProvider = provider
  if (writing && provider.settings?.extraHeaders) {
    const entries = await Promise.all(
      Object.entries(provider.settings.extraHeaders).map(async ([name, value]) => [
        name,
        isSensitiveKey(name) && typeof value === 'string' && value.startsWith(vaultMask)
          ? await revealCredential(vaultAddress('providers', providerId, 'headers', name))
          : value
      ])
    )
    resolvedProvider = { ...provider, settings: { ...provider.settings, extraHeaders: Object.fromEntries(entries) } }
  }
  // Keyless local servers (authOptional, e.g. Ollama, oMLX) need no real credential,
  // but the CLI SDKs still require a non-empty auth token — same per-provider
  // stand-in OpenClaw injects. Ollama-endpoint custom providers keep the
  // agentSessionWarmup fallback.
  const effectiveApiKey = apiKey || cliFallbackToken(resolvedProvider, args.cliTool)
  return {
    provider: resolvedProvider,
    apiKey: effectiveApiKey,
    model: modelRecord?.apiModelId ?? model,
    modelLabel: modelRecord?.name ?? model,
    modelRecord,
    configBlob: sanitizeCliConfigBlob(args.cliTool, args.configBlob)
  }
}

export async function readCliConfigFiles(cliTool: CodeCli, providerId: string): Promise<CliConfigFileDraft[]> {
  const { files, preview } = await ipcApi.request('code_cli.read_config', {
    targets: [...getCliConfigTargets(cliTool)],
    preview: { cliTool, providerId }
  })
  return createCliConfigDraftFiles(files).map((file) => ({ ...file, preview }))
}

export async function readCliConfigDraft(args: CliConfigDraftBuildArgs): Promise<CliConfigFileDraft[]> {
  const context = await resolveContext(args)
  if (!context) return []
  if (args.files && args.configBlob) {
    context.configBlob = resolveCliConfigOptionChanges(args.cliTool, args.files, context.configBlob)
  }
  const drafts = await buildCliConfigDraftFiles(args, context)
  const preview = args.files?.[0]?.preview
  return preview
    ? drafts.map((file) => ({
        ...file,
        preview: { ...preview, credentialMatchesProvider: context.apiKey === vaultMask ? true : undefined }
      }))
    : drafts
}

async function buildCliConfigDraftFiles(
  args: CliConfigDraftBuildArgs,
  context: ResolvedCliConfigContext
): Promise<CliConfigFileDraft[]> {
  return (await getAdapter(args.cliTool)?.buildDraft(args, context, readConfigFiles)) ?? []
}

/**
 * Per-tool required-credential checks (missing apiKey/baseUrl). Run only on the
 * immediate-write path, before anything is read/written — preview
 * (`readCliConfigDraft`) tolerates incomplete credentials and just renders
 * around them, so it must never call this.
 */
function assertCliConfigCredentials(cliTool: string, context: ResolvedCliConfigContext): void {
  getAdapter(cliTool)?.assertCredentials(context)
}

export async function writeCliConfigDraft(args: {
  cliTool: string
  modelId?: UniqueModelId
  configBlob?: Record<string, unknown>
  files?: CliConfigFileDraft[]
  writePrimaryModel?: boolean
  gateway?: CliConfigGatewayContext
}): Promise<unknown> {
  if (args.cliTool === CodeCli.DEEPSEEK_HARNESS) {
    if (!args.modelId) throw new Error('Cannot write CLI config without a model id')
    const result = await ipcApi.request('deepseek_harness.apply_model', {
      uniqueModelId: args.modelId,
      mode: args.gateway ? 'gateway' : 'direct',
      ...normalizeDeepSeekHarnessSettings(args.configBlob)
    })
    if (!result.success) throw new Error(result.message)
    return
  }
  if (args.cliTool === CodeCli.OPENCLAW) {
    if (!args.modelId) throw new Error('Cannot write CLI config without a model id')
    const result = await ipcApi.request('openclaw.sync_config', {
      uniqueModelId: args.modelId,
      ...(args.gateway && { viaGateway: true })
    })
    if (!result.success) throw new Error(result.message)
    return
  }
  let files = args.files
  const previewTargets = new Set(args.files?.filter((file) => file.preview).map((file) => file.target))
  if (args.modelId) {
    const writeArgs: CliConfigDraftBuildArgs = {
      cliTool: args.cliTool,
      modelId: args.modelId,
      configBlob: args.configBlob,
      writePrimaryModel: args.writePrimaryModel,
      gateway: args.gateway,
      files: args.files
    }
    const context = await resolveContext(writeArgs, true)
    if (!context) return
    assertCliConfigCredentials(args.cliTool, context)
    if (args.gateway || !files?.length || files.some((file) => file.content.includes(vaultMask))) {
      files = await buildCliConfigDraftFiles(writeArgs, context)
    }
  } else if (!files?.length) {
    throw new Error('Cannot write CLI config without a model id')
  }
  if (files.some((file) => !previewTargets.has(file.target) && file.content.includes(vaultMask)))
    throw new Error('Unresolved credential in CLI config')
  validateCliConfigDraftForWrite(files)

  if (!isFileConfiguredCli(args.cliTool)) {
    throw new Error(`${args.cliTool} does not use config files`)
  }
  const result = await ipcApi.request('code_cli.write_config', {
    cliTool: args.cliTool,
    files: files.map(({ target, content }) => ({ target, content }))
  })
  if (!result.success) {
    throw new Error(result.message)
  }
  logger.info(`Applied ${args.cliTool} config`)
  return undefined
}
