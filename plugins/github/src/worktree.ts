export function buildPrWorktreeBranchName(prNumber: number, headRefName: string): string {
  let slug = headRefName
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 48)
    .replace(/[.-]+$/g, '')
  // Git forbids any ref component ending with `.lock` (e.g. lowercased `fix.LOCK`).
  while (slug.endsWith('.lock')) {
    slug = `${slug.slice(0, -'.lock'.length)}-lock`.replace(/^[.-]+|[.-]+$/g, '')
  }
  return slug ? `pr/${prNumber}-${slug}` : `pr/${prNumber}`
}
