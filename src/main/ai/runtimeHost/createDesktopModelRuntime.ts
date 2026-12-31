/**
 * Desktop (Electron) host adapter for `@cherrystudio/model-runtime`.
 *
 * Supplies Desktop-specific I/O and platform capabilities without duplicating
 * any routing, protocol, or failover policy:
 * - Chromium `net.fetch` (`customFetch`) for standard requests;
 * - Node `undici` long-timeout `Agent` when `runtimeMeta?.longRunning === true`;
 * - Desktop credential resolution (`ProviderService`, `CopilotService`);
 * - Desktop i18n error formatting (`t()`);
 * - Optional cloud extensions (`@cherrystudio/model-runtime/providers-cloud`)
 *   plus Desktop-only local/bespoke extensions (`comfyui`, `local-llm`, `local-embedding`).
 */

import { cloudExtensions } from '@cherrystudio/model-runtime/providers-cloud'
import {
  bearerAuth,
  createModelRuntime,
  type ModelRuntime,
  type ResolvedCredential,
  type RuntimeFetchFunction,
  type UnifiedModelRuntimeHost
} from '@cherrystudio/model-runtime/runtime'
import { loggerService } from '@logger'
import { providerRegistryService } from '@main/data/services/ProviderRegistryService'
import { providerService } from '@main/data/services/ProviderService'
import { t } from '@main/i18n'
import { copilotService } from '@main/services/CopilotService'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import { COPILOT_DEFAULT_HEADERS } from '../provider/constants'
import { AiHubMixExtension, ComfyuiExtension, LocalEmbeddingExtension, LocalLlmExtension } from '../provider/extensions'
import { customFetch } from '../utils/customFetch'
import { desktopLongRunningFetch } from './longRunningFetch'

export { desktopLongRunningFetch }

const logger = loggerService.withContext('DesktopModelRuntime')

export const desktopRuntimeFetch: RuntimeFetchFunction = (input, init) => {
  if (init?.runtimeMeta?.longRunning) {
    return desktopLongRunningFetch(input, init)
  }
  return customFetch(input, init)
}

async function resolveDesktopAuth(
  candidate: Parameters<NonNullable<UnifiedModelRuntimeHost['resolveAuth']>>[0],
  route: Parameters<NonNullable<UnifiedModelRuntimeHost['resolveAuth']>>[1]
): Promise<ResolvedCredential> {
  if (route.adapterId === 'github-copilot-openai-compatible') {
    const { token } = await copilotService.getToken(COPILOT_DEFAULT_HEADERS)
    return {
      apiKey: token,
      auth: bearerAuth(token),
      extraHeaders: { ...COPILOT_DEFAULT_HEADERS },
      receipt: { attribution: 'auth', method: 'oauth' }
    }
  }

  if (route.adapterId === 'bedrock') {
    const authConfig = providerService.getAuthConfigForRuntime(candidate.provider.id)
    if (authConfig?.type === 'iam-aws') {
      return {
        providerSettingsOverrides: {
          region: authConfig.region?.trim() || undefined,
          ...(authConfig.accessKeyId && { accessKeyId: authConfig.accessKeyId }),
          ...(authConfig.secretAccessKey && { secretAccessKey: authConfig.secretAccessKey })
        },
        receipt: { attribution: 'auth', method: 'iam-aws' }
      }
    }
  }

  if (
    route.adapterId === 'google-vertex' ||
    route.adapterId === 'google-vertex-anthropic' ||
    route.adapterId === 'google-vertex-maas'
  ) {
    const authConfig = providerService.getAuthConfigForRuntime(candidate.provider.id)
    if (authConfig?.type === 'iam-gcp') {
      return {
        providerSettingsOverrides: {
          project: authConfig.project,
          location: authConfig.location,
          ...(authConfig.credentials ? { googleCredentials: authConfig.credentials } : {})
        },
        receipt: { attribution: 'auth', method: 'iam-gcp' }
      }
    }
  }

  if (candidate.provider.id === SystemProviderIds.comfyui || candidate.provider.id === 'local-llm') {
    return { receipt: { attribution: 'unknown' } }
  }

  const resolved = providerService.resolveApiKey(candidate.provider.id)
  return {
    apiKey: resolved.value,
    auth: resolved.value ? bearerAuth(resolved.value) : undefined,
    receipt: resolved.apiKeySelection
  }
}

export function createDesktopModelRuntime(overrides: Partial<UnifiedModelRuntimeHost> = {}): ModelRuntime {
  return createModelRuntime({
    logger,
    fetch: desktopRuntimeFetch,
    resolveAuth: resolveDesktopAuth,
    formatError: (code, fallback) => {
      const translated = t(code)
      return translated && translated !== code ? translated : fallback
    },
    isCanonicalProvider: (id) => providerRegistryService.isRegistryProvider(id),
    extensions: [...cloudExtensions, AiHubMixExtension, ComfyuiExtension, LocalEmbeddingExtension, LocalLlmExtension],
    ...overrides
  })
}

let cachedDesktopModelRuntime: ModelRuntime | undefined

export function getDesktopModelRuntime(): ModelRuntime {
  cachedDesktopModelRuntime ??= createDesktopModelRuntime()
  return cachedDesktopModelRuntime
}
