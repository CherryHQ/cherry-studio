import * as z from 'zod'

import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'

import { definition } from './index'
import { githubPages } from './pages'
import { createReviewServer } from './reviewMcp'
import { GitHubItemTargetSchema } from './rpcContract'
import { createReviewSurfaces, reviewSelection } from './surfaces'

const catalogs = import.meta.glob<Record<string, string>>('../locales/*.json', { eager: true, import: 'default' })
const languages = Object.fromEntries(
  Object.entries(catalogs).map(([file, labels]) => [file.slice(file.lastIndexOf('/') + 1, -5), labels])
)

const savedReview = z.object({ account: z.string(), target: GitHubItemTargetSchema })

export default defineServerPlugin({
  ...definition,
  setup(ctx) {
    definition.setup(ctx, (adapter, router) => {
      ctx.registerMcpServer('review', () => createReviewServer(adapter, ctx.version))
      const surfaces = createReviewSurfaces(
        adapter,
        async (session, account) => {
          const record = await ctx.storage.entity.get('session', session, 'review', 'last')
          const saved = savedReview.safeParse(record?.value)
          return saved.success && saved.data.account === account ? [saved.data.target] : []
        },
        languages,
        ctx.events
      )
      ctx.registerSurfaces({
        ...surfaces,
        ...githubPages(surfaces, router, adapter, ctx),
        async rememberSelection(session, action, signal) {
          if (action.route !== 'detail') return
          const { account, ...target } = reviewSelection.parse(action.target)
          signal.throwIfAborted()
          await ctx.storage.entity.set('session', session, 'review', 'last', { account, target })
        }
      })
    })
  }
})
