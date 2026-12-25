import { type CallContext, defineServerPlugin, implement } from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'
import { gitProviderId, vcsProviderToken } from '@cherrystudio/plugin-vcs/contract'

import { GITHUB_CLONE_PROGRESS_EVENT, githubEvents } from '../events'
import { pluginIdentity } from '../identity'
import { createGitHubAgentContextProvider } from './agentContext'
import { createGhCliRunner } from './cli'
import { createGhCliGitHubAdapter } from './githubAdapter'
import { githubRpcContract } from './rpcContract'
import { readGitHubSettings } from './settings'

export const GITHUB_PLUGIN_ID = pluginIdentity.id

export const githubServerPlugin = defineServerPlugin({
  ...pluginIdentity,
  hooks: [{ id: agentContextProviderHook.id, onError: 'pass' }],
  setup(ctx) {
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
      memoryCache: ctx.memoryCache,
      persistCache: ctx.persistCache,
      cache: ctx.cache,
      events: ctx.events,
      dataDir: ctx.paths.data,
      reposDir: ctx.paths.userAssets
    })

    type PrChangedPayload = {
      host?: string
      owner?: string
      repo?: string
      number?: number
      workspacePath?: string
      state?: 'OPEN' | 'MERGED' | 'CLOSED'
      isDraft?: boolean
      updatedAt?: string
    }
    const emitPrUpdated = (payload: PrChangedPayload) => {
      githubEvents.emit(ctx.events, 'pr.updated', payload, { source: 'mutation' })
    }
    const emitPrMerged = (payload: PrChangedPayload) => {
      githubEvents.emit(ctx.events, 'pr.merged', payload, { source: 'mutation' })
    }
    const emitRepoListUpdated = (host?: string) => {
      githubEvents.emit(ctx.events, 'repo_list.updated', host ? { host } : {}, { source: 'mutation' })
    }

    const os = implement(githubRpcContract).$context<CallContext>()
    const router = os.router({
      auth: {
        status: os.auth.status.handler(({ input, context }) => adapter.getAuthStatus(context.signal, input.force))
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
            expectedRepo: input.expectedRepo
          })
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
          emitPrUpdated({ number: input.number, workspacePath: input.workspacePath, ...input.expectedRepo })
          return { ok: true }
        }),
        comment: os.pr.comment.handler(async ({ input, context }) => {
          await adapter.addComment(input.workspacePath, input.number, input.body, context.signal, input.expectedRepo)
          emitPrUpdated({ number: input.number, workspacePath: input.workspacePath, ...input.expectedRepo })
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
          emitPrUpdated({ number: input.number, workspacePath: input.workspacePath, ...input.expectedRepo })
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
          emitPrUpdated({ workspacePath: input.workspacePath, ...input.expectedRepo })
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
          emitPrMerged({ number: input.number, workspacePath: input.workspacePath, ...input.expectedRepo })
          emitPrUpdated({ number: input.number, workspacePath: input.workspacePath, ...input.expectedRepo })
          return result
        })
      },
      action: {
        runStacked: os.action.runStacked.handler(async ({ input, context }) => {
          const result = await adapter.runStackedAction(input, context.signal)
          emitPrUpdated({ workspacePath: input.workspacePath })
          return result
        }),
        pull: os.action.pull.handler(({ input, context }) =>
          adapter.pullCurrentBranch(input.workspacePath, context.signal)
        )
      },
      inbox: {
        list: os.inbox.list.handler(({ input, context }) => adapter.listAccountPullRequests(input, context.signal)),
        detail: os.inbox.detail.handler(({ input, context }) =>
          adapter.getRepoPullRequestDetail(
            input.owner,
            input.repo,
            input.number,
            context.signal,
            input.force,
            input.host
          )
        ),
        diff: os.inbox.diff.handler(({ input, context }) =>
          adapter.getRepoPullRequestDiff(
            input.owner,
            input.repo,
            input.number,
            input.commitOid,
            context.signal,
            input.force,
            { baseRefOid: input.baseRefOid, headRefOid: input.headRefOid }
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
          emitPrUpdated({ host: input.host, owner: input.owner, repo: input.repo, number: input.number })
          return { ok: true }
        }),
        comment: os.inbox.comment.handler(async ({ input, context }) => {
          await adapter.addRepoComment(input.owner, input.repo, input.number, input.body, context.signal, input.host)
          emitPrUpdated({ host: input.host, owner: input.owner, repo: input.repo, number: input.number })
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
          emitPrUpdated({ host: input.host, owner: input.owner, repo: input.repo, number: input.number })
          return { ok: true }
        }),
        resolveThread: os.inbox.resolveThread.handler(async ({ input, context }) => {
          await adapter.setRepoReviewThreadResolved(input.threadId, input.resolved, context.signal, input.host)
          emitPrUpdated({ host: input.host })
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
          const payload = { host: input.host, owner: input.owner, repo: input.repo, number: input.number }
          emitPrMerged(payload)
          emitPrUpdated(payload)
          return result
        }),
        setDraft: os.inbox.setDraft.handler(async ({ input, context }) => {
          await adapter.setRepoPullRequestDraft(input.owner, input.repo, input.number, input.draft, context.signal)
          emitPrUpdated({ owner: input.owner, repo: input.repo, number: input.number })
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
          emitPrUpdated({ owner: input.owner, repo: input.repo, number: input.number })
          return { ok: true }
        }),
        update: os.inbox.update.handler(async ({ input, context }) => {
          await adapter.updateRepoPullRequest(input, context.signal)
          emitPrUpdated({ owner: input.owner, repo: input.repo, number: input.number })
          return { ok: true }
        }),
        setReviewer: os.inbox.setReviewer.handler(async ({ input, context }) => {
          await adapter.setRepoPullRequestReviewer(input, context.signal)
          emitPrUpdated({ owner: input.owner, repo: input.repo, number: input.number })
          return { ok: true }
        }),
        setLabel: os.inbox.setLabel.handler(async ({ input, context }) => {
          await adapter.setRepoPullRequestLabel(input, context.signal)
          emitPrUpdated({ owner: input.owner, repo: input.repo, number: input.number })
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
          emitPrUpdated({ owner: input.owner, repo: input.repo, number: input.number })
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
          emitPrUpdated({ owner: input.owner, repo: input.repo, number: input.number })
          return { ok: true }
        }),
        revert: os.inbox.revert.handler(async ({ input, context }) => {
          const result = await adapter.revertRepoPullRequest(input.owner, input.repo, input.number, context.signal)
          emitPrUpdated({ owner: input.owner, repo: input.repo, number: input.number })
          return result
        }),
        deleteBranch: os.inbox.deleteBranch.handler(async ({ input, context }) => {
          await adapter.deleteRepoBranch(input.owner, input.repo, input.headRefName, context.signal)
          emitPrUpdated({ owner: input.owner, repo: input.repo })
          return { ok: true }
        }),
        editComment: os.inbox.editComment.handler(async ({ input, context }) => {
          await adapter.editRepoComment(input.commentId, input.kind, input.body, context.signal)
          emitPrUpdated({})
          return { ok: true }
        }),
        react: os.inbox.react.handler(async ({ input, context }) => {
          await adapter.setReaction(input.subjectId, input.content, input.add, context.signal)
          emitPrUpdated({})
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
          emitRepoListUpdated()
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
          emitRepoListUpdated()
          return result
        })
      },
      issues: {
        list: os.issues.list.handler(({ input, context }) => adapter.listAccountIssues(input, context.signal)),
        detail: os.issues.detail.handler(({ input, context }) =>
          adapter.getRepoIssueDetail(input.owner, input.repo, input.number, context.signal, input.force)
        ),
        comment: os.issues.comment.handler(async ({ input, context }) => {
          await adapter.addRepoIssueComment(input.owner, input.repo, input.number, input.body, context.signal)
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
          return { ok: true }
        })
      }
    })

    ctx.registerRpcRouter(router)
    ctx.hooks.tap(agentContextProviderHook, createGitHubAgentContextProvider(adapter, { getSettings }))
  }
})

export default githubServerPlugin
