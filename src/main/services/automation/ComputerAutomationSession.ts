import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import * as z from 'zod'

import { type Action, type AppInfo, ComputerUseError, type Element, type Snapshot } from '@cherrystudio/computer-use'

import type { ComputerUseService, ComputerUseTask, WindowClient } from '../ComputerUseService'
import { captureOptions, clickOptions, ComputerWindow } from './ComputerWindow'

// Report roles beyond the preview without copying titles, values or granting element refs.
function controlRoles(tree: Snapshot['tree']) {
  if (tree.status !== 'available') return undefined
  const counts = new Map<string, number>()
  for (const { role, actions } of tree.elements) {
    if (role.length > 64 || !actions.some((action) => action !== 'scroll')) continue
    counts.set(role, (counts.get(role) ?? 0) + 1)
  }
  return Array.from(counts, ([role, count]) => ({ role, count }))
    .sort((a, b) => a.count - b.count)
    .slice(0, 12)
}

// Binding always starts at offset zero. Keep actionable IDs and share parent references by position.
function previewElements(elements: Element[]) {
  const positions = new Map(elements.map(({ id }, index) => [id, index]))
  return elements.map(({ id, parentId, role, name, value, actions, secondaryActions }) => ({
    id,
    role,
    name,
    value,
    actions,
    ...(secondaryActions.length && { secondaryActions }),
    ...(parentId !== undefined && { parentIndex: positions.get(parentId) })
  }))
}

const PREVIEW_BYTES = 4_000
const PAGE_BYTES = 16_000
const ref = z.string().min(1)
const observationSchema = z
  .object({
    maxTreeNodes: z.number().int().min(1).max(1200).default(400),
    maxTreeDepth: z.number().int().min(1).max(64).default(64),
    textLimit: z.number().int().min(1).max(2000).default(200)
  })
  .strict()
const captureSchema = observationSchema.extend({ screenshot: captureOptions.optional() })
const axSchema = observationSchema.extend({ emit: z.boolean().optional() })
const pageSchema = z.object({ cursor: ref, emit: z.boolean().optional() }).strict()
const appQuery = z.strictObject({
  selector: z.strictObject({
    role: z.string().optional(),
    name: z.string().optional(),
    value: z.string().optional(),
    action: z.string().optional()
  }),
  cursor: ref.optional(),
  limit: z.number().int().min(1).max(100).optional(),
  emit: z.boolean().optional()
})
const schemas = {
  click: z.object({ ref, ...clickOptions }).strict(),
  clickAt: z.object({ ...clickOptions, x: z.number().nonnegative(), y: z.number().nonnegative() }).strict(),
  drag: z
    .object({
      from: z.object({ x: z.number().nonnegative(), y: z.number().nonnegative() }).strict(),
      to: z.object({ x: z.number().nonnegative(), y: z.number().nonnegative() }).strict()
    })
    .strict(),
  typeText: z.object({ text: ref }).strict(),
  pressKey: z.object({ key: ref }).strict(),
  setValue: z.object({ ref, value: z.string() }).strict(),
  scroll: z
    .object({ ref: ref.optional(), direction: z.enum(['up', 'down', 'left', 'right']), pages: z.number().positive() })
    .strict(),
  performSecondaryAction: z.object({ ref, actionId: ref }).strict()
}

interface AppBinding {
  app: AppInfo
  sessionId: string
  windows?: WindowClient
  snapshot?: Snapshot
  refs: Map<string, string>
  coordinates: boolean
  page?: {
    id: string
    offset: number
    cursor?: string
    query?: { cursor: string; offset: number; limit: number; selector: z.infer<typeof appQuery>['selector'] }
  }
}

export class ComputerAutomationSession {
  private readonly handles = new Map<string, { binding: AppBinding; window: ComputerWindow }>()
  private readonly apps = new Map<string, AppBinding>()

  constructor(
    private readonly service: ComputerUseService,
    private readonly task: ComputerUseTask
  ) {}

