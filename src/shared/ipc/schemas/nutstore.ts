import * as z from 'zod'

import { defineRoute } from '../define'

const nutstoreAccountSchema = z.object({
  username: z.string(),
  userid: z.string(),
  access_token: z.string()
})

const nutstoreFileStatSchema = z.object({
  filename: z.string(),
  basename: z.string(),
  lastmod: z.string(),
  size: z.number(),
  type: z.enum(['file', 'directory']),
  etag: z.string().nullable(),
  mime: z.string().optional()
})

/**
 * Nutstore IPC schemas — SSO sign-in and the folder picker of the Nutstore backup target.
 *
 * `decrypt_token` answers `null` when the stored SSO token cannot be decrypted, so callers
 * treat a bad token as "not signed in" instead of handling an error.
 * `get_directory_contents` takes the WebDAV Basic credential (`base64(username:access_token)`).
 */
export const nutstoreRequestSchemas = {
  'nutstore.get_sso_url': defineRoute({ input: z.void(), output: z.string() }),
  'nutstore.decrypt_token': defineRoute({ input: z.string(), output: nutstoreAccountSchema.nullable() }),
  'nutstore.get_directory_contents': defineRoute({
    input: z.strictObject({ token: z.string().min(1), path: z.string() }),
    output: z.array(nutstoreFileStatSchema)
  })
}
