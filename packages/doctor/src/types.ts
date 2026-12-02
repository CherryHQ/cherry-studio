export type SupportedPlatform = 'darwin' | 'linux' | 'win32'

export type BackupMode = 'full' | 'db' | 'minimal'

export type ModelChoice = 'auto' | 'manual'

export type FindingSeverity = 'info' | 'warning' | 'error'

export interface Finding {
  category: string
  severity: FindingSeverity
  summary: string
  evidence?: string
}

export interface ProviderRow {
  providerId: string
  presetProviderId: string | null
  name: string
  endpointConfigs: Record<string, { baseUrl?: string }> | null
  apiKeys: Array<{ key?: string; isEnabled?: boolean }> | null
  isEnabled: boolean
  orderKey: string | null
}

export interface ModelRow {
  id: string
  providerId: string
  modelId: string
  name: string | null
  capabilities: string[] | null
  contextWindow: number | null
  pricing: {
    input?: { price?: number }
    output?: { price?: number }
  } | null
  isUserAdded: boolean
  orderKey: string | null
}

export interface Candidate {
  providerId: string
  presetProviderId: string | null
  providerName: string
  modelId: string
  displayName: string
  baseUrl: string
  apiKey: string
  capabilities: string[]
  contextWindow: number | null
  pricePerMillion: number | null
  isUserAdded: boolean
}

export interface DbFingerprint {
  size: number
  mtimeMs: number
  headSha256: string
}

export interface DiagnosisReport {
  findings: Finding[]
  fingerprint: DbFingerprint | null
}

export interface BackupResult {
  path: string
  sha256: string
  mode: BackupMode
  createdAt: string
}
