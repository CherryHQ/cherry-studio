import { collectGenUiIssues } from '@cherrystudio/gen-ui-protocol'
import type {
  SurfaceAction,
  SurfaceDeclaration,
  SurfaceProvider,
  SurfaceScope,
  SurfaceSnapshot
} from '@cherrystudio/plugin-sdk/server'
import type { WindowId } from '@shared/ipc/types'
import { surfaceSnapshot, surfaceDeclaration } from '@shared/utils/pluginSurfaces'

interface Owner {
  windowId: WindowId
  instance: string
}
interface View {
  controller: AbortController
  owner: Owner
  scope: SurfaceScope
  revision: number
  bindings: Map<string, SurfaceAction>
}

/** Owned by one plugin activation. Neither targets nor account identities cross the renderer boundary. */
export class SurfacePublication {
  readonly declaration
  private readonly views = new Map<string, View>()
  private readonly lifetime = new AbortController()
  private account?: string
  private sequence = 0
  private observed = 0

  constructor(
    private readonly provider: SurfaceProvider,
    private readonly onReset = () => {}
  ) {
    this.declaration = surfaceDeclaration.parse(provider.declaration)
  }

  private async identify(signal: AbortSignal, starting?: View) {
    signal.throwIfAborted()
    const ticket = ++this.sequence
    const identity = await this.provider.identity(signal)
    signal.throwIfAborted()
    if (!identity || (ticket < this.observed && identity !== this.account)) throw new Error('Stale account')
    this.observed = Math.max(ticket, this.observed)
    if (identity === this.account) return
    const changed = this.account !== undefined
    this.account = identity
    if (changed) {
      for (const view of this.views.values()) if (view !== starting) this.release(view.owner)
      this.onReset()
    }
  }

  async read(owner: Owner, scope: SurfaceScope, signal: AbortSignal) {
    this.lifetime.signal.throwIfAborted()
    const { instance, windowId } = owner
    const previous = this.views.get(instance)
    if (
      previous &&
      (previous.owner.windowId !== windowId ||
        previous.scope.sessionId !== scope.sessionId ||
        previous.scope.workspacePath !== scope.workspacePath ||
        previous.scope.locale !== scope.locale)
    )
      throw new Error('Wrong surface owner')
    previous?.controller.abort()
    const controller = new AbortController()
    signal = AbortSignal.any([signal, this.lifetime.signal, controller.signal])
    const view: View = {
      controller,
      owner,
      scope: Object.freeze({ ...scope }),
      revision: ++this.sequence,
      bindings: new Map()
    }
    this.views.set(instance, view)
    const check = () => {
      if (this.views.get(instance) !== view) throw new Error('Stale surface')
    }
    await this.identify(signal, view)
    check()
    const result = await this.provider.read(view.scope, signal)
    check()
    await this.identify(signal)
    check()
    const { actions, ...reading } = parseSurfaceSnapshot(this.declaration, result)
    for (const action of actions) view.bindings.set(action.ref, action)
    return { ...reading, revision: view.revision, refs: [...view.bindings.keys()] }
  }

  async resolve(owner: Owner, revision: number, ref: string, signal: AbortSignal) {
    const view = this.views.get(owner.instance)
    const action = view?.bindings.get(ref)
    if (!action || !view || view.owner.windowId !== owner.windowId || view.revision !== revision)
      throw new Error('Unknown surface action')
    await this.identify(AbortSignal.any([signal, this.lifetime.signal, view.controller.signal]))
    if (this.views.get(owner.instance) !== view) throw new Error('Stale action')
    return action
  }

  release(owner: Owner) {
    const view = this.views.get(owner.instance)
    if (view?.owner.windowId !== owner.windowId) return
    this.views.delete(owner.instance)
    view.controller.abort()
  }

  releaseWindow(windowId: WindowId) {
    for (const { owner } of this.views.values()) if (owner.windowId === windowId) this.release(owner)
  }

  dispose() {
    this.lifetime.abort()
    this.views.clear()
  }
}

function parseSurfaceSnapshot(declaration: SurfaceDeclaration, source: unknown) {
  const snapshot: SurfaceSnapshot = surfaceSnapshot.parse(source)
  const { summary, badge, actions } = snapshot
  if ((summary && !declaration.summary) || (badge && !declaration.badge)) throw new Error('Undeclared contribution')
  if (summary && collectGenUiIssues(summary, { localImages: false }).length) throw new Error('Invalid summary')
  const refs = new Set<string>()
  for (const node of summary?.elements ?? []) {
    if (node.type !== 'Button') continue
    if (!node.props.actionRef) throw new Error('A summary cannot submit a chat message')
    refs.add(node.props.actionRef)
  }
  const bound = new Set<string>()
  for (const action of actions) {
    if (
      !refs.has(action.ref) ||
      bound.has(action.ref) ||
      !declaration.routes.some((route) => route.id === action.route)
    )
      throw new Error('Invalid surface action')
    bound.add(action.ref)
  }
  return snapshot
}
