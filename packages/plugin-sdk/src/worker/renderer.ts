import { createContext, type ReactElement } from 'react'
import Reconciler from 'react-reconciler'
import { ConcurrentRoot, DefaultEventPriority } from 'react-reconciler/constants.js'

interface Children {
  nodes: Widget[]
}

export interface Widget extends Children {
  type: string
  props: {
    id?: string
    children?: unknown
    onClick?: () => void
    onChange?: (value: string | string[]) => void
    value?: string | string[]
  }
}

function remove(parent: Children, child: Widget) {
  const index = parent.nodes.indexOf(child)
  if (index >= 0) parent.nodes.splice(index, 1)
}

function insert(parent: Children, child: Widget, before?: Widget) {
  remove(parent, child)
  if (before) parent.nodes.splice(parent.nodes.indexOf(before), 0, child)
  else parent.nodes.push(child)
}

const noop = () => {}
const no = () => false
const context = {}
const HostTransitionContext = createContext(null)
let priority = 0

// Only this adapter depends on the reconciler version. The host never receives a React node.
const renderer = Reconciler({
  rendererPackageName: '@cherrystudio/plugin-sdk/gen-ui/worker',
  rendererVersion: '1',
  isPrimaryRenderer: true,
  supportsMutation: true,
  supportsPersistence: false,
  supportsHydration: false,
  getRootHostContext: () => context,
  getChildHostContext: () => context,
  getPublicInstance: () => null,
  prepareForCommit: () => null,
  resetAfterCommit: (root: Container) => root.publish(),
  createInstance: (type: string, props: Widget['props']): Widget => ({ type, props, nodes: [] }),
  createTextInstance: (): never => {
    throw new Error('Use a GenUI Text component')
  },
  shouldSetTextContent: no,
  finalizeInitialChildren: no,
  appendInitialChild: insert,
  appendChild: insert,
  appendChildToContainer: insert,
  insertBefore: insert,
  insertInContainerBefore: insert,
  removeChild: remove,
  removeChildFromContainer: remove,
  clearContainer: (root: Container) => {
    root.nodes = []
  },
  commitUpdate(node: Widget, _type: string, _previous: Widget['props'], props: Widget['props']) {
    node.props = props
  },
  extraDevToolsConfig: null,
  bindToConsole: () => noop,
  preparePortalMount: noop,
  beforeActiveInstanceBlur: noop,
  afterActiveInstanceBlur: noop,
  prepareScopeUpdate: noop,
  getInstanceFromScope: () => null,
  detachDeletedInstance: noop,
  getInstanceFromNode: () => null,
  getCurrentUpdatePriority: () => priority,
  setCurrentUpdatePriority: (value) => {
    priority = value
  },
  resolveUpdatePriority: () => priority || DefaultEventPriority,
  maySuspendCommit: no,
  maySuspendCommitOnUpdate: no,
  maySuspendCommitInSyncRender: no,
  preloadInstance: () => true,
  startSuspendingCommit: noop,
  suspendInstance: noop,
  suspendOnActiveViewTransition: noop,
  waitForCommitToBeReady: () => null,
  getSuspendedCommitReason: () => null,
  scheduleTimeout: setTimeout,
  cancelTimeout: clearTimeout,
  noTimeout: -1,
  trackSchedulerEvent: noop,
  resolveEventType: () => null,
  resolveEventTimeStamp: () => -1,
  shouldAttemptEagerTransition: no,
  requestPostPaintCallback: (callback) => setTimeout(() => callback(performance.now()), 0),
  resetFormInstance: noop,
  NotPendingTransition: null,
  HostTransitionContext
})

interface Container extends Children {
  publish(): void
}

export function createRoot(commit: (nodes: Widget[]) => void) {
  const container: Container = { nodes: [], publish: () => commit(container.nodes) }
  const fail = (error: unknown) => {
    queueMicrotask(() => {
      throw error
    })
  }
  const root = renderer.createContainer(container, ConcurrentRoot, null, false, null, '', fail, fail, fail, noop, null)
  return {
    render(view: ReactElement) {
      renderer.updateContainerSync(view, root, null, null)
      renderer.flushSyncWork()
    },
    dispatch(handler: () => void) {
      renderer.flushSyncFromReconciler(handler)
    }
  }
}
