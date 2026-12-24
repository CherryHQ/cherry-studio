import * as path from 'node:path'

import type { RepositorySkillRegistry } from '@shared/types/skill'
import { parseRepositorySkillSource } from '@shared/utils/skillMarketplace'

import { safeRemoveDirectory } from './skillInstallArchive'
import { SkillPackagePreview } from './SkillPackagePreview'
import { type FetchedSkill, prepareSkillRepository } from './skillRemoteSource'

export class SkillRepositoryCheckout {
  private readonly preview = new SkillPackagePreview((repo: string) => repo, prepareSkillRepository)

  clear() {
    return this.preview.clear()
  }
  expire() {
    this.preview.expire()
  }

  async scan(repository: string, registry: RepositorySkillRegistry) {
    const checkout = await this.preview.inspect(repository.toLowerCase())
    return checkout.members(registry)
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
    const checkout = await this.preview.take(repository)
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
