import {
  Activity,
  Component,
  createContext,
  createElement,
  Fragment,
  type ReactNode,
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState
} from 'react'
import { createRoot } from 'react-dom/client'

import { type PluginPage, readPage } from './index'

/** Bundled by the page. No renderer context, components or IPC handles cross the document boundary. */
export function definePage<T, Bindings>(setup: (page: PluginPage<T>) => Bindings | Promise<Bindings>) {
  type Value = PluginPage<T> & Bindings
  const Context = createContext<Value | null>(null)

  function usePage() {
    const value = use(Context)
    if (!value) throw new Error('Missing page provider')
    return value
  }

  /** Bind the returned handler to a refresh control. The Server verifies the optional displayed item. */
  function usePageInvalidation(reload: () => void, focus?: string) {
    const { onInvalidate, onRefreshClick } = usePage()
    const run = useEffectEvent(reload)
    useEffect(() => onInvalidate(run), [onInvalidate])
    return () => onRefreshClick(focus)
  }

  function Page({
    children,
    pending,
    failed
  }: {
    children: (page: Value, refresh: () => Promise<void>, loading: boolean) => ReactNode
    pending: ReactNode
    failed: (retry: () => Promise<void>) => ReactNode
  }) {
    const [value, setValue] = useState<Value>()
    const [loading, setLoading] = useState(true)
    const [error, setError] = useState(false)
    const request = useRef<AbortController | null>(null)

    const refresh = useCallback(async () => {
      request.current?.abort()
      const controller = new AbortController()
      request.current = controller
      setLoading(true)
      try {
        const page = await readPage<T>(controller.signal)
        controller.signal.throwIfAborted()
        const bindings = await setup(page)
        controller.signal.throwIfAborted()
        document.documentElement.lang = page.locale
        document.documentElement.classList.toggle('dark', page.dark)
        setError(false)
        setValue({ ...bindings, ...page })
      } catch {
        if (!controller.signal.aborted) setError(true)
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }, [])

    useEffect(() => {
      void refresh()
      return () => request.current?.abort()
    }, [refresh])

    const fallback = loading ? pending : error ? failed(refresh) : null
    if (!value) return fallback

    // The host retires the old model on refresh. Keep drafts mounted without allowing stale actions.
    return createElement(
      Fragment,
      null,
      createElement(Activity, {
        mode: error ? 'hidden' : 'visible',
        children: createElement(Context, { value }, children(value, refresh, loading))
      }),
      error && fallback
    )
  }

  return { Page, usePage, usePageInvalidation }
}

class PluginErrorBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch() {
    // Let the host retire this page's approvals and offer a fresh guest on retry.
    window.close()
  }

  render() {
    return this.state.failed ? null : this.props.children
  }
}

/** Used by the generated React entry inside the standalone document. */
export function mountPage(app: ReactNode) {
  const root = document.getElementById('root')
  if (!root) throw new Error('Missing page root')
  createRoot(root).render(createElement(PluginErrorBoundary, null, app))
}
