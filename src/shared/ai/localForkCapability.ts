import * as z from 'zod'

/**
 * Declarative native fork support level of a runtime or local harness preset.
 *
 * - `'available'`: natively supported by the runtime protocol/SDK.
 * - `'if-advertised'`: discovered dynamically at handshake or turn time
 *   (e.g. ACP `sessionCapabilities.fork`, `cursor_update`, or Kiro v3 `messageId`).
 * - `'unavailable'`: runtime protocol/SDK exposes no native fork API.
 */
export const LocalForkSupportSchema = z.enum(['available', 'if-advertised', 'unavailable'])
export type LocalForkSupport = z.infer<typeof LocalForkSupportSchema>

/**
 * Declarative split between session-head native cloning (`fork`) and
 * turn-bounded truncation (`forkTurn`, enabling arbitrary historical forks and
 * native in-place edit-and-resend).
 */
export const LocalForkCapabilitiesSchema = z.strictObject({
  fork: LocalForkSupportSchema,
  forkTurn: LocalForkSupportSchema
})
export type LocalForkCapabilities = z.infer<typeof LocalForkCapabilitiesSchema>
