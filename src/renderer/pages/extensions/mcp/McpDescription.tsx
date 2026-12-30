import DOMPurify from 'dompurify'
import { npxFinder } from 'npx-scope-finder'
import type { FC } from 'react'
import { memo, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Spinner } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { useCodeStyle } from '@renderer/hooks/useCodeStyle'
import { useTheme } from '@renderer/hooks/useTheme'

const logger = loggerService.withContext('McpDescription')

interface McpDescriptionProps {
  searchKey: string
}

const McpDescription: FC<McpDescriptionProps> = ({ searchKey }) => {
  const { t } = useTranslation()
  const { theme } = useTheme()
  const { renderMarkdown } = useCodeStyle()
  const [loading, setLoading] = useState(false)
  const [mcpInfo, setMcpInfo] = useState<string>('')

  useEffect(() => {
    let isMounted = true
    setLoading(true)
    void npxFinder(searchKey)
      .then((packages) => renderMarkdown(packages[0]?.original?.readme ?? t('settings.mcp.noDescriptionAvailable')))
      .then((result) => {
        if (isMounted) setMcpInfo(DOMPurify.sanitize(result))
      })
      .catch((error) => {
        logger.warn('Failed to load MCP description', { searchKey, error })
        if (isMounted) setMcpInfo(DOMPurify.sanitize(t('settings.mcp.noDescriptionAvailable')))
      })
      .finally(() => {
        if (isMounted) setLoading(false)
      })
    return () => {
      isMounted = false
    }
  }, [renderMarkdown, searchKey, t])

  return (
    <div className="w-full min-w-0 pt-2">
      <div
        className="rounded-lg border border-border bg-card p-6"
        style={{
          backgroundColor: theme === 'dark' ? 'rgba(255,255,255,0.06)' : 'var(--card)',
          borderColor: 'var(--border)'
        }}>
        {loading ? (
          <Spinner text={t('common.loading')} />
        ) : (
          <div className="markdown" dangerouslySetInnerHTML={{ __html: mcpInfo }} />
        )}
      </div>
    </div>
  )
}

export default memo(McpDescription)