  async execute(
    name: string,
    args: Record<string, unknown>,
    target: string | undefined,
    signal: AbortSignal,
    onApp?: (app: AppInfo) => void
  ) {
    if (name === 'listApps') {
      z.object({}).strict().parse(args)
      return { value: await this.service.listApps(this.task, signal) }
    }
    if (name === 'getApp') {
      const { query } = z
        .object({ query: ref.max(512) })
        .strict()
        .parse(args)
      const app = await this.service.resolveApp(this.task, query, signal)
      const binding: AppBinding = {
        app: app.app,
        sessionId: app.id,
        windows: this.service.windowClient(this.task, app.id),
        refs: new Map<string, string>(),
        coordinates: false
      }
      const previous = this.apps.get(query)
      if (previous) {
        this.invalidate(previous)
        for (const [key, entry] of this.handles) if (entry.binding === previous) this.handles.delete(key)
      }
      this.apps.set(query, binding)
      onApp?.(binding.app)
      try {
        const preview = await this.observe(
          binding,
          query,
          'getAXState',
          signal,
          observationSchema.parse({}),
          PREVIEW_BYTES
        )
        const { tree } = preview.displayValue
        const summary = {
          ...preview.displayValue,
          tree: tree?.status === 'available' ? { ...tree, elements: previewElements(tree.elements) } : tree,
          controlRoles: controlRoles(binding.snapshot!.tree)
        }
        const readOnly = this.service.isReadOnly(this.task)
        if (!binding.windows) return { ...preview, summary, readOnly }
        const controls = this.bindWindow(binding, binding.windows, preview.value.window.id)
        return { ...preview, summary, readOnly, value: { ...preview.value, controls } }
      } catch (cause) {
        if (cause instanceof ComputerUseError)
          throw new ComputerUseError(
            cause.code,
            `Application was resolved; initial observation failed: ${cause.message}`,
            { effect: 'possible', cause }
          )
        throw cause
      }
    }
    if (name.startsWith('window') || name === 'locatorAct') {
      const entry = target && this.handles.get(target)
      if (!entry) throw new ComputerUseError('STALE_SNAPSHOT', 'Window binding expired. List windows and bind again.')
      onApp?.(entry.binding.app)
      if (name !== 'windowActivity') this.invalidate(entry.binding, name === 'windowQuery' ? entry.window : undefined)
      return entry.window.execute(name, args, signal)
    }
    const continuation = name === 'getAXState' && 'cursor' in args ? pageSchema.parse(args) : undefined
    const observation =
      !continuation && ['getAXState', 'getScreenshot', 'getAXStateAndScreenshot'].includes(name)
        ? (name === 'getAXState' ? axSchema : captureSchema).parse(args)
        : undefined
    let binding = target ? this.apps.get(target) : undefined
    if (!binding && target && observation) {
      const app = await this.service.resolveApp(this.task, target, signal, false)
      binding = {
        app: app.app,
        sessionId: app.id,
        windows: this.service.windowClient(this.task, app.id),
        refs: new Map(),
        coordinates: false
      }
      this.apps.set(target, binding)
    }
    if (!binding)
      throw new ComputerUseError(
        'STALE_SNAPSHOT',
        'Observe through the retained app handle with getAXState() before acting in this run. Rebind only if the target is no longer available.'
      )
    onApp?.(binding.app)
    if (name === 'getWindows' || name === 'getWindow') {
      if (!binding.windows) throw new ComputerUseError('UNSUPPORTED_CAPABILITY', 'Window selection is unavailable.')
      const id = name === 'getWindow' ? z.strictObject({ id: ref }).parse(args).id : undefined
      if (!id) z.strictObject({}).parse(args)
      const inventory = await binding.windows.getWindowInventory({ appSessionId: binding.sessionId }, { signal })
      if (inventory.appSessionId !== binding.sessionId)
        throw new ComputerUseError('TARGET_UNAVAILABLE', 'Window inventory changed application.')
      if (!id) {
        const value = {
          complete: inventory.complete,
          windows: inventory.windows.map(({ id, title, pointerActivity }) => ({ id, title, pointerActivity }))
        }
        return { observation: true, value, summary: value }
      }
      if (inventory.windows.filter((w) => w.id === id).length !== 1)
        throw new ComputerUseError('TARGET_UNAVAILABLE', 'Select a current window from getWindows().')
      return { value: this.bindWindow(binding, binding.windows, id) }
    }
    if (continuation || name === 'appQuery') {
      signal.throwIfAborted()
      await this.service.validateAppSession(this.task, binding.sessionId, signal)
      if (!continuation) return this.querySnapshot(binding, args)
      if (!binding.page || binding.page.cursor !== continuation.cursor)
        throw new ComputerUseError('STALE_SNAPSHOT', 'AX page cursor expired; obtain a fresh observation.')
      return this.page(binding, target!, 'getAXState', undefined, continuation.emit)
    }
    if (observation) {
      return this.observe(binding, target!, name, signal, observation)
    }
    if (!Object.hasOwn(schemas, name)) throw new ComputerUseError('INVALID_ARGUMENT', 'Unknown application method')
    schemas[name as keyof typeof schemas].parse(args)
    const snapshot = binding.snapshot
    if (!snapshot) throw new ComputerUseError('STALE_SNAPSHOT', 'Observe the app before acting.')
    const common = { appSessionId: binding.sessionId, snapshotId: snapshot.id }
    const element = (ref: string) => {
      const id = binding.refs.get(ref)
      if (!id) throw new ComputerUseError('STALE_SNAPSHOT', 'Element reference expired; obtain a fresh AX observation.')
      return id
    }
    let action: Action
    switch (name) {
      case 'click': {
        const { ref, ...options } = schemas.click.parse(args)
        action = { ...common, type: 'click', elementId: element(ref), ...options }
        break
      }
      case 'clickAt':
        if (!binding.coordinates)
          throw new ComputerUseError('STALE_SNAPSHOT', 'Obtain a fresh screenshot before coordinate input.')
        action = { ...common, type: 'click', ...schemas.clickAt.parse(args) }
        break
      case 'typeText':
        action = { ...common, type: 'typeText', ...schemas.typeText.parse(args) }
        break
      case 'drag':
        if (!binding.coordinates)
          throw new ComputerUseError('STALE_SNAPSHOT', 'Obtain a fresh screenshot before coordinate input.')
        action = { ...common, type: 'drag', ...schemas.drag.parse(args) }
        break
      case 'pressKey':
        action = { ...common, type: 'pressKey', ...schemas.pressKey.parse(args) }
        break
      case 'setValue': {
        const p = schemas.setValue.parse(args)
        action = { ...common, type: 'setValue', elementId: element(p.ref), value: p.value }
        break
      }
      case 'scroll': {
        const { ref, ...p } = schemas.scroll.parse(args)
        action = { ...common, type: 'scroll', ...p, ...(ref ? { elementId: element(ref) } : {}) }
        break
      }
      case 'performSecondaryAction': {
        const p = schemas.performSecondaryAction.parse(args)
        action = { ...common, type: 'performSecondaryAction', elementId: element(p.ref), actionId: p.actionId }
        break
      }
      default:
        throw new ComputerUseError('INVALID_ARGUMENT', 'Unknown application method')
    }
    this.invalidate(binding)
    const { delivery } = await this.service.perform(this.task, action, signal)
    binding.snapshot = snapshot
    const receipt = {
      status: 'completed',
      dispatched: true,
      assessment: { outcome: 'unverifiable', commit: 'unproven' },
      ...(delivery && { delivery })
    }
    return { value: receipt, receipt }
  }

