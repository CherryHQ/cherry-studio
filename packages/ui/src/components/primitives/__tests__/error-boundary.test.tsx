// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ErrorBoundary } from '../error-boundary'

const Thrower = ({ shouldThrow, message = 'render failed' }: { shouldThrow: boolean; message?: string }) => {
  if (shouldThrow) throw new Error(message)
  return <div>content ready</div>
}

beforeEach(() => {
  // React reports every caught render error to console.error.
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ErrorBoundary', () => {
  it('renders the default fallback with the thrown error details when no fallback is given', () => {
    render(
      <ErrorBoundary>
        <Thrower shouldThrow message="disk is full" />
      </ErrorBoundary>
    )

    expect(screen.getByRole('alert')).toHaveTextContent('An error occurred')
    expect(screen.getByText('disk is full')).toBeInTheDocument()
  })

  it('renders a provided fallback element instead of the default fallback', () => {
    render(
      <ErrorBoundary fallback={<div>read-only viewer</div>}>
        <Thrower shouldThrow />
      </ErrorBoundary>
    )

    expect(screen.getByText('read-only viewer')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('passes the thrown error to onError', () => {
    const errors: Error[] = []
    render(
      <ErrorBoundary onError={(error) => errors.push(error)}>
        <Thrower shouldThrow message="boom" />
      </ErrorBoundary>
    )

    expect(errors.map((error) => error.message)).toEqual(['boom'])
  })

  it('renders the children again when resetKeys change after a failure', () => {
    const { rerender } = render(
      <ErrorBoundary resetKeys={[1]}>
        <Thrower shouldThrow />
      </ErrorBoundary>
    )
    expect(screen.getByRole('alert')).toBeInTheDocument()

    rerender(
      <ErrorBoundary resetKeys={[2]}>
        <Thrower shouldThrow={false} />
      </ErrorBoundary>
    )

    expect(screen.getByText('content ready')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
