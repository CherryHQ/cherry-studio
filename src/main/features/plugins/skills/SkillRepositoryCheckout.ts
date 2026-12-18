import * as path from 'node:path'

import type { RepositorySkillRegistry } from '@shared/types/skill'
import { parseRepositorySkillSource } from '@shared/utils/skillMarketplace'

import { safeRemoveDirectory } from './skillInstallArchive'
import { type FetchedSkill, prepareSkillRepository } from './skillRemoteSource'

type PreparedRepository = ReturnType<typeof prepareSkillRepository>

/** Keep only the latest preview. An install takes exclusive ownership of its mutable Git index. */
export class SkillRepositoryCheckout {
  private preview?: { repository: string; ready: PreparedRepository; expires: number }

  async clear() {
    const preview = this.preview
    this.preview = undefined
    if (preview)
      await preview.ready.then(
        ({ tempDir }) => safeRemoveDirectory(tempDir),
        () => undefined
      )
  }

  expire() {
    if (this.preview && this.preview.expires <= Date.now()) void this.clear()
  }

  async scan(repository: string, registry: RepositorySkillRegistry) {
    this.expire()
    const key = repository.toLowerCase()
    if (this.preview?.repository !== key) {
      void this.clear()
      this.preview = { repository: key, ready: prepareSkillRepository(key), expires: Date.now() + 60000 }
    }
    const preview = this.preview
    try {
      return (await preview.ready).members(registry)
    } catch (error) {
      if (this.preview === preview) this.preview = undefined
      throw error
    }
  }

  async install(installSources: string[], install: (skill: Omit<FetchedSkill, 'tempDir'>) => Promise<void>) {
    const selections = installSources.map((installSource) => {
      const source = parseRepositorySkillSource(installSource)
      if (!source) throw new Error('Invalid repository skill identifier')
      return { installSource, ...source }
    })
    const repository = selections[0]?.repository.toLowerCase()
    if (
      !repository ||
      selections.some(
        (item) => item.repository.toLowerCase() !== repository || item.registry !== selections[0].registry
      ) ||
      new Set(selections.map((item) => item.key)).size !== selections.length
    ) {
      throw new Error('Expected distinct skills from one registry and repository')
    }
    this.expire()
    const preview = this.preview?.repository === repository ? this.preview : undefined
    if (preview) this.preview = undefined
    const checkout = await (preview?.ready ?? prepareSkillRepository(repository))
    const failures: Array<{ installSource: string; error: string }> = []
    try {
      for (const [index, source] of selections.entries()) {
        const tempDir = path.join(checkout.tempDir, String(index))
        try {
          await install(await checkout.materialize(source, tempDir))
        } catch (error) {
          failures.push({
            installSource: source.installSource,
            error: error instanceof Error ? error.message : String(error)
          })
        } finally {
          await safeRemoveDirectory(tempDir)
        }
      }
      return failures
    } finally {
      await safeRemoveDirectory(checkout.tempDir)
    }
  }
}
