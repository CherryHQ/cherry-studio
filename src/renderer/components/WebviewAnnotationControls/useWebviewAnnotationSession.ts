import type { WebviewTag } from 'electron'
import type { RefObject } from 'react'
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import {
  WEBVIEW_ANNOTATION_BRIDGE_CHANNEL,
  type WebviewAnnotation,
  type WebviewAnnotationAnchorRect,
  WebviewAnnotationGuestEventSchema,
  type WebviewAnnotationHostCommand,
  type WebviewAnnotationLocale,
  type WebviewAnnotationTarget
} from '@shared/types/webviewAnnotation'

const logger = loggerService.withContext('useWebviewAnnotationSession')
const SNAPSHOT_TIMEOUT_MS = 2_000

interface SessionState {
  enabled: boolean
  count: number
  copying: boolean
  documentSessionId: string | null
  provisionalNavigation: boolean
  editor: EditorState | null
}

interface EditorState {
  requestId: string
  draft: string
  canDelete: boolean
  error: 'element_unavailable' | null
  anchor: WebviewAnnotationAnchorRect
}

type SessionStateUpdate = SessionState | ((current: SessionState) => SessionState)

const EMPTY_STATE: SessionState = {
  enabled: false,
  count: 0,
  copying: false,
  documentSessionId: null,
  provisionalNavigation: false,
  editor: null
}

function createSessionStore() {
  let snapshot = EMPTY_STATE
  const listeners = new Set<() => void>()

  const getSnapshot = () => snapshot
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const setState = (update: SessionStateUpdate) => {
    const next = typeof update === 'function' ? update(snapshot) : update
    if (
      Object.is(snapshot, next) ||
      (snapshot.enabled === next.enabled &&
        snapshot.count === next.count &&
        snapshot.copying === next.copying &&
        snapshot.documentSessionId === next.documentSessionId &&
        snapshot.provisionalNavigation === next.provisionalNavigation &&
        snapshot.editor === next.editor)
    ) {
      return
    }
    snapshot = next
    listeners.forEach((listener) => listener())
  }

  return { getSnapshot, subscribe, setState }
}

type SessionStore = ReturnType<typeof createSessionStore>

export interface WebviewAnnotationSavedPayload {
  updated: boolean
  annotation: WebviewAnnotation
  page: { url: string; title: string }
}

interface Options {
  webviewRef: RefObject<WebviewTag | null>
  webviewRevision: number
  isHostActive: boolean
  target: WebviewAnnotationTarget
  locale: WebviewAnnotationLocale
  theme: 'light' | 'dark'
  /** Host-resolved primary colour handed to the guest overlay. */
  accent: string
  /** Host-resolved readable foreground for the guest overlay's pin digits. */
  accentForeground: string
  /** Fired when the guest persists a newly created annotation. */
  onAnnotationSaved?: (payload: WebviewAnnotationSavedPayload) => void
}

interface Binding {
  webview: WebviewTag
  webviewId: number
}

interface PendingSnapshot {
  sessionId: string
  requestId: string
  resolve: (annotations: WebviewAnnotation[]) => void
  reject: (error: Error) => void
  timeout: ReturnType<typeof setTimeout>
}

interface CopyOperation extends Binding {
  sessionId: string
  target: WebviewAnnotationTarget
  generation: number
}

interface ProvisionalNavigation {
  url: string
  sessionId: string | null
  restoreEnabled: boolean
}

interface WebviewAnnotationSessionDeps {
  accent: string
  accentForeground: string
  isHostActive: boolean
  locale: WebviewAnnotationLocale
  onAnnotationSaved?: (payload: WebviewAnnotationSavedPayload) => void
  target: WebviewAnnotationTarget
  theme: 'light' | 'dark'
}

const snapshotEnvelope = (value: unknown) => {
  if (!value || typeof value !== 'object') return null
  const envelope = value as Record<string, unknown>
  if (
    envelope.type !== 'snapshot_ready' ||
    typeof envelope.sessionId !== 'string' ||
    typeof envelope.requestId !== 'string'
  ) {
    return null
  }
  return { sessionId: envelope.sessionId, requestId: envelope.requestId }
}

