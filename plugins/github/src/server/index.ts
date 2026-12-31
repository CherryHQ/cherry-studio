import {
  type AnyRouter,
  type CallContext,
  defineServerPlugin,
  implement,
  type ServerPluginContext,
  type ServerPluginModule
} from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'
import { gitProviderId, vcsProviderToken } from '@cherrystudio/plugin-vcs/contract'

import { GITHUB_CLONE_PROGRESS_EVENT, githubEvents } from '../events'
import { pluginIdentity } from '../identity'
import { createGitHubAgentContextProvider } from './agentContext'
import { createGhCliRunner } from './cli'
import { createGhCliGitHubAdapter, type GitHubAdapter } from './githubAdapter'
import type { GitHubReader } from './githubQueries'
import { githubRpcContract, type GitHubItemTarget } from './rpcContract'
import { readGitHubSettings } from './settings'

export const GITHUB_PLUGIN_ID = pluginIdentity.id

export const definition = {
  ...pluginIdentity,
  setup(ctx: ServerPluginContext, publish?: (adapter: GitHubAdapter, router: AnyRouter) => void) {
    const getSettings = () => readGitHubSettings(ctx.storage)
    const cli = createGhCliRunner({
      findExecutable: ctx.system.findExecutable,
      shellEnv: ctx.system.shellEnv,
      getSettings
    })
    const adapter = createGhCliGitHubAdapter(cli, {
      getVcsProvider: () =>
        ctx.getProviders(vcsProviderToken).find((provider) => provider.id === gitProviderId) ?? null,
      getSettings,
      cache: ctx.cache,
      events: ctx.events,
      query: ctx.query,
      dataDir: ctx.paths.data,
      reposDir: ctx.paths.userAssets
    })

    const os = implement(githubRpcContract).$context<
      Pick<CallContext, 'signal'> & { review?: GitHubItemTarget; reader?: GitHubReader }
    >()
    const router = os.router({
      auth: {
        status: os.auth.status.handler(({ context }) => adapter.getAuthStatus(context.signal))
      },
      workspace: {
        status: os.workspace.status.handler(({ input, context }) =>
          adapter.getWorkspaceStatus(input.workspacePath, {
            signal: context.signal,
            sessionId: input.sessionId,
            force: input.force
          })
        )
      },
      pr: {
        detail: os.pr.detail.handler(({ input, context }) =>
          adapter.getPullRequestDetail(input.workspacePath, input.number, context.signal, {
            sessionId: input.sessionId,
            expectedRepo: input.expectedRepo,
            force: input.force
          })
        ),
        overview: os.pr.overview.handler(({ input, context }) =>
          adapter.getRepoPullRequestOverview!(
            input.owner,
            input.repo,
            input.number,
            context.signal,
            undefined,
            input.host,
            context.reader
          )
        ),
        timeline: os.pr.timeline.handler(({ input, context }) =>
          adapter.getRepoPullRequestTimeline!(
            input.owner,
            input.repo,
            input.number,
            context.signal,
            undefined,
            input.host,
            context.reader
          )
        ),
        checks: os.pr.checks.handler(({ input, context }) =>
          adapter.getRepoPullRequestChecks!(
            input.owner,
            input.repo,
            input.number,
            context.signal,
            undefined,
            input.host,
            context.reader
          )
        ),
        files: os.pr.files.handler(({ input, context }) =>
          adapter.getRepoPullRequestFiles!(
            input.owner,
            input.repo,
            input.number,
            context.signal,
            undefined,
            input.host,
            context.reader
          )
        ),
        artifactCredential: os.pr.artifactCredential.handler(({ input, context }) =>
          adapter.getPrArtifactCredential(input.host, context.signal)
        ),
        artifacts: os.pr.artifacts.handler(({ input, context }) =>
          adapter.listPrArtifacts(input, context.signal, context.reader)
        ),
        checkLog: os.pr.checkLog.handler(({ input, context }) =>
          adapter.getCheckLog(
            input.workspacePath,
            input.runId,
            { jobId: input.jobId, jobName: input.jobName, host: input.host, owner: input.owner, repo: input.repo },
            context.signal
          )
        ),
        review: os.pr.review.handler(async ({ input, context }) => {
          await adapter.submitReview(
            input.workspacePath,
            input.number,
            input.event,
            input.body,
            context.signal,
            input.expectedRepo
          )
          githubEvents.emit(ctx.events, 'github.pr.updated', {
            workspacePath: input.workspacePath,
            host: input.expectedRepo?.host,
            owner: input.expectedRepo?.owner,
            repo: input.expectedRepo?.repo,
            number: input.number
          })
          return { ok: true }
        }),
        comment: os.pr.comment.handler(async ({ input, context }) => {
          await adapter.addComment(input.workspacePath, input.number, input.body, context.signal, input.expectedRepo)
          githubEvents.emit(ctx.events, 'github.pr.updated', {
            workspacePath: input.workspacePath,
            host: input.expectedRepo?.host,
            owner: input.expectedRepo?.owner,
            repo: input.expectedRepo?.repo,
            number: input.number
          })
          return { ok: true }
        }),
        replyThread: os.pr.replyThread.handler(async ({ input, context }) => {
          await adapter.replyReviewThread(
            input.workspacePath,
            input.number,
            input.threadId,
            input.body,
            context.signal,
            input.expectedRepo
          )
          githubEvents.emit(ctx.events, 'github.pr.updated', {
            workspacePath: input.workspacePath,
            host: input.expectedRepo?.host,
            owner: input.expectedRepo?.owner,
            repo: input.expectedRepo?.repo,
            number: input.number
          })
          return { ok: true }
        }),
        resolveThread: os.pr.resolveThread.handler(async ({ input, context }) => {
          await adapter.setReviewThreadResolved(
            input.workspacePath,
            input.threadId,
            input.resolved,
            context.signal,
            input.expectedRepo
          )
          githubEvents.emit(ctx.events, 'github.pr.updated', {
            workspacePath: input.workspacePath,
            host: input.expectedRepo?.host,
            owner: input.expectedRepo?.owner,
            repo: input.expectedRepo?.repo
          })
          return { ok: true }
        }),
        merge: os.pr.merge.handler(async ({ input, context }) => {
          const result = await adapter.mergePullRequest(
            input.workspacePath,
            input.number,
            input.method,
            input.deleteBranch,
            context.signal,
            input.expectedRepo,
            input.bypassBranchProtection
          )
          if (result.status === 'merged') {
            githubEvents.emit(ctx.events, 'github.pr.merged', {
              workspacePath: input.workspacePath,
              host: input.expectedRepo?.host,
              owner: input.expectedRepo?.owner,
              repo: input.expectedRepo?.repo,
              number: input.number
            })
          } else {
            githubEvents.emit(ctx.events, 'github.pr.updated', {
              workspacePath: input.workspacePath,
              host: input.expectedRepo?.host,
              owner: input.expectedRepo?.owner,
              repo: input.expectedRepo?.repo,
              number: input.number
            })
          }
          return result
        })
      },
      action: {
        runStacked: os.action.runStacked.handler(async ({ input, context }) => {
          const result = await adapter.runStackedAction(input, context.signal)
          githubEvents.emit(ctx.events, 'github.pr.updated', {
            workspacePath: input.workspacePath,
            ...(result.prNumber ? { number: result.prNumber } : {})
          })
          return result
        }),
        pull: os.action.pull.handler(async ({ input, context }) => {
          const result = await adapter.pullCurrentBranch(input.workspacePath, context.signal)
          githubEvents.emit(ctx.events, 'github.pr.updated', { workspacePath: input.workspacePath })
          return result
        })
      },
      inbox: {
        list: os.inbox.list.handler(({ input, context }) =>
          adapter.listAccountPullRequests(input, context.signal, context.reader)
        ),
        detail: os.inbox.detail.handler(({ input, context }) =>
          adapter.getRepoPullRequestDetail(
            input.owner,
            input.repo,
            input.number,
            context.signal,
            undefined,
            input.host,
            context.reader
          )
        ),
        diff: os.inbox.diff.handler(({ input, context }) =>
          adapter.getRepoPullRequestDiff(
            input.owner,
            input.repo,
            input.number,
            input.commitOid,
            context.signal,
            undefined,
            {
              baseRefOid: input.baseRefOid,
              headRefOid: input.headRefOid,
              ...(input.host && input.baseRefOid && input.headRefOid ? { pinnedHost: input.host } : {})
            }
          )
        ),
        review: os.inbox.review.handler(async ({ input, context }) => {
          await adapter.submitRepoReview(
            input.owner,
            input.repo,
            input.number,
            input.event,
            input.body,
            context.signal,
            { comments: input.comments, commitId: input.commitId },
            input.host
          )
          githubEvents.emit(ctx.events, 'github.pr.updated', {
            host: input.host,
            owner: input.owner,
            repo: input.repo,
            number: input.number
          })
          return { ok: true }
        }),
        comment: os.inbox.comment.handler(async ({ input, context }) => {
          await adapter.addRepoComment(input.owner, input.repo, input.number, input.body, context.signal, input.host)
          githubEvents.emit(ctx.events, 'github.pr.updated', {
            host: input.host,
            owner: input.owner,
            repo: input.repo,
            number: input.number
          })
          return { ok: true }
        }),
        replyThread: os.inbox.replyThread.handler(async ({ input, context }) => {
          await adapter.replyRepoReviewThread(
            input.owner,
            input.repo,
            input.number,
            input.threadId,
            input.body,
            context.signal,
            input.host
          )
          githubEvents.emit(ctx.events, 'github.pr.updated', {
            host: input.host,
            owner: input.owner,
            repo: input.repo,
            number: input.number
          })
          return { ok: true }
        }),
        resolveThread: os.inbox.resolveThread.handler(async ({ input, context }) => {
          await adapter.setRepoReviewThreadResolved(
            input.threadId,
            input.resolved,
            context.signal,
            input.host,
            context.review
          )
          githubEvents.emit(ctx.events, 'github.pr.updated', context.review ?? { host: input.host })
          return { ok: true }
        }),
        merge: os.inbox.merge.handler(async ({ input, context }) => {
          const result = await adapter.mergeRepoPullRequest(
            input.owner,
            input.repo,
            input.number,
            input.method,
            input.deleteBranch,
            input.headRefName,
            context.signal,
            input.headRefOid,
            input.host,
            input.bypassBranchProtection
          )
          if (result.status === 'merged') {
            githubEvents.emit(ctx.events, 'github.pr.merged', {
              host: input.host,
              owner: input.owner,
              repo: input.repo,
              number: input.number
            })
          } else {
            githubEvents.emit(ctx.events, 'github.pr.updated', {
              host: input.host,
              owner: input.owner,
              repo: input.repo,
              number: input.number
            })
          }
          return result
        }),
        setDraft: os.inbox.setDraft.handler(async ({ input, context }) => {
          await adapter.setRepoPullRequestDraft(input.owner, input.repo, input.number, input.draft, context.signal)
          githubEvents.emit(ctx.events, 'github.pr.updated', {
            owner: input.owner,
            repo: input.repo,
            number: input.number
          })
          return { ok: true }
        }),
        setState: os.inbox.setState.handler(async ({ input, context }) => {
          await adapter.setRepoPullRequestState(
            input.owner,
            input.repo,
            input.number,
            input.state,
            context.signal,
            input.comment
          )
          githubEvents.emit(ctx.events, 'github.pr.updated', {
            owner: input.owner,
            repo: input.repo,
            number: input.number
          })
          return { ok: true }
        }),
        update: os.inbox.update.handler(async ({ input, context }) => {
          await adapter.updateRepoPullRequest(input, context.signal)
          githubEvents.emit(ctx.events, 'github.pr.updated', {
            owner: input.owner,
            repo: input.repo,
            number: input.number
          })
          return { ok: true }
        }),
        setReviewer: os.inbox.setReviewer.handler(async ({ input, context }) => {
          await adapter.setRepoPullRequestReviewer(input, context.signal)
          githubEvents.emit(ctx.events, 'github.pr.updated', {
            owner: input.owner,
            repo: input.repo,
            number: input.number
          })
          return { ok: true }
        }),
        setLabel: os.inbox.setLabel.handler(async ({ input, context }) => {
          await adapter.setRepoPullRequestLabel(input, context.signal)
          githubEvents.emit(ctx.events, 'github.pr.updated', {
            owner: input.owner,
            repo: input.repo,
            number: input.number
          })
          return { ok: true }
        }),
        reviewerCandidates: os.inbox.reviewerCandidates.handler(({ input, context }) =>
          adapter.listRepoReviewerCandidates(input.owner, input.repo, input.query, context.signal)
        ),
        labelCandidates: os.inbox.labelCandidates.handler(({ input, context }) =>
          adapter.listRepoLabelCandidates(input.owner, input.repo, context.signal)
        ),
        updateBranch: os.inbox.updateBranch.handler(async ({ input, context }) => {
          await adapter.updateRepoPullRequestBranch(input.owner, input.repo, input.number, input.method, context.signal)
          githubEvents.emit(ctx.events, 'github.pr.updated', {
            owner: input.owner,
            repo: input.repo,
            number: input.number
          })
          return { ok: true }
        }),
        setAutoMerge: os.inbox.setAutoMerge.handler(async ({ input, context }) => {
          await adapter.setRepoPullRequestAutoMerge(
            input.owner,
            input.repo,
            input.number,
            input.enabled,
            input.method,
            context.signal
          )
          githubEvents.emit(ctx.events, 'github.pr.updated', {
            owner: input.owner,
            repo: input.repo,
            number: input.number
          })
          return { ok: true }
        }),
        revert: os.inbox.revert.handler(async ({ input, context }) => {
          const result = await adapter.revertRepoPullRequest(input.owner, input.repo, input.number, context.signal)
          githubEvents.emit(ctx.events, 'github.pr.updated', {
            owner: input.owner,
            repo: input.repo,
            number: input.number
          })
          return result
        }),
        deleteBranch: os.inbox.deleteBranch.handler(async ({ input, context }) => {
          await adapter.deleteRepoBranch(input.owner, input.repo, input.headRefName, context.signal, context.review)
          githubEvents.emit(ctx.events, 'github.pr.updated', context.review ?? { owner: input.owner, repo: input.repo })
          return { ok: true }
        }),
        editComment: os.inbox.editComment.handler(async ({ input, context }) => {
          await adapter.editRepoComment(input.commentId, input.kind, input.body, context.signal, context.review)
          githubEvents.emit(ctx.events, 'github.pr.updated', context.review ?? {})
          return { ok: true }
        }),
        react: os.inbox.react.handler(async ({ input, context }) => {
          await adapter.setReaction(input.subjectId, input.content, input.add, context.signal, context.review)
          githubEvents.emit(ctx.events, 'github.pr.updated', context.review ?? {})
          return { ok: true }
        }),
        setFileViewed: os.inbox.setFileViewed.handler(async ({ input, context }) => {
          await adapter.setRepoFileViewed(
            input.owner,
            input.repo,
            input.number,
            input.path,
            input.viewed,
            context.signal
          )
          githubEvents.emit(ctx.events, 'github.pr.updated', {
            owner: input.owner,
            repo: input.repo,
            number: input.number
          })
          return { ok: true }
        }),
        matchLocalWorkspaces: os.inbox.matchLocalWorkspaces.handler(async ({ input, context }) => ({
          matches: await adapter.matchLocalWorkspaces(input.owner, input.repo, input.workspacePaths, context.signal)
        })),
        cloneRepo: os.inbox.cloneRepo.handler(async ({ input, context }) => {
          const result = await adapter.cloneRepo(input.owner, input.repo, context.signal, {
            onProgress: input.operationId
              ? (update) => {
                  ctx.events.emit(
                    GITHUB_CLONE_PROGRESS_EVENT,
                    {
                      operationId: input.operationId!,
                      ...update
                    },
                    { operationId: input.operationId! }
                  )
                }
              : undefined
          })
          githubEvents.emit(ctx.events, 'github.repo_list.updated', {})
          return result
        })
      },
      repos: {
        list: os.repos.list.handler(({ input, context }) => adapter.listAccountRepos(input, context.signal)),
        preflightClone: os.repos.preflightClone.handler(({ input, context }) =>
          adapter.preflightCloneRepo(input.owner, input.repo, context.signal)
        ),
        clone: os.repos.clone.handler(async ({ input, context }) => {
          const result = await adapter.cloneRepo(input.owner, input.repo, context.signal, {
            onProgress: input.operationId
              ? (update) => {
                  ctx.events.emit(
                    GITHUB_CLONE_PROGRESS_EVENT,
                    {
                      operationId: input.operationId!,
                      ...update
                    },
                    { operationId: input.operationId! }
                  )
                }
              : undefined
          })
          githubEvents.emit(ctx.events, 'github.repo_list.updated', {})
          return result
        })
      },
      issues: {
        list: os.issues.list.handler(({ input, context }) =>
          adapter.listAccountIssues(input, context.signal, context.reader)
        ),
        detail: os.issues.detail.handler(({ input, context }) =>
          adapter.getRepoIssueDetail(input.owner, input.repo, input.number, context.signal, undefined, context.reader)
        ),
        overview: os.issues.overview.handler(({ input, context }) =>
          adapter.getRepoIssueOverview!(
            input.owner,
            input.repo,
            input.number,
            context.signal,
            undefined,
            context.reader
          )
        ),
        comments: os.issues.comments.handler(({ input, context }) =>
          adapter.getRepoIssueComments!(
            input.owner,
            input.repo,
            input.number,
            { after: input.after, limit: input.limit },
            context.signal,
            context.reader
          )
        ),
        comment: os.issues.comment.handler(async ({ input, context }) => {
          await adapter.addRepoIssueComment(input.owner, input.repo, input.number, input.body, context.signal)
          githubEvents.emit(ctx.events, 'github.issue.updated', {
            owner: input.owner,
            repo: input.repo,
            number: input.number
          })
          return { ok: true }
        }),
        setState: os.issues.setState.handler(async ({ input, context }) => {
          await adapter.setRepoIssueState(
            input.owner,
            input.repo,
            input.number,
            input.state,
            input.reason,
            context.signal
          )
          githubEvents.emit(ctx.events, 'github.issue.updated', {
            owner: input.owner,
            repo: input.repo,
            number: input.number
          })
          return { ok: true }
        }),
        toggleAssignee: os.issues.toggleAssignee.handler(async ({ input, context }) => {
          await adapter.toggleRepoIssueAssignee(
            input.owner,
            input.repo,
            input.number,
            input.login,
            input.assigned,
            context.signal
          )
          githubEvents.emit(ctx.events, 'github.issue.updated', {
            owner: input.owner,
            repo: input.repo,
            number: input.number
          })
          return { ok: true }
        }),
        toggleLabel: os.issues.toggleLabel.handler(async ({ input, context }) => {
          await adapter.toggleRepoIssueLabel(
            input.owner,
            input.repo,
            input.number,
            input.label,
            input.added,
            context.signal
          )
          githubEvents.emit(ctx.events, 'github.issue.updated', {
            owner: input.owner,
            repo: input.repo,
            number: input.number
          })
          return { ok: true }
        })
      }
    })

    publish?.(adapter, router)
    ctx.registerRpcRouter(router)
    ctx.hooks.tap(agentContextProviderHook, createGitHubAgentContextProvider(adapter, { getSettings }))
  }
} satisfies ServerPluginModule

export const githubServerPlugin = /* @__PURE__ */ defineServerPlugin(definition)
export default githubServerPlugin
