import { prefetch } from '@data/hooks/useDataApi'
import { preferenceService } from '@data/PreferenceService'
import { loggerService } from '@logger'
import type { ImageGenerationMode, ImageGenerationSupport } from '@shared/data/types/model'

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
 *   2. Populates the new model's form defaults for any field the user hasn't
 *      set yet. Without this, widgets display
 *      a default visually via `item.initialValue` but never commit it to
 *      state, so `canonicalGenerate` reads `undefined` and downstream code
 *      falls back to its own default (e.g. the transport omits `size` and the
 *      vendor applies its own).
 *   3. Resets carry-over values the new model can't accept: enum/select
 *      values absent from the new `options` list, slider values outside the
 *      new `[min, max]` window, and Auto carried into a free-form size.
 *      Otherwise, stale values can reach the vendor verbatim.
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
  currentValues?: Record<string, unknown>
}): Promise<Record<string, unknown>> {
  const oldProvider = input.oldProviderId ?? input.providerId
  const newProvider = input.newProviderId ?? input.providerId
  if (!newProvider) return {}
  const { oldModelId, newModelId, mode, currentValues = {} } = input
  // Same model on the same provider: nothing to diff. Note the same
  // `apiModelId` on a *different* provider intentionally falls through —
  // registry blocks can differ per provider, so diff them instead of
  // returning early.
  if (oldModelId && oldModelId === newModelId && oldProvider === newProvider) return {}

  const fetchSupport = async (providerId: string, modelId: string): Promise<ImageGenerationSupport | undefined> => {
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

  const [oldSupport, newSupport, defaultSize] = await Promise.all([
    oldModelId && oldProvider ? fetchSupport(oldProvider, oldModelId) : Promise.resolve(undefined),
    fetchSupport(newProvider, newModelId),
    preferenceService.get('feature.paintings.default_image_size')
  ])

  const oldItems = oldSupport ? imageGenerationToFields(oldSupport, { mode }) : []
  const newItems = newSupport ? imageGenerationToFields(newSupport, { mode, defaultSize }) : []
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

  for (const item of newItems) {
    if (!item.key) continue
    if (Object.prototype.hasOwnProperty.call(patch, item.key)) continue

    const currentValue = currentValues[item.key]
    const isMissing = currentValue === undefined || currentValue === null || currentValue === ''

    // Field the user never set: seed the new model's form default so the
    // widget's visible default matches the wire. Default-less field stays unset.
    if (isMissing) {
      if (item.initialValue !== undefined) patch[item.key] = item.initialValue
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
      if (!allowedValues.has(controlValue(currentValue))) patch[item.key] = item.initialValue
      continue
    }

    if (item.type === 'slider') {
      const numeric = optionalParamNumber(item.key, currentValue)
      const outOfRange = numeric === null || numeric < item.min || numeric > item.max
      if (outOfRange) patch[item.key] = item.initialValue
    }

    if (item.type === 'input' && item.key === 'size' && currentValue === 'auto') {
      patch[item.key] = item.initialValue
    }
  }

  return patch
}
