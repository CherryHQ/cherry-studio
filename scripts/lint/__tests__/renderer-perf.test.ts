import { expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

const dir = 'src/renderer/components/'

it('rejects broad transition-all and unconditional GPU layer-promotion utilities', () => {
  const { diagnostics } = lintSources({
    [`${dir}BadStyles.tsx`]: `import { cn } from '@cherrystudio/ui'
export function BadStyles({ active }: { active: boolean }) {
  return (
    <div className="transition-all will-change-transform transform-[translateZ(0)]">
      <button className={cn('hover:transition-all', active && 'transform-gpu', { 'will-change-[opacity]': active })} />
    </div>
  )
}`
  })

  const perfDiagnostics = diagnostics.filter((d) => d.ruleId === 'renderer-perf/no-broad-transition-or-layer-promotion')
  expect(perfDiagnostics).toHaveLength(6)
  expect(perfDiagnostics.every((d) => d.severity === 'error')).toBe(true)
})

it('allows narrow transitions and visibility-gated will-change', () => {
  const { diagnostics } = lintSources({
    [`${dir}GoodStyles.tsx`]: `import { cn } from '@cherrystudio/ui'
export function GoodStyles({ active }: { active: boolean }) {
  return (
    <div className="transition-colors will-change-auto will-change-[var(--visible-animation-will-change,auto)]">
      <button className={cn('transition-[color,background-color,opacity]', active && 'transition-opacity')} />
    </div>
  )
}`
  })

  expect(diagnostics.filter((d) => d.ruleId === 'renderer-perf/no-broad-transition-or-layer-promotion')).toEqual([])
})

it('rejects synchronous DOM layout reads and non-ref-sync dependency-less useLayoutEffect', () => {
  const { diagnostics } = lintSources({
    [`${dir}BadLayoutEffect.tsx`]: `import { useLayoutEffect, useRef } from 'react'
export function BadLayoutEffect({ open }: { open: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const style = window.getComputedStyle(el)
    const measure = () => el.scrollHeight + el.clientWidth + rect.height + Number(style.paddingTop)
    measure()
  }, [open])

  useLayoutEffect(() => {
    document.title = open ? 'open' : 'closed'
  })

  return <div ref={ref} />
}`
  })

  const layoutDiagnostics = diagnostics.filter((d) => d.ruleId === 'renderer-perf/no-sync-layout-read-in-layout-effect')
  expect(layoutDiagnostics).toHaveLength(5)
  expect(layoutDiagnostics.some((d) => d.message.includes('getBoundingClientRect'))).toBe(true)
  expect(layoutDiagnostics.some((d) => d.message.includes('getComputedStyle'))).toBe(true)
  expect(layoutDiagnostics.some((d) => d.message.includes('scrollHeight'))).toBe(true)
  expect(layoutDiagnostics.some((d) => d.message.includes('clientWidth'))).toBe(true)
  expect(layoutDiagnostics.some((d) => d.message.includes('without a dependency array'))).toBe(true)
})

it('allows rAF/observer-deferred measurements and pure ref-sync useLayoutEffect', () => {
  const { diagnostics } = lintSources({
    [`${dir}GoodLayoutEffect.tsx`]: `import { useEffect, useLayoutEffect, useRef } from 'react'
export function GoodLayoutEffect({ value }: { value: string }) {
  const elRef = useRef<HTMLDivElement>(null)
  const latestRef = useRef(value)

  useLayoutEffect(() => {
    latestRef.current = value
    return () => {
      latestRef.current = ''
    }
  })

  useLayoutEffect(() => {
    const el = elRef.current
    if (!el) return
    const measure = () => {
      void el.getBoundingClientRect()
      void el.scrollHeight
    }
    const frame = requestAnimationFrame(measure)
    const observer = new ResizeObserver(() => {
      void el.clientWidth
    })
    observer.observe(el)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [value])

  useEffect(() => {
    void elRef.current?.getBoundingClientRect()
  }, [value])

  return <div ref={elRef} />
}`
  })

  expect(diagnostics.filter((d) => d.ruleId === 'renderer-perf/no-sync-layout-read-in-layout-effect')).toEqual([])
})

it('rejects large mutually-chaining useCallback clusters inside a single component', () => {
  const { diagnostics } = lintSources({
    [`${dir}ChainedCallbacks.tsx`]: `import { useCallback, useState } from 'react'
export function ChainedProvider() {
  const [count, setCount] = useState(0)
  const cb1 = useCallback(() => setCount((v) => v + 1), [])
  const cb2 = useCallback(() => cb1(), [cb1])
  const cb3 = useCallback(() => cb2(), [cb2])
  const cb4 = useCallback(() => cb3(), [cb3])
  const cb5 = useCallback(() => cb4(), [cb4])
  const cb6 = useCallback(() => count, [count])
  const cb7 = useCallback(() => count + 1, [count])
  const cb8 = useCallback(() => count + 2, [count])
  return <button type="button" onClick={cb5}>{cb6() + cb7() + cb8()}</button>
}`
  })

  const clusterDiagnostics = diagnostics.filter((d) => d.ruleId === 'renderer-perf/no-chained-callback-cluster')
  expect(clusterDiagnostics).toHaveLength(1)
  expect(clusterDiagnostics[0].severity).toBe('error')
  expect(clusterDiagnostics[0].message).toContain('ChainedProvider')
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
