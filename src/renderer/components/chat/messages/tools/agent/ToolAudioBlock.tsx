import { useEffect, useRef } from 'react'

import { dataUrlToBlob } from '@renderer/utils/image'

export function ToolAudioBlock({ data, mimeType }: { data: string; mimeType: string }) {
  const ref = useRef<HTMLAudioElement>(null)
  useEffect(() => {
    const url = URL.createObjectURL(dataUrlToBlob(`data:${mimeType};base64,${data}`))
    if (ref.current) ref.current.src = url
    return () => URL.revokeObjectURL(url)
  }, [data, mimeType])
  return <audio ref={ref} controls preload="none" className="max-w-full" />
}
