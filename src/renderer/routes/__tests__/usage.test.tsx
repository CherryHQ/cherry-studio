import { isRedirect } from '@tanstack/react-router'
import { expect, it } from 'vitest'

import { Route } from '../app/usage'

const beforeLoad = Route.options.beforeLoad as () => void

it('redirects legacy /app/usage links to /settings/usage', () => {
  let result: unknown
  try {
    beforeLoad()
  } catch (error) {
    result = error
  }
  expect(isRedirect(result)).toBe(true)
  expect(result).toMatchObject({ options: { to: '/settings/usage', replace: true } })
})
