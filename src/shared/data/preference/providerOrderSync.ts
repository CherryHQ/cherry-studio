import * as z from 'zod'

export const providerOrderSyncKey = z.literal('provider_order/custom')
export const providerOrderSchema = z
  .array(z.uuid())
  .min(2)
  .max(1000)
  .refine((ids) => new Set(ids).size === ids.length)

export function mergeProviderOrder(order: readonly string[], local: readonly string[]): string[] {
  const localIds = new Set(local)
  let index = 0
  const value = order.map((id) => (localIds.has(id) ? local[index++] : id))
  value.push(...local.slice(index))
  return value
}
