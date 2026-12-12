/** OAuth-domain IpcApi error codes. Import directly from this module on both sides. */
export const oauthErrorCodes = {
  /** The user cancelled a pending browser authorization flow. */
  SIGN_IN_CANCELLED: 'OAUTH_SIGN_IN_CANCELLED',
  AUTHENTICATION_REQUIRED: 'OAUTH_AUTHENTICATION_REQUIRED'
} as const
