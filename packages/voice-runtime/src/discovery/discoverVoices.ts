import { getVoiceVendor } from '../catalog/vendors'
import { VoiceRuntimeError } from '../contracts/errors'
import type { VoiceTransportDeps } from '../contracts/sessions'
import type { VoiceCredential, VoiceVendorId, VoiceVoiceDescriptor } from '../contracts/vendors'
import { buildHeaders, normalizeBaseUrl, requestJson, requireApiKey, stripV1Suffix } from '../internal/http'

export interface DiscoverVoiceVoicesInput {
  readonly vendorId: VoiceVendorId
  readonly credential: VoiceCredential
  readonly signal?: AbortSignal
}

interface ElevenLabsVoicesResponse {
  readonly voices?: readonly {
    readonly voice_id?: string
    readonly name?: string
    readonly category?: string
    readonly preview_url?: string
    readonly labels?: Readonly<Record<string, string>>
  }[]
}

interface MiniMaxVoiceItem {
  readonly voice_id?: string
  readonly voice_name?: string
  readonly description?: readonly string[]
}

interface MiniMaxGetVoiceResponse {
  readonly base_resp?: { readonly status_code?: number; readonly status_msg?: string }
  readonly system_voice?: readonly MiniMaxVoiceItem[]
  readonly voice_cloning?: readonly MiniMaxVoiceItem[]
  readonly voice_generation?: readonly MiniMaxVoiceItem[]
}

function mergeVoices(
  remote: readonly VoiceVoiceDescriptor[],
  builtin: readonly VoiceVoiceDescriptor[]
): VoiceVoiceDescriptor[] {
  const byId = new Map<string, VoiceVoiceDescriptor>()
  for (const voice of remote) {
    byId.set(voice.id, voice)
  }
  for (const voice of builtin) {
    if (!byId.has(voice.id)) {
      byId.set(voice.id, voice)
    }
  }
  return [...byId.values()]
}

async function discoverElevenLabsVoices(
  credential: VoiceCredential,
  signal: AbortSignal | undefined,
  deps: VoiceTransportDeps | undefined
): Promise<VoiceVoiceDescriptor[]> {
  const vendor = getVoiceVendor('elevenlabs')
  const apiKey = requireApiKey(credential, 'elevenlabs')
  const baseUrl = stripV1Suffix(normalizeBaseUrl(credential.baseUrl, vendor.defaultBaseUrl, 'elevenlabs'))
  const headers = buildHeaders({ 'xi-api-key': apiKey }, credential.headers)
  const response = await requestJson<ElevenLabsVoicesResponse>(
    {
      url: `${baseUrl}/v1/voices`,
      headers,
      vendorId: 'elevenlabs',
      signal
    },
    deps?.fetch
  )

  const remote: VoiceVoiceDescriptor[] = []
  for (const item of response.voices ?? []) {
    const id = item.voice_id?.trim()
    if (!id) continue
    const rawGender = item.labels?.gender?.toLowerCase()
    const gender = rawGender === 'female' || rawGender === 'male' || rawGender === 'neutral' ? rawGender : undefined
    remote.push({
      id,
      name: item.name?.trim() || id,
      vendorId: 'elevenlabs',
      language: item.labels?.language,
      gender,
      style: item.labels?.description || item.labels?.use_case,
      category: item.category === 'cloned' ? 'cloned' : 'remote',
      previewUrl: item.preview_url
    })
  }
  return remote.length > 0 ? remote : [...vendor.builtinVoices]
}

function mapMiniMaxVoices(
  items: readonly MiniMaxVoiceItem[] | undefined,
  category: VoiceVoiceDescriptor['category']
): VoiceVoiceDescriptor[] {
  const result: VoiceVoiceDescriptor[] = []
  for (const item of items ?? []) {
    const id = item.voice_id?.trim()
    if (!id) continue
    result.push({
      id,
      name: item.voice_name?.trim() || id,
      vendorId: 'minimax',
      style: item.description?.[0],
      category
    })
  }
  return result
}

async function discoverMiniMaxVoices(
  credential: VoiceCredential,
  signal: AbortSignal | undefined,
  deps: VoiceTransportDeps | undefined
): Promise<VoiceVoiceDescriptor[]> {
  const vendor = getVoiceVendor('minimax')
  const apiKey = requireApiKey(credential, 'minimax')
  const fallbackBase = (credential.region && vendor.regionalBaseUrls?.[credential.region]) ?? vendor.defaultBaseUrl
  const baseUrl = stripV1Suffix(normalizeBaseUrl(credential.baseUrl, fallbackBase, 'minimax'))
  const headers = buildHeaders(
    {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    credential.headers
  )
  const response = await requestJson<MiniMaxGetVoiceResponse>(
    {
      url: `${baseUrl}/v1/get_voice`,
      method: 'POST',
      headers,
      body: { voice_type: 'all' },
      vendorId: 'minimax',
      signal
    },
    deps?.fetch
  )

  if (response.base_resp?.status_code && response.base_resp.status_code !== 0) {
    throw new VoiceRuntimeError(
      'protocol',
      response.base_resp.status_msg || `MiniMax get_voice error ${response.base_resp.status_code}`,
      { vendorId: 'minimax' }
    )
  }

  const remote = [
    ...mapMiniMaxVoices(response.voice_cloning, 'cloned'),
    ...mapMiniMaxVoices(response.voice_generation, 'designed'),
    ...mapMiniMaxVoices(response.system_voice, 'builtin')
  ]
  return mergeVoices(remote, vendor.builtinVoices)
}

/**
 * Discovers system, cloned, and designed voices for vendors with voice listing endpoints,
 * falling back to curated built-in voices for others.
 */
export async function discoverVoiceVoices(
  input: DiscoverVoiceVoicesInput,
  deps?: VoiceTransportDeps
): Promise<VoiceVoiceDescriptor[]> {
  if (input.signal?.aborted) {
    throw new VoiceRuntimeError('aborted', 'Voice list discovery aborted.', {
      vendorId: input.vendorId
    })
  }

  switch (input.vendorId) {
    case 'elevenlabs':
      return discoverElevenLabsVoices(input.credential, input.signal, deps)
    case 'minimax':
      return discoverMiniMaxVoices(input.credential, input.signal, deps)
    case 'openai':
    case 'gemini':
    case 'volcengine':
    case 'openai-compatible':
      return [...getVoiceVendor(input.vendorId).builtinVoices]
  }
}
