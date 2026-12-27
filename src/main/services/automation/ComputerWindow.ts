import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import * as z from 'zod'

import {
  applyAXDelta,
  type AXView,
  ComputerUseError,
  type ControlCursor,
  type ControlSelector,
  createAXObserver,
  createLocator,
  verifyWindow,
  waitForWindow,
  type WindowTarget
} from '@cherrystudio/computer-use'

import type { WindowClient } from '../ComputerUseService'

const selector = z.record(z.string(), z.unknown())
const token = z.string().min(1)
export const captureOptions = z
  .strictObject({
    format: z.enum(['png', 'jpeg', 'webp']).optional(),
    maxDimension: z.number().int().min(1).max(16384).optional(),
    jpegQuality: z.number().min(0).max(1).optional()
  })
  .refine(({ format, jpegQuality }) => jpegQuality === undefined || format === 'jpeg', 'jpegQuality requires JPEG')
export const clickOptions = {
  button: z.enum(['left', 'middle', 'right']).optional(),
  count: z.number().int().min(1).max(3).optional()
}
const keyMethod = z.enum(['auto', 'skyKey']).optional()
const search = z
  .strictObject({
    text: token.optional(),
    role: token.optional(),
    exact: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    maxNodes: z.number().int().min(1).max(5000).optional(),
    emit: z.boolean().optional()
  })
  .refine(({ text, role }) => text || role, 'Provide text or role')
const windowInput = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('pressKey'), key: token, keyMethod }),
  z.strictObject({ type: z.literal('typeText'), text: token, keyMethod }),
  z.strictObject({
    type: z.literal('scroll'),
    direction: z.enum(['up', 'down', 'left', 'right']),
    pages: z.number().positive()
  })
])
const observationLimits = { maxTreeNodes: 200, textLimit: 200 }
const locatorOptions = {
  selector,
  ifRevision: token.optional(),
  commit: z.strictObject({ selector, acceptedValue: z.string(), rejectedValue: z.string().optional() }).optional()
}
const action = z.discriminatedUnion('type', [
  z.strictObject({ ...locatorOptions, ...clickOptions, type: z.literal('click') }),
  z.strictObject({
    ...locatorOptions,
    type: z.literal('selectText'),
    text: token,
    prefix: z.string().optional(),
    suffix: z.string().optional(),
    selection: z.enum(['text', 'cursor_before', 'cursor_after']).optional()
  }),
  z.strictObject({ ...locatorOptions, type: z.literal('setValue'), value: z.string() }),
  z.strictObject({ ...locatorOptions, type: z.literal('performSecondaryAction'), actionId: token })
])
const expectation = z.union([
  z.strictObject({ exists: z.boolean() }),
  z.strictObject({ value: z.string() }),
  z.strictObject({
    edit: z.strictObject({
      before: z.string(),
      start: z.int().nonnegative(),
      end: z.int().nonnegative(),
      text: z.string()
    })
  })
])
const conditions = z
  .array(z.strictObject({ selector, expect: expectation }))
  .min(1)
  .max(16)
const wait = z.strictObject({
  conditions,
  timeoutMs: z.number().int().positive().max(60_000).optional(),
  stableSamples: z.number().int().positive().optional()
})

export class ComputerWindow {
  private readonly observer
  private baseline?: AXView
  private continuation?: { id: string; selector: ControlSelector; cursor: ControlCursor; limit?: number }

  constructor(
    private readonly client: WindowClient,
    private readonly target: WindowTarget
  ) {
    this.observer = createAXObserver(client, { ...target, ...observationLimits })
  }

  invalidate() {
    this.continuation = undefined
  }

