import * as z from 'zod'

import { defineRoute } from '../define'

const headersSchema = z.record(z.string(), z.string())

const accessTokenInput = z.strictObject({ accessToken: z.string().min(1) })
const headersInput = z.strictObject({ headers: headersSchema.optional() })

/**
 * GitHub Copilot IPC schemas — the device-code sign-in and the Copilot session token.
 *
 * `get_copilot_token` polls GitHub until the user approves the device code and answers
 * with the GitHub OAuth access token. `save_copilot_token` stores that access token
 * encrypted in main, and `get_token` exchanges the stored one for a Copilot session token.
 */
export const copilotRequestSchemas = {
  'copilot.get_auth_message': defineRoute({
    input: headersInput,
    output: z.object({ device_code: z.string(), user_code: z.string(), verification_uri: z.string() })
  }),
  'copilot.get_copilot_token': defineRoute({
    input: z.strictObject({ deviceCode: z.string().min(1), headers: headersSchema.optional() }),
    output: z.object({ access_token: z.string() })
  }),
  'copilot.save_copilot_token': defineRoute({ input: accessTokenInput, output: z.void() }),
  'copilot.get_token': defineRoute({ input: headersInput, output: z.object({ token: z.string() }) }),
  'copilot.logout': defineRoute({ input: z.void(), output: z.void() }),
  'copilot.get_user': defineRoute({
    input: accessTokenInput,
    output: z.object({ login: z.string(), avatar: z.string() })
  })
}
