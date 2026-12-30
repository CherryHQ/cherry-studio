import { expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

const dir = 'src/renderer/components/'

it('rejects broad transition-all (including array-joined and conditional) and unconditional GPU layer-promotion utilities', () => {
  const { diagnostics } = lintSources({
    [`${dir}BadStyles.tsx`]: `import { cn } from '@cherrystudio/ui'
export function BadStyles({ active }: { active: boolean }) {
  return (
    <div className="transition-all will-change-transform transform-[translateZ(0)]">
      <button
        className={cn(
          'hover:transition-all',
          active && 'transition-all',
          'transform-gpu',
          { 'will-change-[opacity]': true }
        )}
      />
      <span className={['text-xs', 'transition-all', active && 'opacity-100'].filter(Boolean).join(' ')} />
    </div>
  )
}`
  })

  const perfDiagnostics = diagnostics.filter((d) => d.ruleId === 'renderer-perf/no-broad-transition-or-layer-promotion')
  expect(perfDiagnostics).toHaveLength(8)
  expect(perfDiagnostics.every((d) => d.severity === 'error')).toBe(true)
})

it('allows narrow transitions, visibility-gated will-change, and conditional active-motion layer promotion', () => {
  const { diagnostics } = lintSources({
    [`${dir}GoodStyles.tsx`]: `import { cn } from '@cherrystudio/ui'
export function GoodStyles({ isDragging }: { isDragging: boolean }) {
  return (
    <div className="transition-colors will-change-auto will-change-[var(--visible-animation-will-change,auto)]">
      <button
        className={cn(
          'transition-[color,background-color,opacity]',
          isDragging && 'will-change-transform',
          isDragging ? 'transform-gpu' : '',
          { 'will-change-[opacity]': isDragging }
        )}
      />
      <span className={['transition-opacity', isDragging && 'translate-z-0'].filter(Boolean).join(' ')} />
    </div>
  )
}`
  })

  expect(diagnostics.filter((d) => d.ruleId === 'renderer-perf/no-broad-transition-or-layer-promotion')).toEqual([])
})

it('rejects synchronous DOM layout reads (including local and enclosing useCallback helpers) and non-ref-sync dependency-less useLayoutEffect', () => {
  const { diagnostics } = lintSources({
    [`${dir}BadLayoutEffect.tsx`]: `import { useCallback, useLayoutEffect, useRef } from 'react'

function readScrollWidth(el: HTMLElement) {
  return el.scrollWidth
}

export function BadLayoutEffect({ open }: { open: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const measureOuter = useCallback(() => {
    const el = ref.current
    if (!el) return 0
    return el.offsetHeight + readScrollWidth(el)
  }, [])

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const style = window.getComputedStyle(el)
    const measureLocal = () => el.scrollHeight + el.clientWidth + rect.height + Number(style.paddingTop)
    measureLocal()
    measureOuter()
  }, [open, measureOuter])

  useLayoutEffect(() => {
    document.title = open ? 'open' : 'closed'
  })

  return <div ref={ref} />
}`
  })

  const layoutDiagnostics = diagnostics.filter((d) => d.ruleId === 'renderer-perf/no-sync-layout-read-in-layout-effect')
  expect(layoutDiagnostics).toHaveLength(7)
  expect(layoutDiagnostics.some((d) => d.message.includes('getBoundingClientRect'))).toBe(true)
  expect(layoutDiagnostics.some((d) => d.message.includes('getComputedStyle'))).toBe(true)
  expect(layoutDiagnostics.some((d) => d.message.includes('scrollHeight'))).toBe(true)
  expect(layoutDiagnostics.some((d) => d.message.includes('clientWidth'))).toBe(true)
  expect(layoutDiagnostics.some((d) => d.message.includes('offsetHeight'))).toBe(true)
  expect(layoutDiagnostics.some((d) => d.message.includes('scrollWidth'))).toBe(true)
  expect(layoutDiagnostics.some((d) => d.message.includes('without a dependency array'))).toBe(true)
})

it('allows rAF/observer-deferred measurements (including enclosing useCallback helpers) and pure ref-sync useLayoutEffect', () => {
  const { diagnostics } = lintSources({
    [`${dir}GoodLayoutEffect.tsx`]: `import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
export function GoodLayoutEffect({ value }: { value: string }) {
  const elRef = useRef<HTMLDivElement>(null)
  const latestRef = useRef(value)
  const measureDeferred = useCallback(() => {
    const el = elRef.current
    if (!el) return
    void el.getBoundingClientRect()
    void el.clientWidth
  }, [])

  useLayoutEffect(() => {
    latestRef.current = value
    return () => {
      latestRef.current = ''
    }
  })

  useLayoutEffect(() => {
    const el = elRef.current
    if (!el) return
    const frame = requestAnimationFrame(measureDeferred)
    const observer = new ResizeObserver(() => {
      measureDeferred()
      void el.scrollHeight
    })
    observer.observe(el)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [value, measureDeferred])

  useEffect(() => {
    void elRef.current?.getBoundingClientRect()
  }, [value])

  return <div ref={elRef} />
}`
  })

  expect(diagnostics.filter((d) => d.ruleId === 'renderer-perf/no-sync-layout-read-in-layout-effect')).toEqual([])
})

it('rejects large useCallback clusters using distinct directed callback references (including fan-out)', () => {
  const { diagnostics } = lintSources({
    [`${dir}ChainedCallbacks.tsx`]: `import { useCallback, useState } from 'react'
export function FanOutProvider() {
  const [count, setCount] = useState(0)
  const cb1 = useCallback(() => setCount((v) => v + 1), [])
  const cb2 = useCallback(() => setCount((v) => v + 2), [])
  const cb3 = useCallback(() => setCount((v) => v + 3), [])
  const cb4 = useCallback(() => count, [count])
  const cb5 = useCallback(() => count + 1, [count])
  // Only 3 referencing callbacks, but 6 distinct directed callback-to-callback references.
  const saveDraft = useCallback(() => { cb1(); cb2(); cb3() }, [cb1, cb2, cb3])
  const removeKey = useCallback(() => { cb1(); cb2() }, [cb1, cb2])
  const toggleEnabled = useCallback(() => { cb3() }, [cb3])
  return <button type="button" onClick={saveDraft}>{cb4() + cb5() + (removeKey() ? 1 : 0) + (toggleEnabled() ? 1 : 0)}</button>
}`
  })

  const clusterDiagnostics = diagnostics.filter((d) => d.ruleId === 'renderer-perf/no-chained-callback-cluster')
  expect(clusterDiagnostics).toHaveLength(1)
  expect(clusterDiagnostics[0].severity).toBe('error')
  expect(clusterDiagnostics[0].message).toContain('FanOutProvider')
  expect(clusterDiagnostics[0].message).toContain('6 distinct intra-component callback references')
})

it('catches callback growth in an already-baselined cluster', () => {
  const { diagnostics } = lintSources({
    'src/renderer/components/CodeViewer.tsx': `import { useCallback, useState } from 'react'
export function CodeViewer() {
  const [n, setN] = useState(0)
  const c1 = useCallback(() => setN((v) => v + 1), [])
  const c2 = useCallback(() => c1(), [c1])
  const c3 = useCallback(() => c2(), [c2])
  const c4 = useCallback(() => c3(), [c3])
  const c5 = useCallback(() => c4(), [c4])
  const c6 = useCallback(() => c5(), [c5])
  const c7 = useCallback(() => c6(), [c6])
  const c8 = useCallback(() => c7(), [c7])
  const c9 = useCallback(() => c8(), [c8])
  const c10 = useCallback(() => c9(), [c9])
  const c11 = useCallback(() => c10(), [c10])
  const c12 = useCallback(() => c11(), [c11])
  const c13 = useCallback(() => c12(), [c12])
  const c14 = useCallback(() => c13(), [c13])
  const c15 = useCallback(() => c14(), [c14])
  const c16 = useCallback(() => c15(), [c15])
  const c17 = useCallback(() => c16(), [c16])
  const c18 = useCallback(() => c17(), [c17])
  const c19 = useCallback(() => c18(), [c18])
  const c20 = useCallback(() => c19(), [c19])
  return <button type="button" onClick={c20}>{n}</button>
}`
  })

  const clusterDiagnostics = diagnostics.filter((d) => d.ruleId === 'renderer-perf/no-chained-callback-cluster')
  expect(clusterDiagnostics).toHaveLength(1)
  expect(clusterDiagnostics[0].message).toContain('ceiling:')
})

it('allows module-scoped action factories and small independent useCallback hooks', () => {
  const { diagnostics } = lintSources({
    [`${dir}CleanCallbacks.tsx`]: `import { useCallback, useLayoutEffect, useState } from 'react'

function createActions(depsRef: { current: { setCount: (n: number) => void } }) {
  return {
    reset: () => depsRef.current.setCount(0),
    setOne: () => depsRef.current.setCount(1)
  }
}

export function CleanProvider() {
  const [count, setCount] = useState(0)
  const [depsRef] = useState(() => ({ current: { setCount } }))
  useLayoutEffect(() => {
    depsRef.current = { setCount }
  }, [setCount, depsRef])
  const [actions] = useState(() => createActions(depsRef))
  const inc = useCallback(() => setCount((v) => v + 1), [])
  const dec = useCallback(() => setCount((v) => v - 1), [])
  return (
    <div>
      <button type="button" onClick={inc}>{count}</button>
      <button type="button" onClick={dec}>-</button>
      <button type="button" onClick={actions.reset}>reset</button>
    </div>
  )
}`
  })

  expect(diagnostics.filter((d) => d.ruleId.startsWith('renderer-perf/'))).toEqual([])
})

it('rejects unmemoized context values on both React 19 <*Context> and React 18 <*.Provider>', () => {
  const { diagnostics } = lintSources({
    [`${dir}BadContextValue.tsx`]: `import { createContext, type ReactNode } from 'react'

const TabsContext = createContext<{ id: string } | null>(null)
const LegacyContext = createContext<unknown>(null)

export function BadContextValue({ id, children }: { id: string; children: ReactNode }) {
  const localValue = { id }
  return (
    <TabsContext value={localValue}>
      <TabsContext value={{ id }}>
        <LegacyContext.Provider value={[id]}>
          <LegacyContext.Provider value={() => id}>
            <LegacyContext.Provider value={new Map([[id, true]])}>
              {children}
            </LegacyContext.Provider>
          </LegacyContext.Provider>
        </LegacyContext.Provider>
      </TabsContext>
    </TabsContext>
  )
}`
  })

  const ctxDiagnostics = diagnostics.filter((d) => d.ruleId === 'renderer-perf/no-constructed-context-value')
  expect(ctxDiagnostics).toHaveLength(5)
  expect(ctxDiagnostics.every((d) => d.severity === 'error')).toBe(true)
  expect(ctxDiagnostics.filter((d) => d.message.includes('TabsContext'))).toHaveLength(2)
  expect(ctxDiagnostics.filter((d) => d.message.includes('LegacyContext.Provider'))).toHaveLength(3)
})

it('allows memoized, stateful, primitive, and module-constant context values', () => {
  const { diagnostics } = lintSources({
    [`${dir}GoodContextValue.tsx`]: `import { createContext, useMemo, useState, type ReactNode } from 'react'

const TabsContext = createContext<{ id: string } | null>(null)
const FlagContext = createContext(false)
const STATIC_VALUE = { id: 'static' }

function useStableController(id: string) {
  return useMemo(() => ({ id }), [id])
}

export function GoodContextValue({ id, children }: { id: string; children: ReactNode }) {
  const memoValue = useMemo(() => ({ id }), [id])
  const [stateValue] = useState(() => ({ id }))
  const hookValue = useStableController(id)
  return (
    <TabsContext value={memoValue}>
      <TabsContext value={stateValue}>
        <TabsContext value={STATIC_VALUE}>
          <TabsContext value={hookValue}>
            <FlagContext value={true}>{children}</FlagContext>
          </TabsContext>
        </TabsContext>
      </TabsContext>
    </TabsContext>
  )
}`
  })

  expect(diagnostics.filter((d) => d.ruleId === 'renderer-perf/no-constructed-context-value')).toEqual([])
})

it('rejects render-phase ref mutations and synchronous render-phase calls to depsRef-backed controllers', () => {
  const { diagnostics } = lintSources({
    [`${dir}BadRenderRef.tsx`]: `import { useLayoutEffect, useMemo, useRef, useState } from 'react'

class SampleController {
  constructor(private readonly depsRef: { current: { items: string[] } }) {}
  canDelete = () => this.depsRef.current.items.length > 0
}

function createSampleActions(depsRef: { current: { items: string[] } }) {
  return {
    getCount: () => depsRef.current.items.length
  }
}

export function useBadRenderRef(items: string[]) {
  const latestRef = useRef(items)
  latestRef.current = items

  const nestedRef = useRef({ count: 0 })
  nestedRef.current.count += 1

  const [depsRef] = useState(() => ({ current: { items } }))
  useLayoutEffect(() => {
    depsRef.current = { items }
  }, [items, depsRef])

  const [controller] = useState(() => new SampleController(depsRef))
  const actions = useMemo(() => createSampleActions(depsRef), [depsRef])

  const canDelete = controller.canDelete()
  const count = useMemo(() => {
    latestRef.current = items
    return actions.getCount()
  }, [items, actions])

  return { canDelete, count }
}`
  })

  const refDiagnostics = diagnostics.filter((d) => d.ruleId === 'renderer-perf/no-render-phase-ref-mutation')
  expect(refDiagnostics).toHaveLength(5)
  expect(refDiagnostics.every((d) => d.severity === 'error')).toBe(true)
  expect(refDiagnostics.filter((d) => d.message.includes('latestRef.current'))).toHaveLength(2)
  expect(refDiagnostics.some((d) => d.message.includes('nestedRef.current'))).toBe(true)
  expect(refDiagnostics.some((d) => d.message.includes('controller.canDelete'))).toBe(true)
  expect(refDiagnostics.some((d) => d.message.includes('actions.getCount'))).toBe(true)
})

it('allows guarded lazy ref initialization, effect/handler ref mutations, and non-invoked controller method references', () => {
  const { diagnostics } = lintSources({
    [`${dir}GoodRenderRef.tsx`]: `import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

class SampleController {
  constructor(private readonly depsRef: { current: { value: number } }) {}
  run = () => this.depsRef.current.value + 1
  dispose = () => {}
}

export function GoodRenderRef({ value }: { value: number }) {
  const lazyRef = useRef<{ ready: boolean } | null>(null)
  if (!lazyRef.current) {
    lazyRef.current = { ready: true }
  }

  const nullishRef = useRef<number | null>(null)
  nullishRef.current ??= value

  const [depsRef] = useState(() => ({ current: { value } }))
  useLayoutEffect(() => {
    depsRef.current = { value }
  }, [value, depsRef])

  const [controller] = useState(() => new SampleController(depsRef))

  useEffect(() => () => controller.dispose(), [controller])

  const onClick = useCallback(() => {
    nullishRef.current = controller.run()
  }, [controller])

  const handlers = useMemo(
    () => ({
      trigger: () => {
        nullishRef.current = controller.run()
      }
    }),
    [controller]
  )

  return (
    <button type="button" onClick={onClick} onDoubleClick={controller.run} onMouseEnter={handlers.trigger}>
      {value}
    </button>
  )
}`
  })

  expect(diagnostics.filter((d) => d.ruleId === 'renderer-perf/no-render-phase-ref-mutation')).toEqual([])
})

it('rejects module-scope stateful closure controller factories with many lets and closures', () => {
  const { diagnostics } = lintSources({
    [`${dir}BadStatefulFactory.ts`]: `export function createHeavyController() {
  let active = false
  let frameId: number | null = null
  let scrollTop = 0

  const start = () => { active = true }
  const stop = () => { active = false }
  const reset = () => { scrollTop = 0 }
  const schedule = () => { frameId = 1 }
  const cancel = () => { frameId = null }
  const getActive = () => active
  const getFrameId = () => frameId
  const getScrollTop = () => scrollTop

  const api = { start, stop, reset, schedule, cancel, getActive, getFrameId, getScrollTop }
  return api
}`
  })

  const factoryDiagnostics = diagnostics.filter(
    (d) => d.ruleId === 'renderer-perf/prefer-class-for-stateful-controller'
  )
  expect(factoryDiagnostics).toHaveLength(1)
  expect(factoryDiagnostics[0].severity).toBe('error')
  expect(factoryDiagnostics[0].message).toContain('createHeavyController')
  expect(factoryDiagnostics[0].message).toContain('3 mutable')
  expect(factoryDiagnostics[0].message).toContain('8 nested/returned closures')
})

it('allows prototype classes, stateless action factories, and non-controller helpers', () => {
  const { diagnostics } = lintSources({
    [`${dir}GoodControllerPatterns.ts`]: `export class HeavyController {
  private active = false
  private frameId: number | null = null
  private scrollTop = 0

  start = () => { this.active = true }
  stop = () => { this.active = false }
  reset = () => { this.scrollTop = 0 }
  schedule = () => { this.frameId = 1 }
  cancel = () => { this.frameId = null }
  getActive = () => this.active
  getFrameId = () => this.frameId
  getScrollTop = () => this.scrollTop
}

export function createStatelessActions(depsRef: { current: { run: (n: number) => void } }) {
  return {
    a: () => depsRef.current.run(1),
    b: () => depsRef.current.run(2),
    c: () => depsRef.current.run(3),
    d: () => depsRef.current.run(4),
    e: () => depsRef.current.run(5),
    f: () => depsRef.current.run(6),
    g: () => depsRef.current.run(7),
    h: () => depsRef.current.run(8)
  }
}

export function parseItems(items: string[]) {
  let count = 0
  let totalLength = 0
  let last = ''
  for (let i = 0; i < items.length; i += 1) {
    count += 1
    totalLength += items[i].length
    last = items[i]
  }
  const normalized = items
    .map((x) => x.trim())
    .filter((x) => x.length > 0)
    .map((x) => x.toLowerCase())
  return { count, totalLength, last, normalized }
}`
  })

  expect(diagnostics.filter((d) => d.ruleId === 'renderer-perf/prefer-class-for-stateful-controller')).toEqual([])
})
