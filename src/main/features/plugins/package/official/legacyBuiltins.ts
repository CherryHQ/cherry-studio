import semver from 'semver'

import type { Release } from './contracts'

export interface RetiredBuiltinSuccessor {
  readonly builtinId: string
  readonly officialId: string
}

export const retiredBuiltinOfficialSuccessors: readonly RetiredBuiltinSuccessor[] = [
  { builtinId: 'builtin.vcs', officialId: 'cherry.git' },
  { builtinId: 'builtin.github', officialId: 'cherry.github' }
]

export function retiredBuiltinForOfficial(officialId: string): string | undefined {
  return retiredBuiltinOfficialSuccessors.find((entry) => entry.officialId === officialId)?.builtinId
}

export function latestOfficialRelease(releases: readonly Release[], pluginId: string): Release | undefined {
  let latest: Release | undefined
  for (const release of releases) {
    if (release.pluginId !== pluginId) continue
    if (!latest || semver.gt(release.version, latest.version)) latest = release
  }
  return latest
}