class WebviewAnnotationSessionController {
  binding: Binding | null = null
  sessionId: string | null = null
  retiredSessions = new Set<string>()
  pendingSnapshot: PendingSnapshot | null = null
  operation: CopyOperation | null = null
  provisionalNavigation: ProvisionalNavigation | null = null
  copyInFlight = false
  generation = 0

  constructor(
    private readonly store: SessionStore,
    private readonly depsRef: { current: WebviewAnnotationSessionDeps }
  ) {}

  getConfiguration() {
    const { accent, accentForeground, locale, theme } = this.depsRef.current
    return { locale, theme, accent, accentForeground }
  }

  async sendCommand(attachedWebview: WebviewTag, command: WebviewAnnotationHostCommand): Promise<boolean> {
    try {
      await attachedWebview.send(WEBVIEW_ANNOTATION_BRIDGE_CHANNEL, command)
      return true
    } catch (error) {
      logger.debug('Failed to send webview annotation command', { error })
      return false
    }
  }

  rejectPendingSnapshot(message: string) {
    const pending = this.pendingSnapshot
    if (!pending) return
    this.pendingSnapshot = null
    clearTimeout(pending.timeout)
    pending.reject(new Error(message))
  }

  invalidateOperation(message: string) {
    this.generation++
    this.rejectPendingSnapshot(message)
  }

  isSessionCurrent(binding: Binding, sessionId: string, generation: number) {
    return (
      this.binding === binding &&
      this.sessionId === sessionId &&
      !this.provisionalNavigation &&
      this.generation === generation &&
      this.depsRef.current.isHostActive
    )
  }

  requestSnapshot(operation: CopyOperation) {
    return new Promise<WebviewAnnotation[]>((resolve, reject) => {
      const requestId = crypto.randomUUID()
      const timeout = setTimeout(() => {
        const pending = this.pendingSnapshot
        if (!pending || pending.sessionId !== operation.sessionId || pending.requestId !== requestId) return
        this.pendingSnapshot = null
        reject(new Error('Timed out waiting for webview annotation snapshot'))
      }, SNAPSHOT_TIMEOUT_MS)
      const pending = { sessionId: operation.sessionId, requestId, resolve, reject, timeout }
      this.pendingSnapshot = pending
      void this.sendCommand(operation.webview, {
        type: 'request_snapshot',
        sessionId: operation.sessionId,
        requestId
      }).then((sent) => {
        if (sent || this.pendingSnapshot !== pending) return
        this.pendingSnapshot = null
        clearTimeout(timeout)
        reject(new Error('Failed to request webview annotation snapshot'))
      })
    })
  }

  isOperationCurrent(operation: CopyOperation) {
    const binding = this.binding
    if (
      this.operation !== operation ||
      !binding ||
      binding.webview !== operation.webview ||
      binding.webviewId !== operation.webviewId ||
      this.sessionId !== operation.sessionId ||
      this.generation !== operation.generation ||
      this.depsRef.current.target.id !== operation.target.id
    ) {
      return false
    }
    if (this.provisionalNavigation) return false
    try {
      return operation.webview.getWebContentsId() === operation.webviewId
    } catch {
      return false
    }
  }

  async toggle() {
    const binding = this.binding
    const sessionId = this.sessionId
    if (!binding || !sessionId) return false
    const generation = this.generation
    const enabled = !this.store.getSnapshot().enabled
    if (!(await this.sendCommand(binding.webview, { type: 'set_enabled', sessionId, enabled }))) return false
    if (!this.isSessionCurrent(binding, sessionId, generation)) return false
    this.store.setState((current) => ({ ...current, enabled, editor: enabled ? current.editor : null }))
    return true
  }

