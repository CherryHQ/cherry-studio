import fs from 'node:fs'

import { loggerService } from '@logger'
import type { MainPersistCacheSchema } from '@shared/data/cache/cacheSchemas'

const logger = loggerService.withContext('CacheService')

export function readPersistedCache(filePath: string): Partial<MainPersistCacheSchema> {
  try {
    if (fs.existsSync(filePath)) {
      const record = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
      if (record && typeof record === 'object' && !Array.isArray(record)) return record
    }
  } catch (error) {
    logger.warn(`Failed to load persist cache from ${filePath}, using defaults`, error as Error)
  }
  return {}
}
