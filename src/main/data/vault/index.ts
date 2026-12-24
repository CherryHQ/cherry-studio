export { VaultService, VaultLockedError } from './VaultService'
export { OsKeyStore } from './OsKeyStore'
export { maskSecret } from './vaultMask'
export {
  type TransformVaultCredentials,
  authReference,
  authSchema,
  makeStoredAuthConfig,
  projectAuthConfig,
  mapMcpCredentials,
  mapRecord,
  channelSecrets
} from './vaultMigration'
export {
  isNewCredential,
  isSensitivePreference,
  mapPreferenceSecrets,
  projectPreferenceForRenderer,
  transformPreferenceForStorage
} from './sensitivePreferences'
