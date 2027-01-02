import { buildGithubSkillResult, isGithubRepositoryPart, parseSkillSourceUrl } from '@shared/utils/skillMarketplace'

export function githubRepository(url: string | null | undefined) {
  if (!url) return null
  try {
    const { hostname, pathname, protocol } = new URL(url)
    const [owner, repository] = pathname.split('/').slice(1)
    const repo = repository?.replace(/\.git$/i, '')
    return protocol === 'https:' &&
      hostname === 'github.com' &&
      owner &&
      repo &&
      isGithubRepositoryPart(owner) &&
      isGithubRepositoryPart(repo)
      ? owner + '/' + repo
      : null
  } catch {
    return null
  }
}

/** GitHub avatar of the repository owner a skill was installed from, when the source names one. */
export function getSkillSourceAvatarUrl(sourceUrl: string | null | undefined): string | null {
  if (!sourceUrl) return null
  let owner = githubRepository(sourceUrl)?.split('/')[0] ?? buildGithubSkillResult(sourceUrl)?.author
  const source = owner ? null : parseSkillSourceUrl(sourceUrl)
  if (source?.sourceRegistry === 'skills.sh' || source?.sourceRegistry === 'claude-plugins.dev') {
    owner = source.installSource.slice(source.installSource.indexOf(':') + 1).split('/')[0]
  }
  return owner ? `https://github.com/${owner}.png?size=96` : null
}
