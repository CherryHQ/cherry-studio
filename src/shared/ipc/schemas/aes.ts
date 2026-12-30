import * as z from 'zod'

import { defineRoute } from '../define'

/**
 * AES IPC schemas — AES-256-CBC decryption with a caller-supplied key, done in main because
 * the renderer has no Node `crypto`. `encryptedData` and `iv` are hex strings.
 */
export const aesRequestSchemas = {
  'aes.decrypt': defineRoute({
    input: z.strictObject({ encryptedData: z.string(), iv: z.string(), secretKey: z.string() }),
    output: z.string()
  })
}
