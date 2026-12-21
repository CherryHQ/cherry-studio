import { knowledgeBaseService } from '@data/services/KnowledgeBaseService'
import { providerService } from '@data/services/ProviderService'
import { t } from '@main/i18n'
import { DataApiErrorFactory, ErrorCode } from '@shared/data/api/errors'
import { isCompletedVectorKnowledgeBase, type KnowledgeBase } from '@shared/data/types/knowledge'
import { parseUniqueModelId, UniqueModelIdSchema } from '@shared/data/types/model'

/**
 * A base in `failed` state must be restored before any runtime operation (search, add, reindex,
 * deep-read). Returns the fetched base so synchronous callers need not re-fetch it.
 */
export function assertBaseCanRunRuntimeOperation(baseId: string, operation: string): KnowledgeBase {
  const base = knowledgeBaseService.getById(baseId)

  if (base.status !== 'failed') {
    return base
  }

  throw DataApiErrorFactory.validation(
    {
      base: [`Knowledge base '${baseId}' is in failed state; restore it before ${operation}.`]
    },
    `Cannot ${operation} failed knowledge base`
  )
}

/**
 * Refuse outbound embedding work when the provider backing `uniqueModelId` is disabled.
 */
export function assertEmbeddingProviderEnabledForModelId(uniqueModelId: string, operation: string): void {
  const parsed = UniqueModelIdSchema.safeParse(uniqueModelId)
  if (!parsed.success) {
    return
  }

  const { providerId } = parseUniqueModelId(parsed.data)
  const provider = providerService.getByProviderId(providerId)
  if (provider.isEnabled) {
    return
  }

  const reason = t('knowledge.embedding.provider_disabled', { provider: provider.name || provider.id })
  throw DataApiErrorFactory.create(ErrorCode.INVALID_OPERATION, reason, { operation, reason })
}

/**
 * Refuse embedding-bound writes/reindexing on a vector knowledge base whose provider is disabled.
 * BM25-only bases (no completed embedding config) and invalid model ids pass through untouched.
 */
export function assertBaseEmbeddingProviderEnabled(base: KnowledgeBase, operation: string): void {
  if (!isCompletedVectorKnowledgeBase(base)) {
    return
  }

  assertEmbeddingProviderEnabledForModelId(base.embeddingModelId, operation)
}
