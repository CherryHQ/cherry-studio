import { closeSync, mkdirSync, openSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { Mutex } from 'async-mutex'
import type { ProtocolMapping } from 'devtools-protocol/types/protocol-mapping'
import type { DownloadItem } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { snapshotOptionsSchema } from '@main/ai/mcp/browserToolDefinitions'
import { type Disposable, Emitter } from '@main/core/lifecycle'
import type { WebviewAnnotation } from '@shared/types/webviewAnnotation'
import { clampSurrogateBoundary } from '@shared/utils/text'

import {
  type BrowserDialog,
  type BrowserRef,
  type BrowserSnapshot,
  type CommandOptions,
  type SessionOwnership,
  type SnapshotOptions,
  type TabRetention
} from '../browserUse'
import type { AccessibilityCaptureBudget, CdpAccessibilityNode } from '../snapshot/accessibilityTypes'
import { buildSnapshotTree } from '../snapshot/buildSnapshotTree'
import { captureSnapshot } from '../snapshot/captureSnapshot'
import { createAccessibilityContext, describeElement } from '../snapshot/describeElement'
import { diffSnapshot } from '../snapshot/diffSnapshot'
import { sanitizeSnapshotUrl, serializeSnapshot, type SnapshotRevision } from '../snapshot/serializeSnapshot'
import { BrowserInspection, type ConsoleLevel } from './BrowserInspection'
import { BrowserSessionError } from './BrowserSessionError'
import { cdpAllowList, type CdpCommandArgs, type CdpEvent, cdpEventMethods, type CdpMethod } from './cdpAllowList'
import { WebMcpTools } from './WebMcpTools'

const logger = loggerService.withContext('GuestSession')
const truncateText = (text: string, limit: number): string => text.slice(0, clampSurrogateBoundary(text, limit))

function truncateFilename(value: string, maxBytes: number): string {
  let result = ''
  for (const character of value) {
    if (Buffer.byteLength(result) + Buffer.byteLength(character) > maxBytes) break
    result += character
  }
  return result
}

/**
 * Reserve a destination in the MCP workspace that cannot replace an existing or
 * concurrently downloading file. The empty placeholder is created exclusively
 * (`wx`), so two downloads with the same suggested name get distinct paths.
 */
function reserveManagedDownload(suggested: string): { savePath: string; filename: string } {
  let base = path.basename(suggested)
  base = base && base !== '.' && base !== '..' ? base : 'download'
  const parsed = path.parse(base)
  const ext = truncateFilename(parsed.ext, 32)
  const name = parsed.name
  const workspace = application.getPath('feature.mcp.workspace')
  mkdirSync(workspace, { recursive: true })
  for (let attempt = 0; attempt < 1000; attempt++) {
    const suffix = attempt === 0 ? '' : ` (${attempt})`
    // Leave room for Chromium's intermediate download suffix and uniquifier.
    const stem = truncateFilename(name, 200 - Buffer.byteLength(ext + suffix))
    const filename = `${stem}${suffix}${ext}`
    const savePath = application.getPath('feature.mcp.workspace', filename)
    try {
      closeSync(openSync(savePath, 'wx'))
      return { savePath, filename }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  throw new Error('No free managed download filename')
}

export class GuestSession implements Disposable {
  readonly ownership: SessionOwnership['ownership']
  retention: TabRetention = 'temporary'
  lastActive = Date.now()
  private currentDocumentId = ''
  private currentMainFrameId = ''
  pendingDialog?: BrowserDialog
  private attached = false
  private disposed = false
  private attaching?: Promise<void>
  private attachingAbort?: AbortController
  private attachWaiters = 0
  private annotationContextId?: number
  private annotationContextEpoch = 0
  private epoch = 0
  private nextRef = 1
  private readonly refs = new Map<BrowserRef, number>()
  private readonly nodeRefs = new Map<number, BrowserRef>()
  private readonly refTargets = new Map<BrowserRef, { role: string; name: string }>()
  private observers = 0
  // Lazy Runtime.enable: eager enable tips off site anti-debugging (#23400).
  private runtimeRecording = false
  private runtimeEnableInFlight?: Promise<void>
  private readonly inspection = new BrowserInspection()
  readonly webTools = new WebMcpTools(this)
  private readonly webToolCleanup = new Set<Promise<void>>()
  private readonly pending = new Set<(error: Error) => void>()
  private dialogTimer?: ReturnType<typeof setTimeout>
  private revision?: SnapshotRevision
  private readonly snapshotMutex = new Mutex(new BrowserSessionError('debugger_unavailable'))
  private operations = 0
  private captures = 0
  private readonly actionMutex = new Mutex(new BrowserSessionError('debugger_unavailable'))
  private readonly events = new Emitter<CdpEvent>()
  readonly onEvent = this.events.event
  private readonly downloadItems = new Map<DownloadItem, () => void>()
  private readonly downloadUpdates = new Map<DownloadItem, { filename: string; state: string }>()
  private dismissedDialog?: BrowserDialog
  private readonly electronSession: Electron.Session
  private readonly electronDebugger: Electron.Debugger

  constructor(
    readonly guest: Electron.WebContents,
    ownership: SessionOwnership['ownership']
  ) {
    this.ownership = ownership
    this.electronSession = guest.session
    this.electronDebugger = guest.debugger
    this.electronDebugger.on('message', this.onMessage)
    this.electronDebugger.on('detach', this.onDetach)
    guest.once('destroyed', this.onDestroyed)
    if (ownership === 'managed') this.electronSession.on('will-download', this.onDownload)
  }

  private get observing(): boolean {
    return this.ownership === 'managed' || this.observers > 0
  }

  async observe(options: CommandOptions = {}): Promise<Disposable> {
    if (this.disposed) throw new BrowserSessionError('debugger_unavailable')
    if (!this.observing) {
      this.clearBrowserRefs()
      this.electronSession.on('will-download', this.onDownload)
    }
    this.observers++
    let released = false
    const dispose = () => {
      if (released) return
      released = true
      this.observers--
      if (!this.observing) this.stopObserving()
    }
    try {
      await this.send('Network.enable', undefined, options)
      return { dispose }
    } catch (error) {
      dispose()
      throw error
    }
  }

  private stopObserving(): void {
    this.electronSession.removeListener('will-download', this.onDownload)
    for (const cleanup of this.downloadItems.values()) cleanup()
    this.downloadItems.clear()
    this.downloadUpdates.clear()
    this.inspection.clear()
  }

  get documentId() {
    return this.currentDocumentId
  }

  get mainFrameId() {
    return this.currentMainFrameId
  }

  get busy() {
    return this.operations > 0 || this.pending.size > 0 || this.downloadItems.size > 0
  }

  isAvailable(): boolean {
    return (
      !this.disposed &&
      !this.guest.isDestroyed() &&
      !this.guest.isDevToolsOpened() &&
      this.attached &&
      this.electronDebugger.isAttached()
    )
  }

  private invalidateDocument() {
    this.epoch++
    this.webTools.reset()
    this.invalidateAnnotationContext()
    this.clearBrowserRefs()
  }

  private clearBrowserRefs() {
    this.refs.clear()
    this.nodeRefs.clear()
    this.refTargets.clear()
    this.revision = undefined
  }

  private invalidateAnnotationContext() {
    this.annotationContextEpoch++
    this.annotationContextId = undefined
  }

  private clearDialog() {
    if (this.dialogTimer) clearTimeout(this.dialogTimer)
    this.dialogTimer = undefined
    this.pendingDialog = undefined
  }

  private rejectPending(error: Error) {
    for (const reject of [...this.pending]) reject(error)
  }

  private readonly onMessage = (_event: Electron.Event, method: string, params: unknown, sessionId?: string) => {
    if (sessionId || !cdpEventMethods.has(method)) return
    this.handleEvent({ method, params } as CdpEvent)
  }

  private handleEvent(event: CdpEvent) {
    const { method, params } = event
    if (method === 'Page.frameNavigated' && !params.frame.parentId) {
      this.currentMainFrameId = params.frame.id
      this.currentDocumentId = params.frame.loaderId
      this.invalidateDocument()
      this.clearDialog()
    } else if (
      method === 'Runtime.executionContextsCleared' ||
      (method === 'Runtime.executionContextDestroyed' && params.executionContextId === this.annotationContextId)
    ) {
      this.invalidateAnnotationContext()
    } else if (method === 'Page.javascriptDialogOpening') {
      this.pendingDialog = { type: params.type, message: params.message }
      this.rejectPending(new BrowserSessionError('dialog_open', this.pendingDialog))
      if (this.ownership === 'managed') {
        if (this.dialogTimer) clearTimeout(this.dialogTimer)
        this.dialogTimer = setTimeout(() => {
          const dialog = this.pendingDialog
          void this.send('Page.handleJavaScriptDialog', { accept: false })
            .then(() => {
              this.dismissedDialog = dialog
            })
            .catch((error) => logger.debug('Failed to dismiss browser dialog', error))
        }, 60_000)
        this.dialogTimer.unref()
      }
    } else if (method === 'Page.javascriptDialogClosed') this.clearDialog()
    if (this.observing) this.inspection.record(event)
    this.webTools.record(event)
    this.events.fire(event)
  }

  private readonly onDetach = () => {
    this.attached = false
    this.runtimeRecording = false
    this.runtimeEnableInFlight = undefined
    this.invalidateDocument()
    this.clearDialog()
    this.inspection.clear()
    this.rejectPending(new BrowserSessionError('debugger_unavailable'))
  }

  private readonly onDestroyed = () => this.dispose()

  wait<T>(operation: Promise<T>, options: CommandOptions): Promise<T> {
    const deadline = options.deadline ?? Date.now() + 5_000
    return new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        options.signal?.removeEventListener('abort', abort)
        this.pending.delete(fail)
      }
      const fail = (error: Error) => {
        cleanup()
        reject(error)
      }
      const abort = () => fail(options.signal!.reason)
      this.pending.add(fail)
      const timer = setTimeout(() => fail(new BrowserSessionError('timeout')), Math.max(0, deadline - Date.now()))
      options.signal?.addEventListener('abort', abort, { once: true })
      operation.then((value) => {
        cleanup()
        resolve(value)
      }, fail)
      if (options.signal?.aborted) abort()
    })
  }

  private async ensureAttached(options: CommandOptions = {}): Promise<void> {
    this.attachWaiters++
    try {
      await this.wait(this.attach(), options)
    } finally {
      this.attachWaiters--
      if (!this.attachWaiters && this.attaching) {
        this.attachingAbort?.abort(new BrowserSessionError('debugger_unavailable'))
        await this.attaching.catch(() => undefined)
      }
    }
  }

  private async attach(): Promise<void> {
    if (this.disposed || this.guest.isDestroyed() || this.guest.isDevToolsOpened())
      throw new BrowserSessionError('debugger_unavailable')
    if (this.attaching) return this.attaching
    if (this.isAvailable()) return
    if (this.electronDebugger.isAttached()) throw new BrowserSessionError('debugger_unavailable')
    try {
      this.electronDebugger.attach('1.3')
      this.attached = true
    } catch {
      throw new BrowserSessionError('debugger_unavailable')
    }
    const epoch = this.epoch
    this.attachingAbort = new AbortController()
    const options = { signal: this.attachingAbort.signal, deadline: Date.now() + 5_000 }
    const init = async () => {
      for (const method of [
        'Page.enable',
        'DOM.enable',
        'Accessibility.enable',
        ...(this.observing ? (['Network.enable'] as const) : [])
      ] as const) {
        options.signal.throwIfAborted()
        if (!this.isAvailable()) throw new BrowserSessionError('debugger_unavailable')
        await this.wait(this.dispatch(method, undefined), options)
      }
      options.signal.throwIfAborted()
      const result = await this.wait(this.dispatch('Page.getFrameTree', undefined), options)
      if (!this.isAvailable()) throw new BrowserSessionError('debugger_unavailable')
      if (this.epoch === epoch) {
        this.currentMainFrameId = result.frameTree.frame.id
        this.currentDocumentId = result.frameTree.frame.loaderId ?? this.mainFrameId
      }
    }
    this.attaching = init()
    try {
      await this.attaching
    } catch (error) {
      this.rejectPending(error instanceof Error ? error : new BrowserSessionError('debugger_unavailable'))
      this.detach()
      throw error
    } finally {
      this.attaching = undefined
      this.attachingAbort = undefined
    }
  }

  private dispatch<M extends CdpMethod>(
    method: M,
    params: ProtocolMapping.Commands[NoInfer<M>]['paramsType'][0]
  ): Promise<ProtocolMapping.Commands[M]['returnType']> {
    return this.electronDebugger.sendCommand(method, params)
  }

  async send<M extends CdpMethod>(
    method: M,
    ...[params, options = {}]: CdpCommandArgs<NoInfer<M>>
  ): Promise<ProtocolMapping.Commands[M]['returnType']> {
    if (!cdpAllowList.has(method)) throw new BrowserSessionError('not_allowed')
    options.signal?.throwIfAborted()
    if (options.deadline !== undefined && options.deadline <= Date.now()) throw new BrowserSessionError('timeout')
    if (this.pendingDialog && method !== 'Page.handleJavaScriptDialog')
      throw new BrowserSessionError('dialog_open', this.pendingDialog)
    this.lastActive = Date.now()
    this.operations++
    let capturing = false
    try {
      await this.ensureAttached(options)
      options.signal?.throwIfAborted()
      if (options.deadline !== undefined && options.deadline <= Date.now()) throw new BrowserSessionError('timeout')
      if (!this.isAvailable()) throw new BrowserSessionError('debugger_unavailable')
      if (this.pendingDialog && method !== 'Page.handleJavaScriptDialog')
        throw new BrowserSessionError('dialog_open', this.pendingDialog)
      if (method === 'Page.captureScreenshot' && this.guest.getType() === 'webview') {
        // Keep Chromium producing frames until the CDP copy completes, even for an occluded guest.
        if (this.captures === 0) this.guest.beginFrameSubscription(true, () => undefined)
        this.captures++
        capturing = true
      }
      const result = await this.wait(this.dispatch(method, params), options)
      if (method === 'Page.handleJavaScriptDialog') this.clearDialog()
      return result
    } finally {
      if (capturing && --this.captures === 0 && !this.guest.isDestroyed()) this.guest.endFrameSubscription()
      this.operations--
      this.lastActive = Date.now()
    }
  }

  async run<T>(operation: () => Promise<T>, options: CommandOptions = {}): Promise<T> {
    if (this.disposed) throw new BrowserSessionError('debugger_unavailable')
    options.signal?.throwIfAborted()
    this.operations++
    const acquisition = this.actionMutex.acquire()
    let release: (() => void) | undefined
    try {
      try {
        release =
          options.signal || options.deadline !== undefined ? await this.wait(acquisition, options) : await acquisition
      } catch (error) {
        void acquisition.then(
          (unlock) => unlock(),
          () => undefined
        )
        throw error
      }
      if (this.disposed) throw new BrowserSessionError('debugger_unavailable')
      options.signal?.throwIfAborted()
      if (options.deadline !== undefined && options.deadline <= Date.now()) throw new BrowserSessionError('timeout')
      return await operation()
    } finally {
      release?.()
      this.operations--
      this.lastActive = Date.now()
    }
  }

  async pause(ms: number, options: CommandOptions = {}): Promise<void> {
    if (this.disposed) throw new BrowserSessionError('debugger_unavailable')
    if (this.pendingDialog) throw new BrowserSessionError('dialog_open', this.pendingDialog)
    const controller = new AbortController()
    try {
      await this.wait(delay(ms, undefined, { signal: controller.signal }), options)
      if (this.disposed) throw new BrowserSessionError('debugger_unavailable')
    } finally {
      controller.abort()
    }
  }

  takeEvents() {
    const downloads = [...this.downloadUpdates.values()]
    this.downloadUpdates.clear()
    const dismissedDialog = this.dismissedDialog
    this.dismissedDialog = undefined
    return { ...(downloads.length ? { downloads } : {}), ...(dismissedDialog ? { dismissedDialog } : {}) }
  }

  private readonly onDownload = (_event: Electron.Event, item: DownloadItem, guest: Electron.WebContents) => {
    if (guest !== this.guest) return
    let filename = item.getFilename()
    const record = (state: string) => {
      this.downloadUpdates.set(item, { filename, state })
      if (this.downloadUpdates.size > 200) this.downloadUpdates.delete(this.downloadUpdates.keys().next().value!)
    }
    const updated = (_event: Electron.Event, state: string) => record(state)
    const done = (_event: Electron.Event, state: string) => {
      record(state)
      cleanup()
      this.downloadItems.delete(item)
    }
    const cleanup = () => {
      item.removeListener('updated', updated)
      item.removeListener('done', done)
    }
    this.downloadItems.set(item, cleanup)
    item.on('updated', updated)
    item.once('done', done)
    if (this.ownership === 'managed') {
      try {
        const slot = reserveManagedDownload(filename)
        filename = slot.filename
        item.setSavePath(slot.savePath)
      } catch (error) {
        logger.warn('Failed to reserve a managed download destination', { error })
        filename = path.basename(filename) || 'download'
        done({} as Electron.Event, 'cancelled')
        item.cancel()
        return
      }
    }
    record('progressing')
  }

  resolveRef(ref: BrowserRef): number {
    const id = this.refs.get(ref)
    if (id === undefined) throw new BrowserSessionError('stale_ref')
    return id
  }

  private rememberRefTargets(nodes: CdpAccessibilityNode[]) {
    const candidates = new Map<string, { node: CdpAccessibilityNode; role: string; name: string; count: number }>()
    for (const node of nodes) {
      const role = node.role?.value
      const name = node.name?.value
      if (node.frameId && node.frameId !== this.mainFrameId) continue
      const ref = node.backendDOMNodeId === undefined ? undefined : this.nodeRefs.get(node.backendDOMNodeId)
      if (ref) this.refTargets.delete(ref)
      if (typeof role !== 'string' || !role || typeof name !== 'string' || !name || name.length > 2000) continue
      const key = JSON.stringify([role, name])
      const group = candidates.get(key)
      if (group) group.count++
      else candidates.set(key, { node, role, name, count: 1 })
    }
    for (const { node, role, name, count } of candidates.values()) {
      if (count !== 1 || node.ignored) continue
      const ref = node.backendDOMNodeId === undefined ? undefined : this.nodeRefs.get(node.backendDOMNodeId)
      if (ref) this.refTargets.set(ref, { role, name })
    }
  }

  private async queryElements(query: { role?: string; name?: string }, options: CommandOptions) {
    // Hidden managed tabs need focus emulation for Chromium to complete AX updates.
    if (this.ownership === 'managed') await this.send('Emulation.setFocusEmulationEnabled', { enabled: true }, options)
    const epoch = this.epoch
    const { root } = await this.send('DOM.getDocument', { depth: 0 }, options)
    if (epoch !== this.epoch) throw new BrowserSessionError('stale_ref')
    const { nodes } = await this.send(
      'Accessibility.queryAXTree',
      { backendNodeId: root.backendNodeId, role: query.role, accessibleName: query.name },
      options
    )
    if (epoch !== this.epoch) throw new BrowserSessionError('stale_ref')
    return nodes.filter((node) => !node.frameId || node.frameId === this.mainFrameId)
  }

  async find(query: { role?: string; name?: string }, options: CommandOptions = {}) {
    if (!query.role && !query.name) throw new BrowserSessionError('not_allowed')
    const nodes = await this.queryElements(query, options)
    const candidates = nodes.filter((node) => !node.ignored && node.backendDOMNodeId !== undefined)
    const matches = candidates.slice(0, 100).map((node) => ({
      ref: this.allocateRef(node.backendDOMNodeId!),
      role: truncateText(String(node.role?.value ?? ''), 200),
      name: truncateText(String(node.name?.value ?? ''), 200)
    }))
    this.rememberRefTargets(nodes)
    return { matches, truncated: candidates.length > matches.length }
  }

  async recoverRef(ref: BrowserRef, options: CommandOptions = {}): Promise<number> {
    const previous = this.resolveRef(ref)
    const target = this.refTargets.get(ref)
    if (!target) throw new BrowserSessionError('stale_ref')
    const nodes = await this.queryElements(target, options)
    if (this.resolveRef(ref) !== previous) throw new BrowserSessionError('stale_ref')
    if (nodes.length !== 1 || nodes[0].ignored) throw new BrowserSessionError('stale_ref')
    const id = nodes[0].backendDOMNodeId
    if (id === undefined || id === previous || this.nodeRefs.has(id)) throw new BrowserSessionError('stale_ref')
    this.nodeRefs.delete(previous)
    this.nodeRefs.set(id, ref)
    this.refs.set(ref, id)
    return id
  }

  /** Enables CDP Runtime events on demand. Returns true when this call started recording for the current
   *  attachment, false when recording was already on. Lazy because eager Runtime.enable tips off site
   *  anti-debugging (#23400). */
  async enableRuntime(options: CommandOptions = {}): Promise<boolean> {
    if (this.disposed) throw new BrowserSessionError('debugger_unavailable')
    const inFlight = this.runtimeEnableInFlight
    if (inFlight) {
      await inFlight
      return false
    }
    if (this.runtimeRecording) return false
    this.runtimeRecording = true
    const attempt = this.send('Runtime.enable', undefined, options).then(
      () => undefined,
      (error: unknown) => {
        // Roll back only our own claim: a detach + new claim must not be cleared by this failure.
        if (this.runtimeEnableInFlight === attempt) this.runtimeRecording = false
        throw error
      }
    )
    this.runtimeEnableInFlight = attempt
    try {
      await attempt
      return true
    } finally {
      if (this.runtimeEnableInFlight === attempt) this.runtimeEnableInFlight = undefined
    }
  }

  consoleMessages(level: ConsoleLevel = 'all', clear = false) {
    if (this.disposed) throw new BrowserSessionError('debugger_unavailable')
    return this.inspection.consoleMessages(level, clear)
  }

  async readConsoleMessages(level: ConsoleLevel = 'all', clear = false, options: CommandOptions = {}) {
    if (this.disposed) throw new BrowserSessionError('debugger_unavailable')
    const recordingStarted = await this.enableRuntime(options)
    return { ...this.inspection.consoleMessages(level, clear), recordingStarted }
  }

  networkRequests(clear = false) {
    if (this.disposed) throw new BrowserSessionError('debugger_unavailable')
    return this.inspection.networkRequests(clear)
  }

  private allocateRef = (id: number): BrowserRef => {
    let ref = this.nodeRefs.get(id)
    if (!ref) {
      ref = `e${this.nextRef++}`
      this.nodeRefs.set(id, ref)
      this.refs.set(ref, id)
    }
    return ref
  }

  async snapshot(
    options: SnapshotOptions = {},
    commandOptions: CommandOptions = {}
  ): Promise<{ text: string; snapshot: BrowserSnapshot }> {
    if (this.disposed) throw new BrowserSessionError('debugger_unavailable')
    const opts = snapshotOptionsSchema.parse(options)
    const capture = async () => {
      this.operations++
      try {
        await this.ensureAttached(commandOptions)
        const epoch = this.epoch
        const scope = opts.scope ? this.resolveRef(opts.scope) : undefined
        const raw = await captureSnapshot(this, commandOptions)
        if (epoch !== this.epoch) throw new BrowserSessionError('stale_ref')
        const tree = buildSnapshotTree(raw, this.allocateRef, scope)
        const url = this.guest.getURL()
        const title = this.guest.getTitle()
        this.rememberRefTargets(raw.ax)
        const snapshot: BrowserSnapshot = {
          ...tree,
          documentId: this.documentId,
          url: sanitizeSnapshotUrl(url),
          title: title === url ? sanitizeSnapshotUrl(title) : title,
          truncated: false
        }
        const maxChars = opts.maxChars ?? 40_000
        const revision = serializeSnapshot(snapshot, maxChars)
        const text = opts.full || opts.scope ? revision.text : diffSnapshot(this.revision, revision, maxChars)
        if (!opts.scope) this.revision = revision
        return { text, snapshot }
      } finally {
        this.operations--
        this.lastActive = Date.now()
      }
    }
    return this.snapshotMutex.runExclusive(capture)
  }

  async describeElement(
    annotation: WebviewAnnotation,
    budget: AccessibilityCaptureBudget,
    options: CommandOptions = {}
  ) {
    options.signal?.throwIfAborted()
    if (options.deadline !== undefined && options.deadline <= Date.now()) return createAccessibilityContext('timeout')
    if (budget.remaining <= 0) return createAccessibilityContext('budget_exceeded')
    this.operations++
    try {
      await this.ensureAttached(options)
      await this.enableRuntime(options)
      const epoch = this.epoch
      const contextEpoch = this.annotationContextEpoch
      if (this.annotationContextId === undefined) {
        const destroyedContexts = new Set<number>()
        const onContextDestroyed = (
          _event: Electron.Event,
          method: string,
          params: { executionContextId: number },
          sessionId?: string
        ) => {
          if (!sessionId && method === 'Runtime.executionContextDestroyed')
            destroyedContexts.add(params.executionContextId)
        }
        this.electronDebugger.on('message', onContextDestroyed)
        try {
          const world = await this.send(
            'Page.createIsolatedWorld',
            {
              frameId: this.mainFrameId,
              worldName: 'cherry-webview-annotation-accessibility',
              grantUniveralAccess: false
            },
            options
          )
          if (
            epoch !== this.epoch ||
            contextEpoch !== this.annotationContextEpoch ||
            destroyedContexts.has(world.executionContextId)
          )
            throw new BrowserSessionError('stale_ref')
          this.annotationContextId = world.executionContextId
        } finally {
          this.electronDebugger.removeListener('message', onContextDestroyed)
        }
      }
      const result = await describeElement(
        this,
        this.annotationContextId,
        annotation,
        budget,
        options.deadline ?? Date.now() + 5_000,
        options.signal
      )
      if (epoch !== this.epoch || contextEpoch !== this.annotationContextEpoch)
        throw new BrowserSessionError('stale_ref')
      return result
    } finally {
      this.operations--
      this.lastActive = Date.now()
    }
  }

  async invokeWebTool(
    params: ProtocolMapping.Commands['WebMCP.invokeTool']['paramsType'][0],
    onAcknowledged: (invocationId: string) => void | Promise<void>
  ) {
    if (!this.isAvailable()) throw new BrowserSessionError('debugger_unavailable')
    if (this.pendingDialog) throw new BrowserSessionError('dialog_open', this.pendingDialog)
    let timer: ReturnType<typeof setTimeout>
    const acknowledgement = Promise.race([
      this.dispatch('WebMCP.invokeTool', params).then(({ invocationId }) => onAcknowledged(invocationId)),
      new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(new BrowserSessionError('timeout')), 5000)
      })
    ])
    const cleanup = acknowledgement
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timer)
        this.webToolCleanup.delete(cleanup)
      })
    this.webToolCleanup.add(cleanup)
    return acknowledgement
  }

  cancelWebTool(invocationId: string): Promise<void> {
    if (
      !this.attached ||
      this.guest.isDestroyed() ||
      this.guest.isDevToolsOpened() ||
      !this.electronDebugger.isAttached()
    )
      return Promise.resolve()
    let timer: ReturnType<typeof setTimeout>
    const cancellation = Promise.race([
      this.dispatch('WebMCP.cancelInvocation', { invocationId }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1000)
      })
    ])
      .then(
        () => undefined,
        (error) => logger.debug('WebMCP cancellation failed', { error })
      )
      .finally(() => {
        clearTimeout(timer)
        this.webToolCleanup.delete(cancellation)
      })
    this.webToolCleanup.add(cancellation)
    return cancellation
  }

  async settleWebTools(): Promise<void> {
    while (this.webToolCleanup.size) await Promise.all(this.webToolCleanup)
    if (this.disposed) {
      this.detach()
      this.electronDebugger.removeListener('detach', this.onDetach)
    }
  }

  private detach() {
    if (this.attached && !this.guest.isDestroyed() && this.electronDebugger.isAttached()) {
      try {
        this.electronDebugger.detach()
      } catch (error) {
        logger.debug('Failed to detach browser debugger', { error })
      }
    }
    this.attached = false
    this.runtimeRecording = false
    this.runtimeEnableInFlight = undefined
  }

  dispose(): void {
    if (this.disposed) return
    this.webTools.reset()
    this.disposed = true
    this.actionMutex.cancel()
    this.snapshotMutex.cancel()
    this.clearDialog()
    this.stopObserving()
    this.events.dispose()
    this.rejectPending(new BrowserSessionError('debugger_unavailable'))
    this.invalidateDocument()
    this.electronDebugger.removeListener('message', this.onMessage)
    this.guest.removeListener('destroyed', this.onDestroyed)
    void this.settleWebTools()
  }
}