  private bindWindow(binding: AppBinding, client: WindowClient, windowId: string) {
    const key = randomUUID()
    if (this.handles.size >= 32) this.handles.delete(this.handles.keys().next().value!)
    this.handles.set(key, {
      binding,
      window: new ComputerWindow(client, { appSessionId: binding.sessionId, windowId })
    })
    return { target: key, search: Boolean(client.query) }
  }

  private querySnapshot(binding: AppBinding, args: Record<string, unknown>) {
    const { selector, cursor, limit: requestedLimit, emit } = appQuery.parse(args)
    const { snapshot, page } = binding
    if (!snapshot || !page) throw new ComputerUseError('STALE_SNAPSHOT', 'Read getAXState() before querying controls.')
    const next = cursor ? page.query : undefined
    if (cursor && (cursor !== next?.cursor || !isDeepStrictEqual(selector, next.selector)))
      throw new ComputerUseError('STALE_SNAPSHOT', 'Query cursor expired or selector changed.')
    const limit = requestedLimit ?? next?.limit ?? 20
    const offset = next?.offset ?? 0
    page.query = undefined
    const { tree } = snapshot
    const elements = tree.status === 'available' ? tree.elements : []
    const found = elements.filter(
      (e) =>
        (selector.role === undefined || e.role === selector.role) &&
        (selector.name === undefined || e.name === selector.name) &&
        (selector.value === undefined || e.value === selector.value) &&
        (selector.action === undefined || e.actions.some((action) => action === selector.action))
    )
    const matches: (Omit<Element, 'id' | 'parentId'> & { ref: string })[] = []
    let bytes = 1
    for (const node of found.slice(offset, offset + limit)) {
      const match = {
        ref: page.id + ':' + node.id,
        role: node.role,
        name: node.name,
        value: node.value,
        actions: node.actions,
        secondaryActions: node.secondaryActions
      }
      bytes += Buffer.byteLength(JSON.stringify(match)) + 1
      if (bytes > PAGE_BYTES) break
      matches.push(match)
      binding.refs.set(match.ref, node.id)
    }
    const end = offset + matches.length
    if (matches.length && end < found.length) page.query = { cursor: randomUUID(), offset: end, limit, selector }
    const summary = {
      nextCursor: page.query?.cursor,
      inspected: elements.length,
      matchCount: found.length,
      returned: matches.length,
      limited: end < found.length,
      incomplete: tree.status === 'available' ? tree.truncated : ['unavailable']
    }
    return { observation: true, value: { ...summary, matches }, ...(emit === false && { summary }) }
  }

  private invalidate(binding: AppBinding, keep?: ComputerWindow): void {
    for (const entry of this.handles.values())
      if (entry.binding.sessionId === binding.sessionId && entry.window !== keep) entry.window.invalidate()
    for (const app of this.apps.values()) {
      if (app.sessionId !== binding.sessionId) continue
      app.refs.clear()
      app.coordinates = false
      app.snapshot = undefined
      app.page = undefined
    }
  }

