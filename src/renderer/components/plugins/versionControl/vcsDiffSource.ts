import type { VersionControlContract } from '@cherrystudio/plugin-sdk'
import type { DiffFileContent, DiffScopeDescriptor } from '@cherrystudio/protocol/ui/diff'
import type { AgentDiffSourceContext, AgentDiffSourceContribution } from '@renderer/utils/agentPluginSlots'

import { VcsDiffScopeAdornment } from './VcsDiffHeaderActions'

async function listScopes(ctx: AgentDiffSourceContext, history: boolean): Promise<DiffScopeDescriptor[]> {
  const { workspacePath, sessionId } = ctx.scope
  if (!workspacePath || !ctx.createRpcClient) return []
  const rpc = ctx.createRpcClient<VersionControlContract>()
  const scopes = await rpc.changes.scopes({ workspacePath, sessionId, history }, { signal: ctx.signal })
  const t = ctx.t ?? ((key: string) => key)
  return scopes.map(({ labelKey, emptyKey, triggerKey, values, ...scope }) => ({
    ...scope,
    label: t(labelKey, values),
    emptyMessage: t(emptyKey, values),
    ...(triggerKey && { triggerLabel: t(triggerKey, values) })
  }))
}

export function createVcsDiffSource(events: readonly string[] = []): Omit<AgentDiffSourceContribution, 'id' | 'order'> {
  return {
    scopeAdornment: VcsDiffScopeAdornment,
    listScopes: (ctx) => listScopes(ctx, false),
    listHistoryScopes: (ctx) => listScopes(ctx, true),

    async listFiles(ctx, scopeId) {
      const workspacePath = ctx.scope.workspacePath
      if (!workspacePath || !ctx.createRpcClient) return []
      return ctx
        .createRpcClient<VersionControlContract>()
        .changes.summary({ workspacePath, scopeId }, { signal: ctx.signal })
    },

    async loadFileDiff(ctx, scopeId, file, options): Promise<DiffFileContent> {
      const workspacePath = ctx.scope.workspacePath
      if (!workspacePath || !ctx.createRpcClient) {
        return {
          format: 'patch',
          path: file.path,
          previousPath: file.previousPath,
          kind: file.kind,
          binary: file.binary,
          patch: '',
          truncated: false
        }
      }

      const rpc = ctx.createRpcClient<VersionControlContract>()
      return rpc.changes.fileDiff(
        {
          workspacePath,
          scopeId,
          filePath: file.path,
          kind: file.kind,
          previousPath: file.previousPath,
          ...(options?.full ? { full: true } : undefined)
        },
        { signal: ctx.signal }
      )
    },

    async classifyIgnoredPaths(ctx, paths) {
      const workspacePath = ctx.scope.workspacePath
      if (!workspacePath || paths.length === 0 || !ctx.createRpcClient) return new Set()
      const rpc = ctx.createRpcClient<VersionControlContract>()
      try {
        const ignored = await rpc.changes.checkIgnored({ workspacePath, paths: [...paths] }, { signal: ctx.signal })
        return new Set(ignored)
      } catch {
        return new Set()
      }
    },

    subscribe({ scope, subscribeEvent }, onChange) {
      if (!scope.workspacePath || !subscribeEvent) return () => {}
      const off = [...new Set(events)].map((event) => subscribeEvent(event, onChange))
      return () => {
        for (const unsubscribe of off) unsubscribe()
      }
    }
  }
}
