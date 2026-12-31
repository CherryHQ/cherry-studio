import { useEffect, useLayoutEffect, useRef } from 'react'

import { openLoadedErrorDetail, showDetailOpenFailed } from '@renderer/services/appErrorDetailOpen'
import type { AppErrorDetailRequest, InlineErrorDetailInput } from '@renderer/services/AppErrorDetailService'

interface DetailLoad {
  readonly input: InlineErrorDetailInput
  readonly pending: Promise<AppErrorDetailRequest>
}

function sameDetailInput(left: InlineErrorDetailInput, right: InlineErrorDetailInput): boolean {
  return (
    left.error === right.error &&
    left.reportMessage === right.reportMessage &&
    left.source === right.source &&
    left.operation === right.operation &&
    left.message === right.message &&
    left.providerId === right.providerId &&
    left.modelId === right.modelId &&
    left.recordId === right.recordId
  )
}

/** One builder call per fault, shared by the preload effect and a click that wins the race. */
function loadFaultRequest(
  snapshot: InlineErrorDetailInput,
  inputRef: { readonly current: InlineErrorDetailInput },
  requestRef: { current: AppErrorDetailRequest | undefined },
  loadRef: { current: DetailLoad | undefined }
): Promise<AppErrorDetailRequest> {
  const current = loadRef.current
  if (current && sameDetailInput(current.input, snapshot)) return current.pending

  const pending = import('@renderer/services/AppErrorDetailService').then(({ buildInlineErrorDetailRequest }) => {
    const request = buildInlineErrorDetailRequest(snapshot)
    if (loadRef.current?.pending === pending && sameDetailInput(snapshot, inputRef.current)) {
      requestRef.current = request
    }
    return request
  })
  void pending.catch(() => {
    if (loadRef.current?.pending === pending) {
      loadRef.current = undefined
      requestRef.current = undefined
    }
  })
  if (sameDetailInput(snapshot, inputRef.current)) {
    loadRef.current = { input: snapshot, pending }
  }
  return pending
}

/**
 * Preloads the detail request for one fault and returns a callback that opens it, so any surface
 * (a 「详情 ›」 link or a whole clickable card) opens the same occurrence.
 */
export function useErrorDetailOpener(props: InlineErrorDetailInput): () => void {
  const requestRef = useRef<AppErrorDetailRequest | undefined>(undefined)
  const loadRef = useRef<DetailLoad | undefined>(undefined)
  const inputRef = useRef(props)

  useLayoutEffect(() => {
    inputRef.current = props
  })

  useEffect(() => {
    let cancelled = false
    const snapshot = inputRef.current
    // A new fault is a new occurrence; the same fault keeps its loaded request.
    if (loadRef.current && !sameDetailInput(loadRef.current.input, snapshot)) {
      loadRef.current = undefined
      requestRef.current = undefined
    }
    void loadFaultRequest(snapshot, inputRef, requestRef, loadRef).catch(() => {
      if (!cancelled && sameDetailInput(snapshot, inputRef.current)) requestRef.current = undefined
    })
    return () => {
      cancelled = true
    }
  }, [
    props.error,
    props.message,
    props.modelId,
    props.operation,
    props.providerId,
    props.recordId,
    props.reportMessage,
    props.source
  ])

  const openCurrent = () => {
    const ready = requestRef.current
    if (ready) {
      openLoadedErrorDetail(ready)
      return
    }
    const snapshot = inputRef.current
    const openSnapshot = () => {
      void loadFaultRequest(snapshot, inputRef, requestRef, loadRef)
        .then((request) => openLoadedErrorDetail(request))
        .catch(() => showDetailOpenFailed(openSnapshot))
    }
    openSnapshot()
  }

  return openCurrent
}
