import { IMAGE_PARAM_CATALOG_KEYS } from '@cherrystudio/provider-registry'
import { prefetch } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import type { ImageGenerationMode, ImageGenerationSupport } from '@shared/data/types/model'
import type { PaintingMode } from '@shared/data/types/painting'

import { type BaseConfigItem, isOptionsConfigItem } from '../form/baseConfigItem'
import { controlValue, optionalParamNumber } from '../form/fieldValue'
import { imageGenerationToFields } from '../form/imageGenerationToFields'

const logger = loggerService.withContext('paintings/modelFieldReset')

/**
 * Diff a painting's form-field state against the model it's about to use.
 * Returns a patch to merge into `painting.params` that:
 *   1. Nulls fields the old model wrote but the new model doesn't accept
 *      (otherwise stale `aspectRatio` / `styleType` / etc. would leak to the
 *      wire on a model that rejects them).
 *   2. Populates defaults for unset fields except size. A missing size
 *      remains implicit until submit so each model can supply its own default.
 *   3. Resets carry-over values the new model can't accept: enum/select
 *      values absent from the new `options` list, and range/slider values
 *      outside the new `[min, max]` window. Transports forward these
 *      unclamped and a controlled Radix slider won't self-correct, so a
 *      stale pick would otherwise reach the vendor verbatim.
 *
 * Apply alongside `{ model: newModelId }` in `usePaintingModelSwitch` so
 * post-switch state contains exactly the fields the new model accepts AND
 * the visible defaults match what the wire will actually receive.
 *
 * Returns `{}` when the new model has no registry block (custom or
 * user-named models without an `imageGeneration` entry) — no info, no
 * patch. Same-provider switches (including the first model selection, where
 * `oldModelId` is undefined) and cross-provider switches to the same
 * `apiModelId` diff through here; cross-provider switches to a *different*
 * model still go through `createDefaultPainting`, which starts from a clean
 * slate.
 */
export async function computeModelFieldReset(input: {
  /** Legacy single-provider shorthand; prefer oldProviderId/newProviderId. */
  providerId?: string
  oldProviderId?: string
  newProviderId?: string
  oldModelId: string | undefined
  newModelId: string
  mode: ImageGenerationMode | undefined
  /**
   * Mode the painting was in before the switch, when it differs from `mode`
   * (upscale → generate). Its fields are cleared too, alongside `mode`'s.
   */
  oldMode?: ImageGenerationMode
  currentValues?: Record<string, unknown>
}): Promise<Record<string, unknown>> {
  const oldProvider = input.oldProviderId ?? input.providerId
  const newProvider = input.newProviderId ?? input.providerId
  if (!newProvider) return {}
  const { oldModelId, newModelId, mode, oldMode, currentValues = {} } = input
  // Same model on the same provider: nothing to diff. Note the same
  // `apiModelId` on a *different* provider intentionally falls through —
  // registry blocks can differ per provider, so diff them instead of
  // returning early.
  if (oldModelId && oldModelId === newModelId && oldProvider === newProvider) return {}

  const [oldSupport, newSupport] = await Promise.all([
    oldModelId && oldProvider ? fetchSupport(oldProvider, oldModelId) : Promise.resolve(undefined),
    fetchSupport(newProvider, newModelId)
  ])

  const oldItems = oldSupport
    ? [
        ...imageGenerationToFields(oldSupport, { mode }),
        ...(oldMode && oldMode !== mode ? imageGenerationToFields(oldSupport, { mode: oldMode }) : [])
      ]
    : []
  const newItems = newSupport ? imageGenerationToFields(newSupport, { mode }) : []
  if (newItems.length === 0) return {}

  const collectKeys = (items: BaseConfigItem[]): Set<string> => {
    const keys = new Set<string>()
    for (const item of items) {
      if (item.key) keys.add(item.key)
      // `customSize` widget aliases multiple persisted fields under one
      // BaseConfigItem (zhipu cogview). Collect each so the reset doesn't
      // half-clear the trio.
      if (item.type === 'customSize') {
        keys.add(item.widthKey)
        keys.add(item.heightKey)
        keys.add(item.sizeKey)
      }
    }
    return keys
  }

  const oldKeys = collectKeys(oldItems)
  const newKeys = collectKeys(newItems)

  const patch: Record<string, unknown> = {}
  for (const key of oldKeys) {
    if (!newKeys.has(key)) patch[key] = undefined
  }
  // A model with no registry block cannot say which fields it owned, so its values would otherwise
  // survive into a destination that never accepted them: GPT Image's background and outputFormat
  // reaching DALL-E after a switch through a user-added model. Clear the draft's image params that the
  // destination does not declare, and leave the ones it does (DALL-E's quality and style).
  if (oldModelId && !oldSupport) {
    for (const key of IMAGE_PARAM_CATALOG_KEYS) {
      if (!newKeys.has(key) && currentValues[key] !== undefined) patch[key] = undefined
    }
  }

  return reconcileFieldValues(newItems, currentValues, patch)
}

