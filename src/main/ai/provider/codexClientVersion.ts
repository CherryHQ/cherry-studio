import { net } from 'electron'
import { gt } from 'semver'
import * as z from 'zod'

import { application } from '@application'
import { loggerService } from '@logger'
import { CHINA_NPM_REGISTRY, OFFICIAL_NPM_REGISTRY } from '@main/utils/packageRegistry'

const logger = loggerService.withContext('CodexClientVersion')

/** Reported until npm answers with a newer release. */
const BUILT_IN_VERSION = '0.177.3'
const CACHE_KEY = 'codex.client_version'
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 3_000
const REGISTRIES = [OFFICIAL_NPM_REGISTRY, CHINA_NPM_REGISTRY]

const LatestReleaseSchema = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/) })

function newestKnownVersion(): string {
  const { version } = application.get('CacheService').getPersist(CACHE_KEY)
  return version && gt(version, BUILT_IN_VERSION) ? version : BUILT_IN_VERSION
}

/**
 * Codex CLI version to report to the ChatGPT backend, which hides and rejects
 * models that need a newer one. Never waits: a lookup older than a day is
 * repeated in the background and applies to later requests.
 */
export function getCodexClientVersion(): string {
  /**
   * @quirk codex-backend-version-header: Send latest npm @openai/codex release in the version header on every Codex request
   * @why ChatGPT Codex backend rejects newer models with HTTP 400 and omits them from /models when the client version header is absent or stale
   * @revisit When the ChatGPT Codex backend decouples model eligibility from the CLI version header
   */
  const { checkedAt } = application.get('CacheService').getPersist(CACHE_KEY)
  if (checkedAt === null || Date.now() - checkedAt >= CHECK_INTERVAL_MS) void refreshCodexClientVersion()
  return newestKnownVersion()
}

/** Look up the latest release on npm, then return the version to report. Never rejects. */
export async function refreshCodexClientVersion(): Promise<string> {
  const cache = application.get('CacheService')
  // Recorded first, so requests made during the lookup do not start their own and a failure waits too.
  cache.setPersist(CACHE_KEY, { ...cache.getPersist(CACHE_KEY), checkedAt: Date.now() })

  for (const registry of REGISTRIES) {
    try {
      const response = await net.fetch(`${registry}/@openai/codex/latest`, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const { version } = LatestReleaseSchema.parse(await response.json())
      cache.setPersist(CACHE_KEY, { version, checkedAt: Date.now() })
      break
    } catch (error) {
      logger.warn('Codex CLI version lookup failed', { registry, error })
    }
  }
  return newestKnownVersion()
}
