import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import * as z from 'zod'

import { ComputerUseError } from '@cherrystudio/computer-use'

import type { Page, Selector, Target, WindowClient, WindowSDK } from '../ComputerUseSdk'

const selector = z.record(z.string(), z.unknown())
const token = z.string().min(1)
const windowInput = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('pressKey'), key: token }),
  z.strictObject({ type: z.literal('typeText'), text: token }),
  z.strictObject({
    type: z.literal('scroll'),
    direction: z.enum(['up', 'down', 'left', 'right']),
    pages: z.number().positive()
  })
])
const action = z.discriminatedUnion('type', [
  z.strictObject({ selector, type: z.literal('click') }),
  z.strictObject({
    selector,
    type: z.literal('selectText'),
    text: token,
    prefix: z.string().optional(),
    suffix: z.string().optional(),
    selection: z.enum(['text', 'cursor_before', 'cursor_after']).optional()
  }),
  z.strictObject({ selector, type: z.literal('setValue'), value: z.string() }),
  z.strictObject({ selector, type: z.literal('performSecondaryAction'), actionId: token })
])
const conditions = z
  .array(z.strictObject({ selector, expect: selector }))
  .min(1)
  .max(16)
const wait = z.strictObject({
  conditions,
  timeoutMs: z.number().int().positive().max(60_000).optional(),
  stableSamples: z.number().int().positive().optional()
})

export class ComputerWindow {
  private readonly observer
  private continuation?: { id: string; selector: Selector; cursor: NonNullable<Page['nextCursor']> }

  constructor(
    private readonly api: WindowSDK,
    private readonly client: WindowClient,
    private readonly target: Target
  ) {
    this.observer = api.createAXObserver(client, { ...target, maxTreeNodes: 200, textLimit: 200 })
  }

  invalidate() {
    this.continuation = undefined
  }

  async execute(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    const { api, client, target } = this
    if (name === 'windowInput') {
      const input = windowInput.parse(args)
      const before = await client.getAppState(
        { ...target, activation: 'never', includeScreenshot: false, maxTreeNodes: 1 },
        { signal }
      )
      if (before.appSessionId !== target.appSessionId || before.window.id !== target.windowId)
        throw new ComputerUseError('TARGET_UNAVAILABLE', 'Input window changed. Observe again.')
      const options = { signal, includeDelivery: true }
      const result = await client.act({ ...input, appSessionId: target.appSessionId, snapshotId: before.id }, options)
      const { observation } = result
      const receipt = {
        status: result.status,
        ...('delivery' in result && typeof result.delivery === 'string' ? { delivery: result.delivery } : {}),
        ...(observation.status === 'unavailable'
          ? { observation }
          : observation.snapshot.window.id !== target.windowId
            ? { windowChanged: true }
            : {})
      }
      return { value: receipt, receipt }
    }
    if (name === 'locatorAct') {
      const { selector: criteria, ...input } = action.parse(args)
      const { status, delivery, assessment, observation } = await api
        .createLocator(client, target, criteria)
        .act(input, { signal })
      const receipt = { status, delivery, assessment, ...(observation.status === 'unavailable' ? { observation } : {}) }
      return { value: receipt, receipt }
    }
    if (name === 'windowVerify' || name === 'windowWait') {
      const value =
        name === 'windowVerify'
          ? await api.verifyWindow(client, target, z.strictObject({ conditions }).parse(args).conditions, { signal })
          : await this.waitFor(args, signal)
      return { observation: true, value, summary: value }
    }
    if (name === 'windowAX') {
      const { since } = z.strictObject({ since: token.optional(), emit: z.boolean().optional() }).parse(args)
      const view = await this.observer.read({ signal, since })
      delete view.appSessionId
      return this.observation(view, args.emit)
    }
    if (name === 'windowQuery') {
      const {
        selector: criteria,
        limit,
        cursor
      } = z
        .strictObject({
          selector,
          limit: z.number().int().min(1).max(100).optional(),
          cursor: token.optional(),
          emit: z.boolean().optional()
        })
        .parse(args)
      const next = this.continuation
      if (cursor && (cursor !== next?.id || !isDeepStrictEqual(criteria, next.selector)))
        throw new ComputerUseError('STALE_SNAPSHOT', 'Query cursor expired or selector changed.')
      this.invalidate()
      const result = await api
        .createLocator(client, target, criteria)
        .find({ signal, limit, cursor: cursor ? next?.cursor : undefined })
      if (result.nextCursor) this.continuation = { id: randomUUID(), selector: criteria, cursor: result.nextCursor }
      return this.observation({ ...result, nextCursor: this.continuation?.id }, args.emit)
    }
    throw new ComputerUseError('INVALID_ARGUMENT', 'Unknown window method')
  }

  private waitFor(args: Record<string, unknown>, signal: AbortSignal) {
    const { conditions, ...options } = wait.parse(args)
    return this.api.waitForWindow(this.client, this.target, conditions, { signal, ...options })
  }

  private observation(value: Omit<Page, 'nextCursor'> & { nextCursor?: string }, emit: unknown) {
    const { incomplete, nextCursor, reason, revision } = value
    return { observation: true, value, summary: emit === false ? { incomplete, nextCursor, reason, revision } : value }
  }
}
