#!/usr/bin/env node
// Read-only responses for the packaged trial. Never delegate to a real gh.
const args = process.argv.slice(2)
const command = args.join(' ')
const query = args.find((arg) => arg.startsWith('query=')) ?? ''
const repository = { nameWithOwner: 'trial/widgets', name: 'widgets', owner: { login: 'trial' } }
const viewer = { login: 'trial', repositories: { nodes: [repository] } }
const common = {
  repository,
  author: { login: viewer.login },
  state: 'OPEN',
  createdAt: '2026-12-01T12:00:00Z',
  updatedAt: '2026-12-02T12:00:00Z'
}
const issue = {
  ...common,
  id: 'issue-7',
  number: 7,
  title: 'Widget label is missing',
  url: 'https://github.com/trial/widgets/issues/7'
}
const base = 'a'.repeat(40)
const head = 'b'.repeat(40)
const pullRequest = {
  ...common,
  id: 'pr-8',
  number: 8,
  title: 'Restore the widget label',
  url: 'https://github.com/trial/widgets/pull/8',
  isDraft: false,
  headRepositoryOwner: repository.owner,
  headRefName: 'fix/label',
  baseRefName: 'main',
  baseRefOid: base,
  headRefOid: head,
  changedFiles: 1,
  additions: 1,
  deletions: 1,
  files: { nodes: [{ path: 'widget.ts', additions: 1, deletions: 1, changeType: 'MODIFIED' }] }
}

function respond(data) {
  console.log(JSON.stringify({ data: { viewer, ...data } }))
}

if (command === '--version') console.log('gh version 2.80.0')
else if (command === 'auth status -h github.com') console.log('Logged in to github.com account trial')
else if (command === `api repos/trial/widgets/compare/${base}...${head} -H Accept: application/vnd.github.diff`) {
  console.log(`diff --git a/widget.ts b/widget.ts
--- a/widget.ts
+++ b/widget.ts
@@ -1 +1 @@
-export const label = ''
+export const label = 'Preview'`)
} else if (args[0] === 'api' && args.includes('graphql') && /^query=\s*query\(/.test(query)) {
  if (query.includes('issues: search(')) respond({ issues: { nodes: [issue], issueCount: 1 } })
  else if (query.includes('search(')) {
    const nodes = args.some((arg) => arg.startsWith('q=') && arg.includes('author:@me')) ? [pullRequest] : []
    respond({ search: { nodes, issueCount: nodes.length } })
  } else if (!args.includes('owner=trial') || !args.includes('name=widgets')) {
    process.exitCode = 1
  } else if (query.includes('pullRequests(headRefName:') && args.includes('headRefName=fix/label')) {
    respond({ repository: { pullRequests: { nodes: [pullRequest] } } })
  } else if (query.includes('pullRequest(number:') && args.includes('number=8')) {
    respond({ repository: { ...repository, pullRequest: { ...pullRequest, body: 'Render a label for each widget.' } } })
  } else if (query.includes('issue(number:') && args.includes('number=7')) {
    respond({ repository: { ...repository, issue: { ...issue, body: 'Show the label above the preview.' } } })
  } else process.exitCode = 1
} else process.exitCode = 1
