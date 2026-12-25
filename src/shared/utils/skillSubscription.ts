import type { MarketplaceSkill } from '@shared/types/skillMarketplace'

import { parseGithubSkillUrl } from './skillMarketplace'

const GITHUB_SHORTHAND_RE = /^([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+?)(?:\.git)?$/

export function normalizeSubscriptionUrl(value: string): string | null {
  try {
    const trimmed = value.trim()
    const shorthand = GITHUB_SHORTHAND_RE.exec(trimmed)
    const rawUrl =
      shorthand && ![shorthand[1], shorthand[2]].some((part) => part === '.' || part === '..')
        ? `https://github.com/${shorthand[1]}/${shorthand[2]}`
        : trimmed
    const url = new URL(rawUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    url.hash = ''
    if (url.hostname === 'github.com' || url.hostname === 'www.github.com') {
      url.protocol = 'https:'
      url.hostname = 'github.com'
      url.search = ''
      url.pathname = url.pathname.replace(/\/$/, '').replace(/^(\/[^/]+\/[^/]+)\.git(?=\/|$)/, '$1')
    }
    return url.href
  } catch {
    return null
  }
}

export function skillInstallIdentity(url: string): string {
  const github = parseGithubSkillUrl(url)
  if (github) {
    const { owner, repo, refNamespace, refAndPath } = github
    return ['github', owner.toLowerCase(), repo.toLowerCase(), refNamespace ?? 'unresolved', ...refAndPath].join('/')
  }
  return url
}

export function subscriptionMemberSource(skill: MarketplaceSkill, memberPath: string): string {
  const source = skill.subscription!
  return source.kind === 'github' ? source.url : source.url + '#' + encodeURIComponent(memberPath)
}
