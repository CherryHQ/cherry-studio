import { expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

const dir = 'src/renderer/components/'

it('flags state initialized from a prop and synced in an effect, including memo components', () => {
  const cases = [
    `import { memo, useEffect, useState } from 'react'
export const Bad = memo(function Bad({ selected }: { selected: boolean }) {
  const [activated, setActivated] = useState(selected)
  useEffect(() => {
    if (selected) setActivated(true)
  }, [selected])
  return <div>{activated ? 'a' : 'b'}</div>
})`,
    `import { useLayoutEffect, useState } from 'react'
export function Imported({ value }: { value: number }) {
  const [local, setLocal] = useState(value * 2)
  useLayoutEffect(() => {
    setLocal(value * 2)
  }, [value])
  return <div>{local}</div>
}`
  ]
  const files = Object.fromEntries(cases.map((source, i) => [`${dir}Case${i}.tsx`, source]))
  const { diagnostics } = lintSources(files)
  for (const [i] of cases.entries()) {
    expect(
      diagnostics.some(
        (d) =>
          d.filename.endsWith(`Case${i}.tsx`) &&
          d.code.includes('derived-state(no-prop-sync-in-effect)') &&
          d.severity === 'error'
      ),
      `case ${i}`
    ).toBe(true)
  }
})

it('allows derived values and effects that sync external state', () => {
  const { diagnostics } = lintSources({
    [`${dir}Good.tsx`]: `import { useEffect, useState } from 'react'
export function Good({ selected, initialOpen }: { selected: boolean; initialOpen: boolean }) {
  const [activated, setActivated] = useState(selected)
  const isActivated = activated || selected
  const [open, setOpen] = useState(initialOpen)
  const [loading, setLoading] = useState(false)
  useEffect(() => {
    if (isActivated) return
    const timer = setTimeout(() => setActivated(true), 100)
    return () => clearTimeout(timer)
  }, [isActivated])
  useEffect(() => {
    setLoading(true)
    const timer = setTimeout(() => setLoading(false), 100)
    return () => clearTimeout(timer)
  }, [])
  return <div>{isActivated && open && loading ? 'a' : 'b'}</div>
}`
  })
  expect(diagnostics.filter((d) => d.code.includes('derived-state'))).toEqual([])
})
