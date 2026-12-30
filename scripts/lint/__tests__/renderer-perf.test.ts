import { expect, it } from 'vitest'

import { rendererPerfBaseline } from '../renderer-perf-baseline.mjs'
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
  const baseline = rendererPerfBaseline.chainedCallbackCluster as Record<
    string,
    Record<string, { callbacks: number; refs: number }>
  >
  const firstEntry = Object.entries(baseline)[0]
  if (!firstEntry) return
  const [filePath, components] = firstEntry
  const [componentName, ceiling] = Object.entries(components)[0]
  const totalCallbacks = ceiling.callbacks + 2
  const callbackLines = [
    `  const c1 = useCallback(() => setN((v) => v + 1), [])`,
    ...Array.from(
      { length: totalCallbacks - 1 },
      (_, i) => `  const c${i + 2} = useCallback(() => c${i + 1}(), [c${i + 1}])`
    )
  ].join('\n')

  const { diagnostics } = lintSources({
    [filePath]: `import { useCallback, useState } from 'react'
export function ${componentName}() {
  const [n, setN] = useState(0)
${callbackLines}
  return <button type="button" onClick={c${totalCallbacks}}>{n}</button>
}`
  })

  const clusterDiagnostics = diagnostics.filter((d) => d.ruleId === 'renderer-perf/no-chained-callback-cluster')
  expect(clusterDiagnostics).toHaveLength(1)
  expect(clusterDiagnostics[0].message).toContain('ceiling:')
})

it('allows module-scoped action factories and small independent useCallback hooks', () => {
  const { diagnostics } = lintSources({
    [`${dir}CleanCallbacks.tsx`]: `import { useCallback, useMemo, useRef, useState } from 'react'

function createActions(depsRef: { current: { setCount: (n: number) => void } }) {
  return {
    reset: () => depsRef.current.setCount(0),
    setOne: () => depsRef.current.setCount(1)
  }
}

export function CleanProvider() {
  const [count, setCount] = useState(0)
  const depsRef = useRef({ setCount })
  depsRef.current = { setCount }
  const actions = useMemo(() => createActions(depsRef), [])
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

  expect(diagnostics.filter((d) => d.ruleId === 'renderer-perf/no-chained-callback-cluster')).toEqual([])
})
