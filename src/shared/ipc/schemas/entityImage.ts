import * as z from 'zod'

import { CHERRY_IP_COLOR_IDS, CHERRY_IP_OUTFIT_IDS } from '@cherrystudio/cherry-avatar'
import { LogoKeySchema } from '@shared/data/api/schemas/logoKey'

/**
 * Shared entity-image schema atoms — the `LogoImageIntent` union and its byte
 * guard, reused by the per-domain set-logo commands (`provider.set_logo` in
 * `./provider`, `mini_app.settings.set_logo` in `./miniApp`). The routes live in those
 * domain files; this module holds only the shared pieces. `LogoKeySchema` is the
 * shared no-dep leaf, also used by the DataApi `logo.ts`.
 */

/**
 * Max image bytes accepted over IPC. The renderer normalizes uploads to a 128×128
 * WebP (tens of KB) before sending, so this is a tight defense-in-depth bound on the
 * already-processed payload, not the original file size.
 */
export const MAX_ENTITY_IMAGE_BYTES = 1024 * 1024

/** Normalized image bytes — a non-empty `Uint8Array` within the size cap. */
export const ImageBytesSchema = z
  .instanceof(Uint8Array)
  .refine((u) => u.byteLength > 0 && u.byteLength <= MAX_ENTITY_IMAGE_BYTES, 'image bytes out of range')

/**
 * Logo intent for a set-logo command: raw image bytes (main creates the file),
 * a preset key (stored on `logoKey`), or default (reset to the bundled icon).
 */
export const LogoImageIntentSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('image'), data: ImageBytesSchema }),
  z.strictObject({ kind: z.literal('key'), key: LogoKeySchema }),
  z.strictObject({ kind: z.literal('default') })
])
export type LogoImageIntent = z.infer<typeof LogoImageIntentSchema>

/** Declarative IPC schemas for Cherry IP preset avatars. */
export const CherryIpOutfitIdSchema = z.enum(CHERRY_IP_OUTFIT_IDS)
export const CherryIpColorIdSchema = z.enum(CHERRY_IP_COLOR_IDS)
/** A curated color ID or a user-picked lowercase `#rrggbb` body color. */
export const CherryIpColorSchema = z.union([
  CherryIpColorIdSchema,
  z.custom<`#${string}`>((value) => typeof value === 'string' && /^#[0-9a-f]{6}$/.test(value))
])
