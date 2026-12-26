import { getVoiceVendor } from '../catalog/vendors'
import { VoiceRuntimeError } from '../contracts/errors'
import type { VoiceTransportDeps } from '../contracts/sessions'
import type { VoiceCapabilityKind, VoiceCredential, VoiceModelDescriptor, VoiceVendorId } from '../contracts/vendors'
import { buildHeaders, normalizeBaseUrl, requestJson, requireApiKey, stripV1Suffix } from '../internal/http'
import { classifyGeminiVoiceModel, classifyOpenAiVoiceModel } from './classifyModel'

export interface DiscoverVoiceModelsInput {
  readonly vendorId: VoiceVendorId
  readonly credential: VoiceCredential
  readonly signal?: AbortSignal
}

interface OpenAiModelsResponse {
  readonly data?: readonly { readonly id?: string; readonly owned_by?: string }[]
}

interface GeminiModelsResponse {
  readonly models?: readonly {
    readonly name?: string
    readonly displayName?: string
    readonly supportedGenerationMethods?: readonly string[]
  }[]
  readonly nextPageToken?: string
}

interface ElevenLabsModelItem {
  readonly model_id?: string
  readonly name?: string
  readonly can_do_text_to_speech?: boolean
}

function mergeVoiceModels(
  builtin: readonly VoiceModelDescriptor[],
  remote: readonly VoiceModelDescriptor[]
): VoiceModelDescriptor[] {
  const byId = new Map<string, VoiceModelDescriptor>()
  for (const model of builtin) {
    byId.set(model.id, model)
  }
  for (const model of remote) {
    const existing = byId.get(model.id)
    if (existing) {
      const mergedCapabilities = [...new Set([...existing.capabilities, ...model.capabilities])]
      byId.set(model.id, {
        ...existing,
        capabilities: mergedCapabilities
      })
    } else {
      byId.set(model.id, model)
    }
  }
  return [...byId.values()]
}

async function discoverOpenAiModels(
  vendorId: 'openai' | 'openai-compatible',
  credential: VoiceCredential,
  signal: AbortSignal | undefined,
  deps: VoiceTransportDeps | undefined
): Promise<VoiceModelDescriptor[]> {
  const vendor = getVoiceVendor(vendorId)
  const baseUrl = normalizeBaseUrl(credential.baseUrl, vendor.defaultBaseUrl, vendorId)
  const apiKey = credential.apiKey?.trim()
  const headers = buildHeaders(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, credential.headers)
  const response = await requestJson<OpenAiModelsResponse>(
    {
      url: `${baseUrl}/models`,
      headers,
      vendorId,
      signal
    },
    deps?.fetch
  )

  const remote: VoiceModelDescriptor[] = []
  for (const item of response.data ?? []) {
    const id = item.id?.trim()
    if (!id) continue
    const capabilities = classifyOpenAiVoiceModel(id)
    if (capabilities.length === 0) continue
    remote.push({
      id,
      name: id,
      vendorId,
      capabilities,
      source: 'remote'
    })
  }
  return mergeVoiceModels(vendor.builtinModels, remote)
}

async function discoverGeminiModels(
  credential: VoiceCredential,
  signal: AbortSignal | undefined,
  deps: VoiceTransportDeps | undefined
): Promise<VoiceModelDescriptor[]> {
  const vendor = getVoiceVendor('gemini')
  const apiKey = requireApiKey(credential, 'gemini')
  const rawBase = normalizeBaseUrl(credential.baseUrl, vendor.defaultBaseUrl, 'gemini').replace(/\/v1(?:beta)?$/, '')
  const modelsUrl = `${rawBase}/v1beta/models`
  const headers = buildHeaders({ 'x-goog-api-key': apiKey }, credential.headers)

  const seenTokens = new Set<string>()
  const remote: VoiceModelDescriptor[] = []
  let pageToken: string | undefined

  do {
    const url = pageToken ? `${modelsUrl}?pageToken=${encodeURIComponent(pageToken)}` : modelsUrl
    const page = await requestJson<GeminiModelsResponse>({ url, headers, vendorId: 'gemini', signal }, deps?.fetch)
    for (const item of page.models ?? []) {
      const rawName = item.name?.trim()
      if (!rawName) continue
      const id = rawName.startsWith('models/') ? rawName.slice(7) : rawName
      const capabilities = classifyGeminiVoiceModel(id, item.supportedGenerationMethods ?? [])
      if (capabilities.length === 0) continue
      remote.push({
        id,
        name: item.displayName?.trim() || id,
        vendorId: 'gemini',
        capabilities,
        sampleRate: 24000,
        source: 'remote'
      })
    }
    pageToken = page.nextPageToken
    if (pageToken) {
      if (seenTokens.has(pageToken)) {
        throw new VoiceRuntimeError('protocol', 'Gemini model list returned a repeated page token.', {
          vendorId: 'gemini'
        })
      }
      seenTokens.add(pageToken)
    }
  } while (pageToken)

  return mergeVoiceModels(vendor.builtinModels, remote)
}

async function discoverElevenLabsModels(
  credential: VoiceCredential,
  signal: AbortSignal | undefined,
  deps: VoiceTransportDeps | undefined
): Promise<VoiceModelDescriptor[]> {
  const vendor = getVoiceVendor('elevenlabs')
  const apiKey = requireApiKey(credential, 'elevenlabs')
  const baseUrl = stripV1Suffix(normalizeBaseUrl(credential.baseUrl, vendor.defaultBaseUrl, 'elevenlabs'))
  const headers = buildHeaders({ 'xi-api-key': apiKey }, credential.headers)
  const items = await requestJson<readonly ElevenLabsModelItem[]>(
    {
      url: `${baseUrl}/v1/models`,
      headers,
      vendorId: 'elevenlabs',
      signal
    },
    deps?.fetch
  )

  const remote: VoiceModelDescriptor[] = []
  for (const item of Array.isArray(items) ? items : []) {
    const id = item.model_id?.trim()
    if (!id) continue
    const capabilities: VoiceCapabilityKind[] = []
    if (item.can_do_text_to_speech) {
      capabilities.push('tts-stream', 'tts-batch')
    }
    if (capabilities.length === 0) continue
    remote.push({
      id,
      name: item.name?.trim() || id,
      vendorId: 'elevenlabs',
      capabilities,
      source: 'remote'
    })
  }

  return mergeVoiceModels(vendor.builtinModels, remote)
}

/**
 * Independently discovers voice models (Realtime S2S, TTS, STT) directly from vendor endpoints,
 * bypassing chat-model listing filters.
 */
export async function discoverVoiceModels(
  input: DiscoverVoiceModelsInput,
  deps?: VoiceTransportDeps
): Promise<VoiceModelDescriptor[]> {
  if (input.signal?.aborted) {
    throw new VoiceRuntimeError('aborted', 'Voice model discovery aborted.', {
      vendorId: input.vendorId
    })
  }

  switch (input.vendorId) {
    case 'openai':
    case 'openai-compatible':
      return discoverOpenAiModels(input.vendorId, input.credential, input.signal, deps)
    case 'gemini':
      return discoverGeminiModels(input.credential, input.signal, deps)
    case 'elevenlabs':
      return discoverElevenLabsModels(input.credential, input.signal, deps)
    case 'volcengine':
    case 'minimax':
      return [...getVoiceVendor(input.vendorId).builtinModels]
  }
}