  private async observe(
    binding: AppBinding,
    target: string,
    mode: string,
    signal: AbortSignal,
    options: z.infer<typeof axSchema> = observationSchema.parse({}),
    budget = PAGE_BYTES
  ) {
    this.invalidate(binding)
    const { emit, ...native } = options
    const state = await this.service.getAppState(
      this.task,
      {
        ...native,
        appSessionId: binding.sessionId,
        includeScreenshot: mode !== 'getAXState',
        ...(mode === 'getScreenshot' && { includeAX: false })
      },
      signal
    )
    binding.snapshot = state
    binding.page = { id: randomUUID(), offset: 0 }
    try {
      return this.page(binding, target, mode, budget, emit)
    } catch (error) {
      this.invalidate(binding)
      throw error
    }
  }

  private page(binding: AppBinding, target: string, mode: string, budget = PAGE_BYTES, emit = true) {
    const state = binding.snapshot!
    const page = binding.page!
    const ax = mode !== 'getScreenshot'
    const screenshot = mode !== 'getAXState'
    const image = screenshot && state.screenshot.status === 'available' ? state.screenshot.image : undefined
    const elements: Element[] = []
    const available = ax && state.tree.status === 'available' ? state.tree : undefined
    const pagination = available
      ? {
          offset: page.offset,
          returned: 0,
          total: available.elements.length,
          nextCursor: randomUUID() as string | undefined
        }
      : undefined
    const displayValue = {
      id: page.id,
      target,
      app: state.app,
      window: state.window,
      inputChannel: state.inputChannel,
      ...(ax
        ? { tree: available ? { status: 'available' as const, elements, truncated: available.truncated } : state.tree }
        : {}),
      ...(pagination ? { page: pagination } : {}),

      ...(screenshot
        ? { screenshot: image ? { status: 'available', width: image.width, height: image.height } : state.screenshot }
        : {})
    }
    let bytes = Buffer.byteLength(JSON.stringify(displayValue))
    if (bytes + 32 > budget)
      throw new ComputerUseError('INVALID_ARGUMENT', 'AX observation metadata exceeds the page budget.')
    if (available && pagination) {
      for (const element of available.elements.slice(page.offset)) {
        const mapped = {
          ...element,
          id: `${page.id}:${element.id}`,
          ...(element.parentId !== undefined ? { parentId: `${page.id}:${element.parentId}` } : {})
        }
        const size = Buffer.byteLength(JSON.stringify(mapped)) + 1
        // Reserve room for counters; budget serialized UTF-8, including escaped UI text.
        if (bytes + size + 32 > budget) {
          if (!elements.length)
            throw new ComputerUseError(
              'INVALID_ARGUMENT',
              'One AX node exceeds the page budget. Request getAXState({ textLimit: 200 }) or a screenshot.'
            )
          break
        }
        elements.push(mapped)
        bytes += size
      }
      pagination.returned = elements.length
      pagination.nextCursor =
        page.offset + elements.length < available.elements.length ? pagination.nextCursor : undefined
      page.offset += elements.length
      page.cursor = pagination.nextCursor
      for (const element of available.elements.slice(pagination.offset, page.offset))
        binding.refs.set(`${page.id}:${element.id}`, element.id)
    }
    const parents = new Map(
      available?.elements.map((element) => [
        `${page.id}:${element.id}`,
        element.parentId === undefined ? undefined : `${page.id}:${element.parentId}`
      ])
    )
    const text = available
      ? elements
          .map((element) => {
            let depth = 0
            let parent = element.parentId
            while (parent && depth < 64) {
              depth++
              parent = parents.get(parent)
            }
            const value = element.value === undefined ? '' : ` value=${JSON.stringify(element.value)}`
            const secondary = element.secondaryActions.length
              ? ` secondaryActions=${JSON.stringify(element.secondaryActions)}`
              : ''
            return `${'  '.repeat(depth)}${element.id} ${element.role} ${JSON.stringify(element.name)}${value} actions=${element.actions.join(',')}${secondary}`
          })
          .join('\n')
      : undefined
    if (!ax) binding.page = undefined
    if (screenshot) binding.coordinates = Boolean(image)
    return {
      observation: true,
      value: {
        ...displayValue,
        ...(binding.windows ? { windowSupport: true } : {}),
        ...(text !== undefined ? { text } : {})
      },
      displayValue,
      ...(emit
        ? {}
        : {
            summary: {
              id: page.id,
              page: pagination,
              tree: available ? { status: available.status, truncated: available.truncated } : state.tree
            }
          }),
      images: image ? [{ data: Buffer.from(image.data).toString('base64'), mimeType: image.mimeType }] : []
    }
  }
}