  setEditorDraft(draft: string) {
    this.store.setState((current) => (current.editor ? { ...current, editor: { ...current.editor, draft } } : current))
  }

  async saveEditor() {
    const binding = this.binding
    const sessionId = this.sessionId
    const editor = this.store.getSnapshot().editor
    const comment = editor?.draft.trim()
    if (!binding || !sessionId || !editor || editor.error || !comment) return false
    const generation = this.generation
    const sent = await this.sendCommand(binding.webview, {
      type: 'save_editor',
      sessionId,
      requestId: editor.requestId,
      comment
    })
    return sent && this.isSessionCurrent(binding, sessionId, generation)
  }

  async cancelEditor() {
    const binding = this.binding
    const sessionId = this.sessionId
    const editor = this.store.getSnapshot().editor
    if (!binding || !sessionId || !editor) return false
    const generation = this.generation
    if (!(await this.sendCommand(binding.webview, { type: 'cancel_editor', sessionId, requestId: editor.requestId }))) {
      return false
    }
    if (!this.isSessionCurrent(binding, sessionId, generation)) return false
    this.store.setState((current) =>
      current.editor?.requestId === editor.requestId ? { ...current, editor: null } : current
    )
    return true
  }

  async deleteEditor() {
    const binding = this.binding
    const sessionId = this.sessionId
    const editor = this.store.getSnapshot().editor
    if (!binding || !sessionId || !editor?.canDelete) return false
    const generation = this.generation
    const sent = await this.sendCommand(binding.webview, {
      type: 'delete_editor',
      sessionId,
      requestId: editor.requestId
    })
    return sent && this.isSessionCurrent(binding, sessionId, generation)
  }

  async copy() {
    if (this.copyInFlight || this.provisionalNavigation || this.store.getSnapshot().count === 0) return false
    const binding = this.binding
    const sessionId = this.sessionId
    if (!binding || !binding.webviewId || !sessionId) return false
    const operation: CopyOperation = {
      ...binding,
      sessionId,
      target: { ...this.depsRef.current.target },
      generation: this.generation
    }
    this.operation = operation
    this.copyInFlight = true
    this.store.setState((current) => ({ ...current, copying: true }))
    try {
      const annotations = await this.requestSnapshot(operation)
      if (annotations.length === 0 || !this.isOperationCurrent(operation))
        throw new Error('Annotation snapshot is stale')
      const markdown = await ipcApi.request('webview.export_annotations', {
        webviewId: operation.webviewId,
        documentSessionId: operation.sessionId,
        target: operation.target,
        annotations
      })
      if (!markdown || !this.isOperationCurrent(operation)) throw new Error('Annotation export is stale')
      await navigator.clipboard.writeText(markdown)
      return true
    } finally {
      if (this.operation === operation) this.operation = null
      this.copyInFlight = false
      this.store.setState((current) => ({ ...current, copying: false }))
    }
  }

  async clear() {
    const binding = this.binding
    const sessionId = this.sessionId
    if (!binding || !sessionId) return false
    const generation = this.generation
    if (!(await this.sendCommand(binding.webview, { type: 'clear', sessionId }))) return false
    if (this.isSessionCurrent(binding, sessionId, generation)) {
      this.invalidateOperation('Annotations cleared')
      this.store.setState((current) => ({ ...current, count: 0, editor: null }))
    }
    return true
  }

  createPublicActions() {
    return {
      cancelEditor: () => this.cancelEditor(),
      clear: () => this.clear(),
      copy: () => this.copy(),
      deleteEditor: () => this.deleteEditor(),
      saveEditor: () => this.saveEditor(),
      setEditorDraft: (draft: string) => this.setEditorDraft(draft),
      toggle: () => this.toggle()
    }
  }
}

