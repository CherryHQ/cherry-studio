import * as z from 'zod'

import { defineRoute } from '../define'

/**
 * OAuth IPC schemas — sign-in / token-state / logout for the login-based
 * providers, driven by the main process through the shared `OAuthRuntimeService`
 * + its provider definitions (`providers/<id>.ts`).
 *
 * The base operations are provider-generic: a fixed set carries the target
 * `providerId`, and the handler drives providers through the shared runtime.
 * Providers with custom inputs or results keep those contracts in their own
 * domain instead of widening this surface.
 *
 * Codex and Grok CLI use an HTTP loopback callback through `sign_in`. CherryIN
 * shares the runtime but keeps its provider-specific IPC contract under
 * `cherryin.sign_in`.
 *
 * `sign_in` and `get_account` return only the account id; OAuth tokens stay in
 * main. Providers without an account concept resolve `{ accountId: null }`.
 *
 * The authorization link stays in main as well: `sign_in.copy_link` and
 * `sign_in.reopen_browser` act on it for a window observing the sign-in, and
 * resolve `inactive` once it is no longer waiting for the browser.
 *
 * `check_external_login` covers the other login shape — providers whose
 * credential lives in an external CLI's store (`authMethods` includes
 * `'external-cli'`, e.g. Claude Code) rather than an app-held token. It is a
 * read-only presence probe; no credential is read or returned.
 */

/** The account a provider associates with the session (Codex's ChatGPT id), or null. */
const oauthAccountSchema = z.object({ accountId: z.string().nullable() })

const signInAttachResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('not-found') }),
  z.object({ status: z.literal('completed'), account: oauthAccountSchema })
])

/** Every route targets one provider, named by its runtime id. */
const providerInput = z.object({ providerId: z.string() })
const signInObservationInput = providerInput.extend({ requestId: z.string().min(1) })

export const oauthRequestSchemas = {
  'oauth.sign_in': defineRoute({ input: signInObservationInput, output: oauthAccountSchema }),
  'oauth.sign_in.attach': defineRoute({ input: signInObservationInput, output: signInAttachResultSchema }),
  'oauth.cancel_sign_in': defineRoute({ input: signInObservationInput, output: z.void() }),
  'oauth.sign_in.copy_link': defineRoute({
    input: signInObservationInput,
    output: z.object({ outcome: z.enum(['copied', 'inactive']) })
  }),
  'oauth.sign_in.reopen_browser': defineRoute({
    input: signInObservationInput,
    output: z.object({ outcome: z.enum(['opened', 'failed', 'inactive']) })
  }),
  'oauth.has_token': defineRoute({ input: providerInput, output: z.boolean() }),
  'oauth.get_account': defineRoute({ input: providerInput, output: oauthAccountSchema }),
  'oauth.logout': defineRoute({ input: providerInput, output: z.void() }),
  'oauth.tokendance.authorize_api_key': defineRoute({ input: z.void(), output: z.string().min(1) }),
  'oauth.check_external_login': defineRoute({ input: providerInput, output: z.boolean() })
}

export type OAuthEventSchemas = {
  /** Sent to the windows observing a sign-in whose system browser could not be opened. */
  'oauth.sign_in.browser_open_failed': { providerId: string }
}
