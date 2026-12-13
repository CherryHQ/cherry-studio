import type { Meta, StoryObj } from '@storybook/react'
import { useState } from 'react'

import type { FallbackProps } from '../../../src/components'
import { Button, ErrorBoundary, ErrorFallback } from '../../../src/components'

// 错误组件 - 用于触发错误
const ThrowErrorComponent = ({ shouldThrow = false, errorMessage = '这是一个模拟错误' }) => {
  if (shouldThrow) {
    throw new Error(errorMessage)
  }
  return <div className="rounded bg-green-50 p-4 dark:bg-green-900/20">组件正常运行</div>
}

const meta: Meta = {
  title: 'Components/Primitives/error-boundary',
  component: ErrorBoundary,
  parameters: {
    layout: 'padded'
  },
  tags: ['autodocs']
}

export default meta
type Story = StoryObj

export const Default: Story = {
  render: () => (
    <ErrorBoundary>
      <ThrowErrorComponent shouldThrow={true} />
    </ErrorBoundary>
  )
}

export const NoError: Story = {
  render: () => (
    <ErrorBoundary>
      <ThrowErrorComponent shouldThrow={false} />
    </ErrorBoundary>
  )
}

export const WithActions: Story = {
  render: () => {
    const Fallback = ({ error, resetErrorBoundary }: FallbackProps) => (
      <ErrorFallback
        error={error}
        message="应用程序遇到错误"
        detailsLabel="详情"
        actions={
          <>
            <Button size="sm" onClick={resetErrorBoundary}>
              重试
            </Button>
            <Button size="sm" variant="outline" onClick={() => alert('打开开发者工具')}>
              调试
            </Button>
          </>
        }
      />
    )

    return (
      <ErrorBoundary FallbackComponent={Fallback}>
        <ThrowErrorComponent shouldThrow={true} errorMessage="组件渲染失败" />
      </ErrorBoundary>
    )
  }
}

export const ResetKeys: Story = {
  render: function ResetKeysDemo() {
    const [shouldThrow, setShouldThrow] = useState(true)

    return (
      <div className="space-y-4">
        <Button variant={shouldThrow ? 'destructive' : 'default'} onClick={() => setShouldThrow(!shouldThrow)}>
          {shouldThrow ? '修复组件' : '触发错误'}
        </Button>
        <ErrorBoundary resetKeys={[shouldThrow]}>
          <ThrowErrorComponent shouldThrow={shouldThrow} errorMessage="resetKeys 变化后边界会重置" />
        </ErrorBoundary>
      </div>
    )
  }
}

export const StaticFallback: Story = {
  render: () => (
    <ErrorBoundary fallback={<div className="p-4 text-sm text-muted-foreground">内容暂时不可用</div>}>
      <ThrowErrorComponent shouldThrow={true} />
    </ErrorBoundary>
  )
}
