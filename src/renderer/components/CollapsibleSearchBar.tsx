import { Search, X } from 'lucide-react'
import { motion } from 'motion/react'
import React, { memo, useCallback, useEffect, useRef, useState } from 'react'

import { Input } from '@cherrystudio/ui'
import i18n from '@renderer/i18n/resolver'

interface CollapsibleSearchBarProps {
  onSearch: (text: string) => void
  value?: string
  placeholder?: string
  label?: string
  clearLabel?: string
  icon?: React.ReactNode
  variant?: 'settings'
  maxWidth?: string | number
  collapsedSize?: number
  defaultExpanded?: boolean
  animated?: boolean
  style?: React.CSSProperties
}

/**
 * A collapsible search bar for list headers
 * Renders as an icon initially, expands to full search input when clicked
 */
const CollapsibleSearchBar = ({
  onSearch,
  value,
  placeholder = i18n.t('common.search'),
  label = i18n.t('common.search'),
  clearLabel = i18n.t('common.clear'),
  icon = <Search size={14} color="var(--muted-foreground)" />,
  variant,
  maxWidth = variant === 'settings' ? 'min(13.75rem, 28cqw)' : '100%',
  collapsedSize = 32,
  defaultExpanded = false,
  animated = true,
  style
}: CollapsibleSearchBarProps) => {
  const [searchVisible, setSearchVisible] = useState(defaultExpanded)
  const [internalSearchText, setInternalSearchText] = useState('')
  const searchText = value ?? internalSearchText
  const inputRef = useRef<HTMLInputElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const focusInputAfterExpandRef = useRef(false)
  const focusTriggerAfterCollapseRef = useRef(false)

  const handleTextChange = useCallback(
    (text: string) => {
      if (value === undefined) {
        setInternalSearchText(text)
      }
      onSearch(text)
    },
    [onSearch, value]
  )

  const handleClear = useCallback(() => {
    setInternalSearchText('')
    focusTriggerAfterCollapseRef.current = true
    setSearchVisible(false)
    onSearch('')
  }, [onSearch])

  useEffect(() => {
    if (searchVisible && focusInputAfterExpandRef.current) {
      focusInputAfterExpandRef.current = false
      inputRef.current?.focus()
    } else if (focusTriggerAfterCollapseRef.current) {
      focusTriggerAfterCollapseRef.current = false
      triggerRef.current?.focus()
    }
  }, [searchVisible])

  return (
    <motion.div
      initial={false}
      animate={searchVisible ? 'expanded' : 'collapsed'}
      variants={{
        expanded: { width: maxWidth, transition: { duration: animated ? 0.3 : 0, ease: 'easeInOut' } },
        collapsed: { width: collapsedSize, transition: { duration: animated ? 0.3 : 0, ease: 'easeInOut' } }
      }}
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'flex-end',
        position: 'relative',
        height: collapsedSize,
        minWidth: 0,
        // Both clips match the trigger and input exactly, so leave room for their focus halos.
        overflow: 'clip',
        overflowClipMargin: 3,
        flexShrink: searchVisible ? 1 : 0
      }}>
      <motion.div
        initial={false}
        animate={searchVisible ? 'expanded' : 'collapsed'}
        variants={{
          expanded: { width: '100%', opacity: 1, transition: { duration: animated ? 0.3 : 0, ease: 'easeInOut' } },
          collapsed: { width: 0, opacity: 0, transition: { duration: animated ? 0.3 : 0, ease: 'easeInOut' } }
        }}
        style={{ overflow: 'clip', overflowClipMargin: 3, flexShrink: 1 }}
        aria-hidden={!searchVisible}>
        <div className="relative flex items-center">
          <Input
            ref={inputRef}
            type="search"
            aria-label={label}
            placeholder={placeholder}
            value={searchText}
            tabIndex={searchVisible ? 0 : -1}
            className="h-8 rounded-full pr-8 text-sm shadow-none focus-visible:border-ring focus-visible:ring-0 [&::-webkit-search-cancel-button]:hidden"
            onChange={(e) => handleTextChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation()
                handleTextChange('')
                if (!searchText) {
                  focusTriggerAfterCollapseRef.current = true
                  setSearchVisible(false)
                }
              }
            }}
            onBlur={() => {
              if (!searchText) setSearchVisible(false)
            }}
            style={{
              width: '100%',
              height: collapsedSize,
              borderRadius: variant === 'settings' ? 8 : undefined,
              ...style
            }}
          />
          <button
            type="button"
            aria-label={searchText ? clearLabel : label}
            tabIndex={searchVisible ? 0 : -1}
            className="absolute right-2 flex size-4 items-center justify-center text-muted-foreground hover:text-foreground"
            onMouseDown={(e) => e.preventDefault()}
            onClick={searchText ? handleClear : () => inputRef.current?.focus()}>
            {searchText ? <X size={14} /> : icon}
          </button>
        </div>
      </motion.div>
      <motion.button
        ref={triggerRef}
        type="button"
        aria-label={label}
        aria-hidden={searchVisible}
        tabIndex={searchVisible ? -1 : 0}
        initial={false}
        animate={searchVisible ? 'hidden' : 'visible'}
        className="rounded-lg transition-colors hover:bg-accent"
        variants={{
          visible: {
            opacity: 1,
            transition: { duration: animated ? 0.1 : 0, delay: animated ? 0.3 : 0, ease: 'easeInOut' }
          },
          hidden: { opacity: 0, transition: { duration: animated ? 0.1 : 0, ease: 'easeInOut' } }
        }}
        style={{
          position: 'absolute',
          right: 0,
          width: collapsedSize,
          height: collapsedSize,
          cursor: 'pointer',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          pointerEvents: searchVisible ? 'none' : 'auto'
        }}
        onClick={() => {
          focusInputAfterExpandRef.current = true
          setSearchVisible(true)
        }}>
        {icon}
      </motion.button>
    </motion.div>
  )
}

export default memo(CollapsibleSearchBar)
