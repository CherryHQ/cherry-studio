import type { GitHubCall } from './server/pageContract'

const read = (...routes: string[]) => ({ query: true, routes }) as const
const command = (...routes: string[]) => ({ query: false, routes }) as const
const reviewRead = read('inbox', 'detail')
const reviewWrite = command('inbox', 'detail')
const inboxRead = read('inbox')
const inboxWrite = command('inbox')
const issueWrite = command('issues')

export const avatarBatchSize = 8
export const avatarUrlLimit = 1024

const access = {
  'avatar.read': read('issues', 'inbox', 'detail'),
  'auth.status': read('issues', 'inbox', 'detail'),
  'list.view': read('issues', 'inbox'),
  'list.prefetch': read('issues', 'inbox'),
  'list.release': read('issues', 'inbox', 'detail'),
  'window.openUrl': command('issues', 'inbox', 'detail'),
  'pr.overview': reviewRead,
  'pr.timeline': reviewRead,
  'pr.checks': reviewRead,
  'pr.files': reviewRead,
  'pr.checkLog': reviewRead,
  'pr.artifactCredential': reviewRead,
  'pr.artifacts': reviewRead,
  'inbox.list': inboxRead,
  'inbox.detail': inboxRead,
  'inbox.diff': reviewRead,
  'inbox.reviewerCandidates': inboxRead,
  'inbox.labelCandidates': inboxRead,
  'inbox.matchLocalWorkspaces': inboxRead,
  'inbox.review': reviewWrite,
  'inbox.comment': reviewWrite,
  'inbox.replyThread': reviewWrite,
  'inbox.resolveThread': reviewWrite,
  'inbox.merge': reviewWrite,
  'inbox.update': inboxWrite,
  'inbox.setReviewer': inboxWrite,
  'inbox.setLabel': inboxWrite,
  'inbox.updateBranch': inboxWrite,
  'inbox.setAutoMerge': inboxWrite,
  'inbox.revert': inboxWrite,
  'inbox.deleteBranch': inboxWrite,
  'inbox.editComment': reviewWrite,
  'inbox.react': reviewWrite,
  'inbox.setFileViewed': reviewWrite,
  'inbox.setDraft': inboxWrite,
  'inbox.setState': inboxWrite,
  'issues.list': read('issues'),
  'issues.detail': read('issues'),
  'issues.overview': read('issues'),
  'issues.comments': read('issues'),
  'issues.comment': issueWrite,
  'issues.setState': issueWrite,
  'issues.toggleAssignee': issueWrite,
  'issues.toggleLabel': issueWrite,
  'agent.sessions': inboxRead,
  'agent.list': inboxRead,
  'agent.session': inboxRead,
  'agent.workspaces': inboxRead,
  'agent.pick': inboxWrite,
  'agent.clone': inboxWrite,
  'agent.create': inboxWrite,
  'agent.chat': inboxWrite,
  'agent.open': inboxWrite,
  'agent.delete': inboxWrite,
  'agent.autofix': command('detail'),
  'agent.address': command('detail')
} satisfies Record<GitHubCall['method'], { query: boolean; routes: string[] }>

type ReadMethod = {
  [K in keyof typeof access]: (typeof access)[K]['query'] extends true ? K : never
}[keyof typeof access]
type ReadCall = Extract<GitHubCall, { method: ReadMethod }>
type CommandCall = Exclude<GitHubCall, ReadCall>

const queries = new Set(
  Object.entries(access)
    .filter(([, policy]) => policy.query)
    .map(([method]) => method)
)
export const isPageRead = (method: string) => queries.has(method)
export function allowRead(route: string, call: GitHubCall): asserts call is ReadCall {
  const policy = access[call.method]
  if (!policy.query || !policy.routes.includes(route)) throw new Error('Unknown GitHub query')
}
export function allowCommand(route: string, call: GitHubCall): asserts call is CommandCall {
  const policy = access[call.method]
  if (policy.query || !policy.routes.includes(route)) throw new Error('Unknown GitHub command')
}