  async execute(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    const { client, target } = this
    if (name === 'windowActivity') {
      z.strictObject({}).parse(args)
      const value = await client.getWindowActivity(target, { signal })
      return { observation: true, value, summary: value }
    }
    if (name === 'windowScreenshot') {
      const screenshot = captureOptions.parse(args)
      const request = {
        ...target,
        activation: 'never' as const,
        includeAX: false,
        includeScreenshot: true,
        ...(Object.keys(screenshot).length && { screenshot })
      }
      const state = await client.getAppState(request, { signal })
      if (state.appSessionId !== target.appSessionId || state.window.id !== target.windowId)
        throw new ComputerUseError('TARGET_UNAVAILABLE', 'Capture window changed. Observe again.')
      const image = state.screenshot.status === 'available' ? state.screenshot.image : undefined
      const value = {
        id: randomUUID(),
        windowId: target.windowId,
        screenshot: image ? { status: 'available', width: image.width, height: image.height } : state.screenshot
      }
      return {
        observation: true,
        value,
        images: image ? [{ data: Buffer.from(image.data).toString('base64'), mimeType: image.mimeType }] : []
      }
    }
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
        dispatched: true,
        assessment: { outcome: 'unverifiable', commit: 'unproven' },
        ...(result.delivery && { delivery: result.delivery }),
        ...(observation.status === 'unavailable'
          ? { observation }
          : observation.snapshot.window.id !== target.windowId
            ? { windowChanged: true }
            : {})
      }
      return { value: receipt, receipt }
    }
    if (name === 'locatorAct') {
      const { selector: criteria, ifRevision, commit, ...input } = action.parse(args)
      const scope = ifRevision ? { ...target, ...observationLimits } : target
      const { status, delivery, assessment, observation } = await createLocator(client, scope, criteria).act(input, {
        signal,
        commit,
        ifRevision: ifRevision ? { observer: this.observer, revision: ifRevision } : undefined
      })
      const receipt = {
        status,
        dispatched: true,
        delivery,
        assessment,
        ...(observation.status === 'unavailable' ? { observation } : {})
      }
      return { value: receipt, receipt }
    }
    if (name === 'windowVerify' || name === 'windowWait') {
      const value =
        name === 'windowVerify'
          ? await verifyWindow(client, target, z.strictObject({ conditions }).parse(args).conditions, { signal })
          : await this.waitFor(args, signal)
      return { observation: true, value, summary: value }
    }
    if (name === 'windowAX') {
      const { since, materialize, emit } = z
        .strictObject({ since: token.optional(), materialize: z.boolean().optional(), emit: z.boolean().optional() })
        .parse(args)
      const update = await this.observer.read({ signal, since })
      const change = this.windowView(update)
      const summary =
        emit !== false
          ? change
          : change.kind === 'full'
            ? { incomplete: change.incomplete, revision: change.revision, reason: change.reason }
            : { revision: change.revision }
      if (update.kind === 'full') this.baseline = update.incomplete.length ? undefined : update
      else {
        if (!this.baseline) throw new ComputerUseError('STALE_SNAPSHOT', 'Read a complete AX frame first.')
        this.baseline = applyAXDelta(this.baseline, update)
        if (materialize) {
          return {
            observation: true,
            value: { ...this.windowView(this.baseline), kind: 'full' },
            summary,
            suppressEcho: true
          }
        }
      }
      return { observation: true, value: change, summary }
    }
    if (name === 'windowSearch') {
      if (!client.query) throw new ComputerUseError('UNSUPPORTED_CAPABILITY', 'Window search is unavailable.')
      const { emit, ...query } = search.parse(args)
      const { snapshot, truncated, stopReason, visitedNodes } = await client.query({ ...query, ...target }, { signal })
      if (snapshot.appSessionId !== target.appSessionId || snapshot.window.id !== target.windowId)
        throw new ComputerUseError('TARGET_UNAVAILABLE', 'Search window changed. Observe again.')
      if (snapshot.tree.status !== 'available')
        throw new ComputerUseError('TARGET_UNAVAILABLE', 'Search tree unavailable.')
      const matches = snapshot.tree.elements.map(({ role, name, value, actions }) => ({ role, name, value, actions }))
      const summary = { truncated, stopReason, visitedNodes, returned: matches.length }
      const value = { ...summary, matches }
      return { observation: true, value, summary: emit === false ? summary : value }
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
      const next = cursor ? this.continuation : undefined
      if (cursor && (cursor !== next?.id || !isDeepStrictEqual(criteria, next.selector)))
        throw new ComputerUseError('STALE_SNAPSHOT', 'Query cursor expired or selector changed.')
      this.invalidate()
      const pageSize = limit ?? next?.limit
      const result = await createLocator(client, target, criteria).find({
        signal,
        limit: pageSize,
        cursor: next?.cursor
      })
      if (result.nextCursor)
        this.continuation = { id: randomUUID(), selector: criteria, cursor: result.nextCursor, limit: pageSize }
      const value = { ...result, nextCursor: this.continuation?.id }
      const { inspected, matchCount, incomplete, nextCursor } = value
      // Native element IDs are neither record identifiers nor actionable refs.
      const matches =
        args.emit === false
          ? undefined
          : value.matches.map(({ role, name, value, actions, secondaryActions }) => ({
              role,
              name,
              value,
              actions,
              ...(secondaryActions.length && { secondaryActions })
            }))
      return {
        observation: true,
        value,
        summary: { inspected, matchCount, incomplete, nextCursor, matches },
        suppressEcho: true
      }
    }
    throw new ComputerUseError('INVALID_ARGUMENT', 'Unknown window method')
  }

  private windowView<T extends WindowTarget>({ appSessionId, ...view }: T) {
    if (appSessionId !== this.target.appSessionId || view.windowId !== this.target.windowId)
      throw new ComputerUseError('TARGET_UNAVAILABLE', 'Observation window changed. Observe again.')
    return view
  }

  private waitFor(args: Record<string, unknown>, signal: AbortSignal) {
    const { conditions, ...options } = wait.parse(args)
    return waitForWindow(this.client, this.target, conditions, { signal, ...options })
  }
}
