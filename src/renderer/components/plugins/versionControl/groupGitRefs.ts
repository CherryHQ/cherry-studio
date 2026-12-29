export function formatRefDisplayName(ref: string): string {
  if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length)
  if (ref.startsWith('refs/remotes/')) return ref.slice('refs/remotes/'.length)
  return ref
}

export function toQualifiedLocalRef(branch: string): string {
  return `refs/heads/${branch}`
}
