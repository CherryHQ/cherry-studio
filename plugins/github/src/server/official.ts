import * as z from 'zod'

import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'

import { definition } from './index'
import { createReviewSurfaces, reviewTarget } from './surfaces'

declare const __GITHUB_LABELS__: Record<string, Record<string, string>>

const savedReview = z.object({ account: z.string(), target: reviewTarget })

export default defineServerPlugin({
  ...definition,
  setup(ctx) {
    definition.setup(ctx, (adapter) => {
      const surfaces = createReviewSurfaces(
        adapter,
        async (session, account) => {
          const record = await ctx.storage.entity.get('session', session, 'review', 'last')
          const saved = savedReview.safeParse(record?.value)
          return saved.success && saved.data.account === account ? [saved.data.target] : []
        },
        __GITHUB_LABELS__
      )
      ctx.registerSurfaces({
        ...surfaces,
        async rememberSelection(session, account, action, signal) {
          if (action.route !== 'detail') return
          const target = reviewTarget.parse(action.target)
          signal.throwIfAborted()
          await ctx.storage.entity.set('session', session, 'review', 'last', { account, target })
        }
      })
    })
  }
})