async function fetchSupport(providerId: string, modelId: string): Promise<ImageGenerationSupport | undefined> {
  try {
    const result = await prefetch('/providers/:providerId/models/:modelId*/image-generation-support', {
      params: { providerId, modelId }
    })
    return result ?? undefined
  } catch (error) {
    logger.warn('Failed to prefetch image-generation-support', { providerId, modelId, error })
    return undefined
  }
}

/**
 * Seed registry defaults for fields the user never set and reset carried-over
 * values the items no longer accept. Keys already in `patch` are left alone.
 */
function reconcileFieldValues(
  items: BaseConfigItem[],
  currentValues: Record<string, unknown>,
  patch: Record<string, unknown> = {}
): Record<string, unknown> {
  for (const item of items) {
    if (!item.key) continue
    if (Object.prototype.hasOwnProperty.call(patch, item.key)) continue

    const currentValue = currentValues[item.key]
    const isMissing = currentValue === undefined || currentValue === null || currentValue === ''

    // Keep size implicit so switching models cannot turn its default into a user choice.
    if (isMissing) {
      if (item.key !== 'size' && item.initialValue !== undefined) patch[item.key] = item.initialValue
      continue
    }

    // Field carried a value over from the previous model. Validate it against
    // the new model's constraints; reset to the new default (or `undefined`
    // when there's none) whenever it no longer fits.
    const options = isOptionsConfigItem(item)
      ? typeof item.options === 'function'
        ? item.options(item, currentValues)
        : item.options
      : []
    if (options.length > 0) {
      const allowedValues = new Set(options.map((option) => controlValue(option.value)))
      if (!allowedValues.has(controlValue(currentValue)))
        patch[item.key] = item.key === 'size' ? undefined : item.initialValue
      continue
    }

    if (item.type === 'slider') {
      const numeric = optionalParamNumber(item.key, currentValue)
      const outOfRange = numeric === null || numeric < item.min || numeric > item.max
      if (outOfRange) patch[item.key] = item.initialValue
    }
  }

  return patch
}

/**
 * Patch for `painting.params` when the same model switches between its own modes
 * (e.g. generate → upscale): seeds the target mode's defaults and resets values it
 * rejects. Fields the target mode doesn't declare are kept so toggling back
 * restores them; `canonicalGenerate` keeps them off the wire.
 */
export function computeModeSwitchPatch(
  support: ImageGenerationSupport | undefined,
  mode: ImageGenerationMode,
  currentValues: Record<string, unknown> = {}
): Record<string, unknown> {
  if (!support?.modes?.[mode]) return {}
  return reconcileFieldValues(imageGenerationToFields(support, { mode }), currentValues)
}

/**
 * The painting mode to keep after switching to `modelId`. Only the upscale mode is
 * model-specific in the composer, so it falls back to `generate` unless the target
 * model positively declares `upscale`. Other modes pass through untouched.
 */
export async function resolvePaintingModeForModel(input: {
  providerId: string
  modelId: string
  mode: PaintingMode
}): Promise<PaintingMode> {
  if (input.mode !== 'upscale') return input.mode
  const support = await fetchSupport(input.providerId, input.modelId)
  return support?.modes?.upscale ? 'upscale' : 'generate'
}
