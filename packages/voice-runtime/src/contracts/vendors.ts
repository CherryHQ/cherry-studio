import type { PcmSampleRate } from './audio'

export type VoiceVendorId = 'openai' | 'gemini' | 'volcengine' | 'minimax' | 'elevenlabs' | 'openai-compatible'

export type VoiceCapabilityKind = 'stt-batch' | 'tts-batch' | 'tts-stream' | 'realtime-s2s'

export type VoiceRegion = 'cn' | 'global'

export interface VoiceCredential {
  readonly apiKey?: string
  /** Complete endpoint prefix, including any version path chosen by the host. */
  readonly baseUrl?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly region?: VoiceRegion
  /** Volcengine Openspeech App ID */
  readonly appId?: string
  /** Volcengine Openspeech Access Token */
  readonly accessToken?: string
  /** Volcengine Resource ID (e.g. volc.bigasr.sauc.duration / volc.service_type.10029) */
  readonly resourceId?: string
  /** Volcengine Cluster name when applicable */
  readonly cluster?: string
}

export interface VoiceModelDescriptor {
  readonly id: string
  readonly name: string
  readonly vendorId: VoiceVendorId
  readonly capabilities: readonly VoiceCapabilityKind[]
  readonly recommended?: boolean
  readonly defaultVoiceId?: string
  readonly sampleRate?: PcmSampleRate
  readonly languages?: readonly string[]
  readonly deprecatedAfter?: string
  readonly source: 'builtin' | 'remote'
}

export interface VoiceVoiceDescriptor {
  readonly id: string
  readonly name: string
  readonly vendorId: VoiceVendorId
  readonly language?: string
  readonly gender?: 'female' | 'male' | 'neutral'
  readonly style?: string
  readonly category?: 'builtin' | 'cloned' | 'designed' | 'remote'
  readonly capabilities?: readonly VoiceCapabilityKind[]
  readonly compatibleModels?: readonly string[]
  readonly previewUrl?: string
}

export interface ChatAccountLinkRule {
  readonly presetProviderIds?: readonly string[]
  readonly hosts?: readonly string[]
  readonly pathPrefixes?: readonly string[]
  readonly region?: VoiceRegion
}

export type VoiceCredentialField = 'apiKey' | 'baseUrl' | 'appId' | 'accessToken' | 'resourceId'

export interface VoiceRealtimeCapabilities {
  readonly transports: readonly ('webrtc' | 'ws')[]
  readonly supportsTools: boolean
  readonly supportsLanguage: boolean
  readonly supportsVadEagerness: boolean
  readonly supportsNoiseReduction: boolean
}

export interface VoiceVendorDescriptor {
  readonly realtimeCapabilities?: VoiceRealtimeCapabilities
  readonly id: VoiceVendorId
  readonly name: string
  readonly capabilities: readonly VoiceCapabilityKind[]
  readonly defaultBaseUrl: string
  readonly regionalBaseUrls?: Partial<Record<VoiceRegion, string>>
  readonly requiredCredentialFields: readonly VoiceCredentialField[]
  readonly chatAccountLinks: readonly ChatAccountLinkRule[]
  readonly supportsModelDiscovery: boolean
  readonly supportsVoiceDiscovery: boolean
  readonly builtinModels: readonly VoiceModelDescriptor[]
  readonly builtinVoices: readonly VoiceVoiceDescriptor[]
}

/**
 * Minimal runtime-neutral projection of a configured chat provider.
 * Keeps `packages/voice-runtime` completely decoupled from app-level entity schemas.
 */
export interface ChatProviderSnapshot {
  readonly id: string
  readonly name: string
  readonly presetProviderId?: string | null
  readonly baseUrl: string
  readonly isEnabled: boolean
  readonly authType: string
  readonly hasApiKey: boolean
}

export interface MatchedVoiceAccount {
  readonly vendorId: VoiceVendorId
  readonly source: 'chat-provider' | 'standalone'
  readonly providerId?: string
  readonly providerName?: string
  readonly baseUrl: string
  readonly region?: VoiceRegion
  readonly capabilities: readonly VoiceCapabilityKind[]
}
