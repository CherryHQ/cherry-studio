#!/usr/bin/env node
// This executable only serves a local fixture. It never forwards a command to GitHub.
import { appendFileSync, readFileSync } from 'node:fs'

const readState = () => readFileSync(new URL('./state', import.meta.url), 'utf8').trim()
const state = readState()
const changed = state === 'advanced'
const check = (name, conclusion) => ({ name, conclusion, status: 'COMPLETED' })
const rollup = {
  ...(state === 'more-checks' && { state: 'FAILURE' }),
  contexts: {
    ...(state === 'more-checks' && { totalCount: 1001 }),
    nodes:
      changed || state === 'green' || state === 'all-passed' || state === 'more-checks'
        ? [check('tests', 'SUCCESS')]
        : [check('tests', 'FAILURE'), check('build', 'FAILURE')]
  }
}

const args = process.argv.slice(2)
const command = args.join(' ')
const query = args.find((arg) => arg.startsWith('query=')) ?? ''
const repository = { nameWithOwner: 'trial/widgets', name: 'widgets', owner: { login: 'trial' } }
const viewer = { login: 'trial', repositories: { nodes: [repository] } }
if (state === 'cloning')
  viewer.repositories.nodes.push({ nameWithOwner: 'trial/tools', name: 'tools', owner: repository.owner })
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
const head = (changed ? 'c' : 'b').repeat(40)
const number = state === 'seventeen' ? 17 : 42
const title =
  state === 'refreshed'
    ? 'Updated in both windows'
    : state === 'manual'
      ? 'Refreshed from the inbox'
      : 'Restore the widget label'
const pullRequest = {
  ...common,
  id: 'pr-' + number,
  commits: { nodes: [{ commit: { statusCheckRollup: rollup } }] },
  number,
  title: state === 'seventeen' ? 'Change the widget icon' : title,
  url: 'https://github.com/trial/widgets/pull/' + number,
  isDraft: false,
  headRepositoryOwner: repository.owner,
  headRefName: 'fix/label',
  baseRefName: 'main',
  baseRefOid: base,
  headRefOid: head,
  changedFiles: 1,
  additions: 100,
  deletions: 1,
  files: { nodes: [{ path: 'widget.ts', additions: 100, deletions: 1, changeType: 'MODIFIED' }] }
}

const current =
  state === 'reorder' || state === 'relogin' || state === 'all-passed'
    ? {
        ...pullRequest,
        id: 'pr-43',
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [check('tests', 'SUCCESS')] } } } }] },
        number: 43,
        title: 'Update widget spacing',
        url: 'https://github.com/trial/widgets/pull/43'
      }
    : pullRequest

function respond(data) {
  console.log(JSON.stringify({ data: { viewer, ...data } }))
}

if (command === '--version') console.log('gh version 2.80.0')
else if (command === 'auth status -h github.com') {
  if (state === 'probing') {
    appendFileSync(new URL('./probing', import.meta.url), 'started')
    // The shared auth probe outlives the cancelled caller. Release it when the runner resumes the first clone.
    const deadline = Date.now() + 20000
    while (readState() === 'probing') {
      if (Date.now() >= deadline) throw new Error('Trial did not release the authentication probe')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  console.log('Logged in to github.com account trial')
} else if (command === 'auth token --hostname github.com')
  console.log(state === 'relogin' ? 'next-login' : 'trial-login')
else if (state === 'cloning' && args.slice(0, 3).join(' ') === 'repo clone trial/widgets') {
  process.stderr.write('x'.repeat(7000) + '\nReceiving objects:  75%\n')
  appendFileSync(new URL('./cloning', import.meta.url), 'started')
  await new Promise((resolve) => setTimeout(resolve, 20000))
  process.exitCode = 1
} else if (state === 'refreshed' && command === 'pr comment 42 -R github.com/trial/widgets --body Trial refresh') {
  console.log('https://github.com/trial/widgets/pull/42#issuecomment-1')
} else if (args[0] === 'pr' && args[1] === 'create') {
  appendFileSync(new URL('./created.ndjson', import.meta.url), JSON.stringify(args) + '\n')
  if (state === 'create') console.log('https://github.com/trial/widgets/pull/44')
  else process.exitCode = 1
} else if (command === `api repos/trial/widgets/compare/${base}...${head} -H Accept: application/vnd.github.diff`) {
  console.log(`diff --git a/widget.ts b/widget.ts
--- a/widget.ts
+++ b/widget.ts
@@ -1 +1,100 @@
-export const label = ''
+export const label = '${changed ? 'Published' : 'Preview'}'`)
  for (let i = 2; i <= 100; i++)
    console.log(`+export const variant${i} = { label, foreground: 'var(--text)', background: 'var(--surface)' }`)
} else if (args[0] === 'api' && args.includes('graphql') && /^query=\s*query(?:\s+[A-Za-z0-9_]+)?\(/.test(query)) {
  const search = args.find((arg) => arg.startsWith('q=')) ?? ''
  if (query.includes('issues: search(')) {
    const result = search.includes('overflow')
      ? {
          ...issue,
          id: 'issue-31',
          number: 31,
          title: 'Widget overflow',
          url: 'https://github.com/trial/widgets/issues/31'
        }
      : issue
    respond({ issues: { nodes: [result], issueCount: 1 } })
  } else if (state === 'partial-inbox' && search.includes('review-requested:@me')) {
    process.exitCode = 1
  } else if (query.includes('search(')) {
    const nodes = state !== 'partial-inbox' && search.includes('author:@me') ? [pullRequest] : []
    respond({ search: { nodes, issueCount: nodes.length } })
  } else if (query.includes('repositories(')) respond({})
  else if (!args.includes('owner=trial') || !args.includes('name=widgets')) {
    process.exitCode = 1
  } else if (query.includes('pullRequests(headRefName:') && args.includes('headRefName=fix/label')) {
    respond({ repository: { pullRequests: { nodes: state === 'create' ? [] : [current] } } })
  } else if (query.includes('pullRequest(number:') && args.includes('number=' + pullRequest.number)) {
    appendFileSync(new URL('./detail-reads', import.meta.url), '1')
    if (query.includes('number title state')) {
      appendFileSync(new URL('./mcp-reads', import.meta.url), '42\n')
      const deadline = Date.now() + 18000
      while (readState() === 'mcp-hold') {
        if (Date.now() >= deadline) throw new Error('Trial did not release the review read')
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
    respond({ repository: { ...repository, pullRequest: { ...pullRequest, body: 'Render a label for each widget.' } } })
  } else if (query.includes('issue(number:') && args.includes('number=7')) {
    respond({ repository: { ...repository, issue: { ...issue, body: 'Show the label above the preview.' } } })
  } else process.exitCode = 1
} else process.exitCode = 1
