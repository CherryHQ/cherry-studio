import { debounce } from 'es-toolkit/compat'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { loggerService } from '@logger'
import i18n from '@renderer/i18n/resolver'

const logger = loggerService.withContext('useDebouncedRender')

/**
 * 预览渲染器选项
 */
export interface DebouncedRenderOptions {
  /** 防抖延迟时间，默认 300ms */
  debounceDelay?: number
  /** Summarizes a failure that quotes the source, for logs and diagnostics. Pass a stable function. */
  describeForReport?: (cause: unknown) => string
}

/**
 * 预览渲染器返回值
 */
export interface DebouncedRenderResult {
  /** 容器元素引用 */
  containerRef: React.RefObject<HTMLDivElement | null>
  /** 错误状态 */
  error: string | null
  /** Original failure behind `error`. Absent when the render succeeded. */
  cause: unknown | null
  /** `describeForReport` applied to `cause`. */
  reportMessage: string | undefined
  /** 加载状态 */
  isLoading: boolean
  /** 手动触发渲染 */
  triggerRender: (content: string) => void
  /** 立即触发渲染（跳过防抖） */
  triggerImmediateRender: (content: string) => void
  /** 取消渲染 */
  cancelRender: () => void
  /** 清除错误状态 */
  clearError: () => void
  /** 手动设置加载状态 */
  setLoading: (loading: boolean) => void
}

/**
 * 图像预览防抖渲染器 Hook
 *
 * - 容器 ref 管理
 * - value 变化监听
 * - 防抖渲染
 * - 错误处理
 * - 加载状态管理
 *
 * @param value 要渲染的内容
 * @param renderFunction 实际的渲染函数，接收内容和容器元素
 * @param options 配置选项
 * @returns 渲染器状态、容器引用和控制函数
 */
export const useDebouncedRender = (
  value: string,
  renderFunction: (content: string, container: HTMLDivElement) => Promise<void>,
  options: DebouncedRenderOptions = {}
): DebouncedRenderResult => {
  const { debounceDelay = 300, describeForReport } = options

  const containerRef = useRef<HTMLDivElement>(null)
  const renderVersionRef = useRef(0)
  const debouncedFunctionRef = useRef<ReturnType<typeof debounce> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [cause, setCause] = useState<unknown>(null)
  const [isLoading, setIsLoading] = useState(false)

  // 包装渲染函数，添加容器检查和错误处理
  const wrappedRenderFunction = useCallback(
    async (content: string, version: number): Promise<void> => {
      // 检查渲染前条件
      if (version !== renderVersionRef.current || !content) {
        return
      }

      if (!containerRef.current) {
        logger.warn('Container element not available')
        throw new Error('Container element not available')
      }

      try {
        setIsLoading(true)

        await renderFunction(content, containerRef.current)

        // 渲染成功，确保清除错误状态
        if (version === renderVersionRef.current) {
          setError(null)
          setCause(null)
        }
      } catch (caught) {
        if (version !== renderVersionRef.current) return
        const errorMessage = caught instanceof Error ? caught.message : i18n.t('preview.render.unknown')
        logger.error(describeForReport?.(caught) ?? errorMessage)
        setCause(caught)
        setError(errorMessage)
      } finally {
        if (version === renderVersionRef.current) setIsLoading(false)
      }
    },
    [renderFunction, describeForReport]
  )

  // 创建防抖版本的渲染函数
  const debouncedRender = useMemo(() => {
    const debouncedFn = debounce((content: string, version: number) => {
      React.startTransition(() => {
        void wrappedRenderFunction(content, version)
      })
    }, debounceDelay)

    // 存储引用用于后续取消
    debouncedFunctionRef.current = debouncedFn

    return debouncedFn
  }, [wrappedRenderFunction, debounceDelay])

  // 手动触发渲染的函数
  const triggerRender = useCallback(
    (content: string) => {
      const version = ++renderVersionRef.current
      if (content) {
        setIsLoading(true)
        debouncedRender(content, version)
      } else {
        debouncedRender.cancel()
        setIsLoading(false)
        setError(null)
        setCause(null)
      }
    },
    [debouncedRender]
  )

  // 立即触发渲染（跳过防抖），用于流式完成时立即渲染最终内容
  const triggerImmediateRender = useCallback(
    (content: string) => {
      const version = ++renderVersionRef.current
      if (content) {
        setIsLoading(true)
        debouncedRender.cancel()
        void wrappedRenderFunction(content, version)
      } else {
        debouncedRender.cancel()
        setIsLoading(false)
        setError(null)
        setCause(null)
      }
    },
    [debouncedRender, wrappedRenderFunction]
  )

  const cancelRender = useCallback(() => {
    ++renderVersionRef.current
    debouncedRender.cancel()
    setIsLoading(false)
  }, [debouncedRender])

  const clearError = useCallback(() => {
    setError(null)
    setCause(null)
  }, [])

  // 手动设置加载状态
  const setLoadingState = useCallback((loading: boolean) => {
    setIsLoading(loading)
  }, [])

  // Retire old requests when the new source commits, before passive effects can be delayed.
  useLayoutEffect(() => {
    if (value) {
      triggerRender(value)
    } else {
      cancelRender()
    }

    return () => {
      cancelRender()
    }
  }, [value, triggerRender, cancelRender])

  useEffect(() => {
    return () => {
      if (debouncedFunctionRef.current) {
        debouncedFunctionRef.current.cancel()
      }
    }
  }, [])

  return {
    containerRef,
    error,
    cause,
    reportMessage: cause == null ? undefined : describeForReport?.(cause),
    isLoading,
    triggerRender,
    triggerImmediateRender,
    cancelRender,
    clearError,
    setLoading: setLoadingState
  }
}
