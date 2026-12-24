export const VCS_DIFF_SOURCE_ID = 'vcs.changes'
export const VCS_WORKING_SCOPE_ID = 'vcs:working'
export const VCS_STAGED_SCOPE_ID = 'vcs:staged'
export const VCS_UNSTAGED_SCOPE_ID = 'vcs:unstaged'

const VCS_TARGET_SCOPE_PREFIX = 'vcs:target:'
const VCS_COMMIT_SCOPE_PREFIX = 'vcs:commit:'
export const VCS_TURN_SCOPE_PREFIX = 'vcs:turn:'

export function makeVcsTargetScopeId(ref: string): string {
  return `${VCS_TARGET_SCOPE_PREFIX}${encodeURIComponent(ref)}`
}

export function parseVcsTargetScopeId(scopeId: string): string | null {
  if (!scopeId.startsWith(VCS_TARGET_SCOPE_PREFIX)) return null
  try {
    const ref = decodeURIComponent(scopeId.slice(VCS_TARGET_SCOPE_PREFIX.length))
    return ref || null
  } catch {
    return null
  }
}

export function makeVcsCommitScopeId(sha: string): string {
  return `${VCS_COMMIT_SCOPE_PREFIX}${sha}`
}

export function parseVcsCommitScopeId(scopeId: string): string | null {
  if (!scopeId.startsWith(VCS_COMMIT_SCOPE_PREFIX)) return null
  const sha = scopeId.slice(VCS_COMMIT_SCOPE_PREFIX.length)
  return /^[a-f0-9]{4,64}$/i.test(sha) ? sha : null
}
