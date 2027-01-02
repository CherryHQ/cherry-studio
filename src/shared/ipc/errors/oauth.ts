/** OAuth-domain IpcApi error codes. Import directly from this module on both sides. */
export const oauthErrorCodes = {
  /** The user cancelled a pending browser authorization flow. */
  SIGN_IN_CANCELLED: 'OAUTH_SIGN_IN_CANCELLED',
  /** The user or the provider declined the authorization in the browser. */
  SIGN_IN_DENIED: 'OAUTH_SIGN_IN_DENIED',
  /** Another program holds the loopback callback port (carries `{ port }`). */
  CALLBACK_PORT_IN_USE: 'OAUTH_CALLBACK_PORT_IN_USE',
  /** The configured issuer is not an https URL (http is allowed on loopback only). */
  OIDC_ISSUER_INSECURE: 'OAUTH_OIDC_ISSUER_INSECURE',
  /** The issuer did not return a usable OpenID configuration. */
  OIDC_DISCOVERY_FAILED: 'OAUTH_OIDC_DISCOVERY_FAILED'
} as const
