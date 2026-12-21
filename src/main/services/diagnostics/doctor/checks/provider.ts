import { application } from '@application'
import { modelService } from '@main/data/services/ModelService'
import { providerService } from '@main/data/services/ProviderService'
import { desktopRegionService } from '@main/services/DesktopRegionService'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import {
  isManagedCherryAiProviderId,
  isManagedCherryCloudModel,
  isManagedCherryProviderId
} from '@shared/data/presets/cherryai'
import { parseUniqueModelId, UniqueModelIdSchema } from '@shared/data/types/model'
import { isLoginBasedProvider } from '@shared/utils/provider'

import { defaultChatModel, defaultChatModelId } from '../subjectDefaults'
import { defineDoctorCheck, type DoctorContextBase, type DoctorProbeOutcome } from '../types'

const PROVIDER_SETTINGS_ACTION = [{ kind: 'navigate', target: '/settings/provider' }] as const

type ModelTarget = { readonly providerId: string; readonly modelId: string }

/** A global run judges the chat default; only there can the model be unset or malformed. */
async function defaultModelTarget(ctx: DoctorContextBase): Promise<ModelTarget | DoctorProbeOutcome<'provider-model'>> {
  const defaultModelId = await defaultChatModelId(ctx)
  if (!defaultModelId) {
    return {
      status: 'fail',
      attribution: 'user-fixable',
      detail: { variant: 'not_configured' },
      actions: PROVIDER_SETTINGS_ACTION,
      devMessage: 'No default model is configured'
    }
  }
  const parsed = UniqueModelIdSchema.safeParse(defaultModelId)
  if (!parsed.success) {
    return {
      status: 'fail',
      attribution: 'user-fixable',
      detail: { variant: 'invalid_id' },
      actions: PROVIDER_SETTINGS_ACTION,
      devMessage: 'The default model id is malformed',
      evidence: [{ key: 'defaultModelId', value: defaultModelId, dataClass: 'local_only' }]
    }
  }
  return parseUniqueModelId(parsed.data)
}

export const providerModel = defineDoctorCheck({
  id: 'provider-model',
  async run(ctx) {
    const target = ctx.subject ?? (await defaultModelTarget(ctx))
    if ('status' in target) return target
    const { providerId, modelId } = target
    let provider
    try {
      provider = providerService.getByProviderId(providerId)
    } catch (error) {
      if (!isDataApiNotFoundError(error)) throw error
      return {
        status: 'fail',
        attribution: 'user-fixable',
        detail: { variant: 'provider_unavailable' },
        actions: PROVIDER_SETTINGS_ACTION,
        devMessage: 'The model provider is unavailable',
        evidence: [{ key: 'providerId', value: providerId, dataClass: 'local_only' }]
      }
    }

    // Settings hides managed Cherry providers; `provider-cherry-enabled` offers the repair instead.
    if (!provider.isEnabled && isManagedCherryProviderId(provider.id)) {
      return {
        status: 'fail',
        attribution: 'app-bug',
        detail: { variant: 'managed_provider_disabled' },
        actions: [],
        devMessage: 'The managed Cherry provider is disabled',
        evidence: [{ key: 'providerId', value: providerId, dataClass: 'public' }]
      }
    }

    if (!provider.isEnabled) {
      return {
        status: 'fail',
        attribution: 'user-fixable',
        detail: { variant: 'provider_disabled' },
        actions: PROVIDER_SETTINGS_ACTION,
        devMessage: 'The model provider is disabled',
        evidence: [{ key: 'providerId', value: providerId, dataClass: 'local_only' }]
      }
    }

    try {
      modelService.getByKey(providerId, modelId)
    } catch (error) {
      if (!isDataApiNotFoundError(error)) throw error
      return {
        status: 'fail',
        attribution: 'user-fixable',
        detail: { variant: 'model_unavailable' },
        actions: PROVIDER_SETTINGS_ACTION,
        devMessage: 'The model is unavailable',
        evidence: [
          { key: 'providerId', value: providerId, dataClass: 'local_only' },
          { key: 'modelId', value: modelId, dataClass: 'local_only' }
        ]
      }
    }

    return { status: 'pass' }
  },
  fixes: {}
})

async function isCherryAccountSignedIn(): Promise<boolean> {
  const cloud = application.get('CherryCloudService')
  if (!cloud.isReady) throw new Error('Cherry account service is not ready')
  const status = await cloud.getStatus()
  if (status.phase === 'authorizing') throw new Error('Cherry account authorization is still in progress')
  return status.phase === 'signed-in'
}

export const providerApiKey = defineDoctorCheck({
  id: 'provider-api-key-present',
  async run(ctx) {
    const providerId = ctx.subject?.providerId ?? (await defaultChatModel(ctx))?.providerId
    if (!providerId) throw new Error('Default model configuration changed; rerun the provider-model check')

    let provider
    try {
      provider = providerService.getByProviderId(providerId)
    } catch (error) {
      if (!isDataApiNotFoundError(error)) throw error
      return {
        status: 'fail',
        attribution: 'user-fixable',
        detail: { variant: 'provider_unavailable', params: { provider: providerId } },
        actions: PROVIDER_SETTINGS_ACTION
      }
    }

    // Cherry Cloud authenticates with the signed-in account session instead of a key.
    if (isManagedCherryCloudModel(provider.id)) {
      if (await isCherryAccountSignedIn()) return { status: 'pass' }
      return {
        status: 'fail',
        attribution: 'user-fixable',
        detail: { variant: 'signed_out' },
        actions: [],
        devMessage: 'Cherry Cloud models need a signed-in Cherry account; sign in from the sidebar profile popup'
      }
    }

    // CherryAI authenticates with an app-issued key, never a user key.
    if (
      isManagedCherryAiProviderId(provider.id) ||
      isLoginBasedProvider(provider) ||
      provider.authOptional ||
      provider.apiKeys.some((key) => key.isEnabled)
    ) {
      return { status: 'pass' }
    }

    return {
      status: 'fail',
      attribution: 'user-fixable',
      detail: { variant: 'missing', params: { provider: provider.name } },
      actions: PROVIDER_SETTINGS_ACTION,
      devMessage: 'The model provider has no enabled API key',
      evidence: [{ key: 'providerId', value: providerId, dataClass: 'local_only' }]
    }
  },
  fixes: {}
})

export const cherryAccount = defineDoctorCheck({
  id: 'provider-cherry-account',
  async run() {
    if (desktopRegionService.getEdition() !== 'cn') return { status: 'pass' }
    if (await isCherryAccountSignedIn()) return { status: 'pass' }

    return {
      status: 'warn',
      attribution: 'user-fixable',
      detail: { variant: 'signed_out' },
      actions: [],
      devMessage: 'There is no valid Cherry account session; sign in from the sidebar profile popup'
    }
  },
  fixes: {}
})

export const cherryProvidersEnabled = defineDoctorCheck({
  id: 'provider-cherry-enabled',
  async run() {
    const disabled = providerService.listDisabledManagedCherryProviderIds()
    if (disabled.length === 0) return { status: 'pass' }

    return {
      status: 'fail',
      attribution: 'app-bug',
      detail: { variant: 'disabled' },
      actions: [{ kind: 'fix', fixId: 'enable' }],
      devMessage: 'Managed Cherry providers are disabled, so their models are missing from the model selector',
      evidence: [{ key: 'providerIds', value: disabled.join(', '), dataClass: 'public' }]
    }
  },
  fixes: {
    async enable() {
      providerService.enableManagedCherryProviders()
      return { status: 'fixed' }
    }
  }
})