export function useWebviewAnnotationSession({
  webviewRef,
  webviewRevision,
  isHostActive,
  target,
  locale,
  theme,
  accent,
  accentForeground,
  onAnnotationSaved
}: Options) {
  const webview = webviewRef.current
  const [store] = useState(createSessionStore)
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const [depsRef] = useState<{ current: WebviewAnnotationSessionDeps }>(() => ({
    current: { accent, accentForeground, isHostActive, locale, onAnnotationSaved, target, theme }
  }))
  useLayoutEffect(() => {
    depsRef.current = { accent, accentForeground, isHostActive, locale, onAnnotationSaved, target, theme }
  }, [depsRef, accent, accentForeground, isHostActive, locale, onAnnotationSaved, target, theme])
  const [{ controller, publicActions }] = useState(() => {
    const nextController = new WebviewAnnotationSessionController(store, depsRef)
    return { controller: nextController, publicActions: nextController.createPublicActions() }
  })

  useLayoutEffect(() => {
    if (!webview) return
    const attachedWebview = webview
    let webviewId = 0
    try {
      webviewId = attachedWebview.getWebContentsId()
    } catch {
      // A concrete but not-yet-attached webview has no usable id yet.
    }
    controller.invalidateOperation('Webview binding changed')
    controller.binding = { webview: attachedWebview, webviewId }
    controller.sessionId = null
    controller.retiredSessions = new Set()
    controller.provisionalNavigation = null
    store.setState(EMPTY_STATE)

    const retireSession = (clear: boolean, message: string) => {
      const sessionId = controller.sessionId
      controller.provisionalNavigation = null
      controller.invalidateOperation(message)
      if (sessionId) {
        void controller.sendCommand(attachedWebview, { type: 'deactivate', sessionId })
        if (clear) void controller.sendCommand(attachedWebview, { type: 'clear', sessionId })
        controller.retiredSessions.add(sessionId)
      }
      controller.sessionId = null
      store.setState(EMPTY_STATE)
    }

    const configureSession = (sessionId: string) => {
      void controller.sendCommand(attachedWebview, { type: 'configure', sessionId, ...controller.getConfiguration() })
    }

    const handleGuestMessage = (event: Electron.IpcMessageEvent) => {
      if (event.currentTarget !== attachedWebview) return
      if (event.channel !== WEBVIEW_ANNOTATION_BRIDGE_CHANNEL) return
      const rawGuestEvent = event.args[0]
      const envelope = snapshotEnvelope(rawGuestEvent)
      const pending = controller.pendingSnapshot
      if (
        envelope &&
        pending &&
        controller.sessionId === envelope.sessionId &&
        pending.sessionId === envelope.sessionId &&
        pending.requestId === envelope.requestId
      ) {
        const parsedSnapshot = WebviewAnnotationGuestEventSchema.safeParse(rawGuestEvent)
        if (!parsedSnapshot.success || parsedSnapshot.data.type !== 'snapshot_ready') {
          logger.debug('Rejected malformed webview annotation snapshot', { error: parsedSnapshot.error })
          controller.rejectPendingSnapshot('Invalid webview annotation snapshot')
          return
        }
        controller.pendingSnapshot = null
        clearTimeout(pending.timeout)
        pending.resolve(parsedSnapshot.data.annotations)
        return
      }

      const parsed = WebviewAnnotationGuestEventSchema.safeParse(rawGuestEvent)
      if (!parsed.success) return
      const guestEvent = parsed.data

      if (guestEvent.type === 'snapshot_ready') {
        return
      }

      if (guestEvent.type === 'editor_requested') {
        if (controller.sessionId !== guestEvent.sessionId || !depsRef.current.isHostActive) return
        store.setState((current) => ({
          ...current,
          editor: {
            requestId: guestEvent.requestId,
            draft: guestEvent.comment,
            canDelete: guestEvent.canDelete,
            error: null,
            anchor: guestEvent.anchor
          }
        }))
        return
      }

      if (guestEvent.type === 'editor_anchor_changed') {
        if (controller.sessionId !== guestEvent.sessionId) return
        store.setState((current) =>
          current.editor?.requestId === guestEvent.requestId
            ? { ...current, editor: { ...current.editor, anchor: guestEvent.anchor } }
            : current
        )
        return
      }

      if (guestEvent.type === 'editor_saved') {
        if (controller.sessionId !== guestEvent.sessionId || !depsRef.current.isHostActive) return
        let url = ''
        let title = ''
        try {
          url = attachedWebview.getURL() ?? ''
          title = attachedWebview.getTitle() ?? ''
        } catch {
          // Page metadata is best-effort; the annotation itself is already saved.
        }
        depsRef.current.onAnnotationSaved?.({
          annotation: guestEvent.annotation,
          updated: guestEvent.updated,
          page: { url, title }
        })
        return
      }

      if (guestEvent.type === 'editor_closed') {
        if (controller.sessionId !== guestEvent.sessionId) return
        store.setState((current) =>
          current.editor?.requestId === guestEvent.requestId ? { ...current, editor: null } : current
        )
        return
      }

      if (guestEvent.type === 'editor_error') {
        if (controller.sessionId !== guestEvent.sessionId) return
        store.setState((current) =>
          current.editor?.requestId === guestEvent.requestId
            ? { ...current, editor: { ...current.editor, error: guestEvent.reason } }
            : current
        )
        return
      }

      if (controller.retiredSessions.has(guestEvent.sessionId)) return
      const currentSessionId = controller.sessionId
      if (currentSessionId !== guestEvent.sessionId) {
        if (currentSessionId) controller.retiredSessions.add(currentSessionId)
        controller.invalidateOperation('Annotation session changed')
        controller.sessionId = guestEvent.sessionId
        try {
          controller.binding = { webview: attachedWebview, webviewId: attachedWebview.getWebContentsId() }
        } catch {
          controller.binding = { webview: attachedWebview, webviewId: 0 }
        }
        configureSession(guestEvent.sessionId)
      }

      const enabled = !controller.provisionalNavigation && depsRef.current.isHostActive && guestEvent.enabled
      store.setState((current) => ({
        ...current,
        enabled,
        count: guestEvent.count,
        documentSessionId: guestEvent.sessionId,
        provisionalNavigation: Boolean(controller.provisionalNavigation),
        editor: enabled ? current.editor : null
      }))
      if (!depsRef.current.isHostActive && guestEvent.enabled) {
        void controller.sendCommand(attachedWebview, { type: 'deactivate', sessionId: guestEvent.sessionId })
      }
    }

    const handleNavigation = (event: Electron.DidStartNavigationEvent) => {
      if (!event.isMainFrame || event.isInPlace) return
      const current = controller.provisionalNavigation
      controller.provisionalNavigation = {
        url: event.url,
        sessionId: controller.sessionId,
        restoreEnabled:
          current?.sessionId === controller.sessionId ? current.restoreEnabled : store.getSnapshot().enabled
      }
      controller.invalidateOperation('Webview navigation started')
      const sessionId = controller.sessionId
      if (sessionId) void controller.sendCommand(attachedWebview, { type: 'deactivate', sessionId })
      store.setState((currentState) => ({
        ...currentState,
        enabled: false,
        provisionalNavigation: true,
        editor: null
      }))
    }
    const handleRedirect = (event: Electron.DidRedirectNavigationEvent) => {
      const provisional = controller.provisionalNavigation
      if (provisional && event.isMainFrame && !event.isInPlace) provisional.url = event.url
    }
    const handleDidNavigate = (event: Electron.DidNavigateEvent) => {
      const provisional = controller.provisionalNavigation
      if (!provisional || event.url !== provisional.url) return
      retireSession(true, 'Webview document changed')
    }
    const handleDidFailLoad = (event: Electron.DidFailLoadEvent) => {
      const provisional = controller.provisionalNavigation
      if (!provisional || !event.isMainFrame || event.validatedURL !== provisional.url) return
      controller.provisionalNavigation = null
      const sessionId = controller.sessionId
      const restoreEnabled = Boolean(
        sessionId && sessionId === provisional.sessionId && provisional.restoreEnabled && depsRef.current.isHostActive
      )
      store.setState((currentState) => ({
        ...currentState,
        enabled: restoreEnabled,
        provisionalNavigation: false
      }))
      if (sessionId && restoreEnabled) {
        void controller.sendCommand(attachedWebview, { type: 'set_enabled', sessionId, enabled: true })
      }
      void controller.sendCommand(attachedWebview, { type: 'request_state' })
    }
    const handleRenderProcessGone = () => retireSession(false, 'Webview render process exited')
    const requestState = () => {
      void controller.sendCommand(attachedWebview, { type: 'request_state' })
    }

    attachedWebview.addEventListener('ipc-message', handleGuestMessage)
    attachedWebview.addEventListener('did-start-navigation', handleNavigation)
    attachedWebview.addEventListener('did-redirect-navigation', handleRedirect)
    attachedWebview.addEventListener('did-navigate', handleDidNavigate)
    attachedWebview.addEventListener('did-fail-load', handleDidFailLoad)
    attachedWebview.addEventListener('render-process-gone', handleRenderProcessGone)
    attachedWebview.addEventListener('dom-ready', requestState)
    requestState()

    return () => {
      controller.invalidateOperation('Webview annotation controls detached')
      const sessionId = controller.sessionId
      if (controller.binding?.webview === attachedWebview) {
        if (sessionId) void controller.sendCommand(attachedWebview, { type: 'deactivate', sessionId })
        controller.binding = null
        controller.sessionId = null
      }
      attachedWebview.removeEventListener('ipc-message', handleGuestMessage)
      attachedWebview.removeEventListener('did-start-navigation', handleNavigation)
      attachedWebview.removeEventListener('did-redirect-navigation', handleRedirect)
      attachedWebview.removeEventListener('did-navigate', handleDidNavigate)
      attachedWebview.removeEventListener('did-fail-load', handleDidFailLoad)
      attachedWebview.removeEventListener('render-process-gone', handleRenderProcessGone)
      attachedWebview.removeEventListener('dom-ready', requestState)
    }
  }, [controller, depsRef, store, webview, webviewRevision])

  const previousTargetIdRef = useRef(target.id)
  useEffect(() => {
    const previousTargetId = previousTargetIdRef.current
    previousTargetIdRef.current = target.id
    if (previousTargetId === target.id) return
    controller.invalidateOperation('Annotation target changed')
    const binding = controller.binding
    const sessionId = controller.sessionId
    if (binding && sessionId) void controller.sendCommand(binding.webview, { type: 'clear', sessionId })
    store.setState((current) => ({ ...current, enabled: false, count: 0, editor: null }))
  }, [controller, store, target.id])

  useEffect(() => {
    const binding = controller.binding
    const sessionId = controller.sessionId
    if (!binding || !sessionId) return
    void controller.sendCommand(binding.webview, { type: 'configure', sessionId, ...controller.getConfiguration() })
  }, [accent, accentForeground, controller, locale, target.label, theme])

  useEffect(() => {
    const binding = controller.binding
    const sessionId = controller.sessionId
    if (!binding || !sessionId) return
    if (!isHostActive) {
      void controller.sendCommand(binding.webview, { type: 'deactivate', sessionId })
      store.setState((current) => ({ ...current, enabled: false, editor: null }))
    } else {
      void controller.sendCommand(binding.webview, { type: 'request_state' })
    }
  }, [controller, isHostActive, store])

  return {
    enabled: state.enabled,
    count: state.count,
    ready: Boolean(webview && state.documentSessionId && !state.provisionalNavigation),
    copying: state.copying,
    editor: state.editor,
    toggle: publicActions.toggle,
    setEditorDraft: publicActions.setEditorDraft,
    saveEditor: publicActions.saveEditor,
    cancelEditor: publicActions.cancelEditor,
    deleteEditor: publicActions.deleteEditor,
    clear: publicActions.clear,
    copy: publicActions.copy
  }
}
