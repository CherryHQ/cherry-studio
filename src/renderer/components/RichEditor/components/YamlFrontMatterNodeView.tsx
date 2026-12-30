import { type NodeViewProps, NodeViewWrapper } from '@tiptap/react'
import { Calendar, Check, FileText, Hash, MoreHorizontal, Plus, Tag as TagIcon, Trash2, Type, X } from 'lucide-react'
import React, { use, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { type Document, isMap, parseDocument, stringify } from 'yaml'

import { Checkbox, Input } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { loggerService } from '@logger'
import { CommandContextMenu, type MenuAction, CommandPopupMenu } from '@renderer/components/command'

import { RICH_EDITOR_USER_COMMAND_META } from '../userCommandIntent'
import { FrontMatterHostContext } from './frontMatterHostContext'

const logger = loggerService.withContext('YamlFrontMatterNodeView')

interface ParsedProperty {
  key: string
  value: any
  type: 'string' | 'array' | 'date' | 'number' | 'boolean'
}

interface YamlFrontMatterActionDeps {
  doc: Document | null
  duplicateKey: boolean
  editor: NodeViewProps['editor']
  getPos: NodeViewProps['getPos']
  newKey: string
  nodeAttrs: NodeViewProps['node']['attrs']
  parsedProperties: ParsedProperty[]
  setArrayInputValues: React.Dispatch<React.SetStateAction<Record<string, string>>>
  setEditingProperty: React.Dispatch<React.SetStateAction<string | null>>
  setNewPropertyName: React.Dispatch<React.SetStateAction<string>>
  setShowAddProperty: React.Dispatch<React.SetStateAction<boolean>>
  setShowArrayInput: React.Dispatch<React.SetStateAction<Record<string, boolean>>>
  updateAttributes: NodeViewProps['updateAttributes']
}

function createYamlFrontMatterActions(depsRef: { current: YamlFrontMatterActionDeps }) {
  const updateYaml = (value: Document | Record<string, unknown>) => {
    const { editor, getPos, nodeAttrs, updateAttributes } = depsRef.current
    try {
      const contentWithFence = stringify(value) + '---'
      const pos = typeof getPos === 'function' ? getPos() : undefined
      if (typeof pos === 'number') {
        const attrs = editor.state.doc.nodeAt(pos)?.attrs ?? nodeAttrs
        editor.view.dispatch(
          editor.state.tr
            .setNodeMarkup(pos, undefined, { ...attrs, content: contentWithFence })
            .setMeta(RICH_EDITOR_USER_COMMAND_META, true)
        )
      } else {
        updateAttributes({ content: contentWithFence })
      }
    } catch (error) {
      logger.error('Failed to update YAML:', error as Error)
    }
  }

  const updateYamlFromProperties = (properties: ParsedProperty[]) =>
    updateYaml(Object.fromEntries(properties.map(({ key, value }) => [key, value])))

  const handlePropertyChange = (key: string, newValue: any) => {
    const { parsedProperties, setEditingProperty } = depsRef.current
    const updatedProperties = parsedProperties.map((prop) => (prop.key === key ? { ...prop, value: newValue } : prop))
    updateYamlFromProperties(updatedProperties)
    setEditingProperty(null)
  }

  const handleRemoveArrayItem = (key: string, index: number) => {
    const { parsedProperties } = depsRef.current
    const property = parsedProperties.find((p) => p.key === key)
    if (property && Array.isArray(property.value)) {
      const newArray = property.value.filter((_, i) => i !== index)
      handlePropertyChange(key, newArray)
    }
  }

  const handleAddArrayItem = (key: string, value: string) => {
    if (!value.trim()) return

    const { parsedProperties, setArrayInputValues, setShowArrayInput } = depsRef.current
    const property = parsedProperties.find((p) => p.key === key)
    if (property && Array.isArray(property.value)) {
      const newArray = [...property.value, value.trim()]
      handlePropertyChange(key, newArray)
      setArrayInputValues((prev) => ({ ...prev, [key]: '' }))
      setShowArrayInput((prev) => ({ ...prev, [key]: false }))
    }
  }

  const handleAddProperty = () => {
    const { doc, duplicateKey, newKey, setNewPropertyName, setShowAddProperty } = depsRef.current
    if (doc && newKey && !duplicateKey) {
      const next = doc.clone()
      next.set(newKey, '')
      updateYaml(next)
    }
    setNewPropertyName('')
    setShowAddProperty(false)
  }

  const handleDeleteProperty = (propertyKey: string) => {
    const { parsedProperties } = depsRef.current
    const updatedProperties = parsedProperties.filter((prop) => prop.key !== propertyKey)
    updateYamlFromProperties(updatedProperties)
  }

  const handleChangePropertyType = (propertyKey: string, newType: ParsedProperty['type']) => {
    const { parsedProperties } = depsRef.current
    const updatedProperties = parsedProperties.map((prop) => {
      if (prop.key === propertyKey) {
        let newValue = prop.value
        // Convert value based on new type
        switch (newType) {
          case 'array':
            newValue = Array.isArray(prop.value) ? prop.value : [String(prop.value)]
            break
          case 'number':
            newValue = typeof prop.value === 'number' ? prop.value : Number(String(prop.value)) || 0
            break
          case 'boolean':
            newValue = typeof prop.value === 'boolean' ? prop.value : String(prop.value).toLowerCase() === 'true'
            break
          case 'string':
            newValue = String(prop.value)
            break
          case 'date':
            newValue = prop.value instanceof Date ? prop.value.toISOString().split('T')[0] : String(prop.value)
            break
        }
        return { ...prop, type: newType, value: newValue }
      }
      return prop
    })
    updateYamlFromProperties(updatedProperties)
  }

  return {
    handleAddArrayItem,
    handleAddProperty,
    handleChangePropertyType,
    handleDeleteProperty,
    handlePropertyChange,
    handleRemoveArrayItem
  }
}

const YamlFrontMatterNodeView: React.FC<NodeViewProps> = ({ node, updateAttributes, editor, selected, getPos }) => {
  const host = use(FrontMatterHostContext)
  const shouldPortal = Boolean(host && typeof getPos === 'function' && getPos() === 0)
  const panelId = useId()
  const { t } = useTranslation()
  const [editingProperty, setEditingProperty] = useState<string | null>(null)
  const initialInputValue = useRef('')
  const [newPropertyName, setNewPropertyName] = useState('')
  const [showAddProperty, setShowAddProperty] = useState(false)
  const [arrayInputValues, setArrayInputValues] = useState<Record<string, string>>({})
  const [showArrayInput, setShowArrayInput] = useState<Record<string, boolean>>({})

  // Parse YAML content into structured properties
  const yamlContent = (node.attrs.content || '').replace(/\n---\s*$/, '')
  const { doc, parsedProperties } = useMemo(() => {
    try {
      const doc = parseDocument(yamlContent)
      if (doc.errors.length || (doc.contents && !isMap(doc.contents))) return { doc: null, parsedProperties: [] }

      const parsedProperties = Object.entries(doc.toJS() ?? {}).map(([key, value]): ParsedProperty => {
        let type: ParsedProperty['type'] = 'string'

        if (Array.isArray(value)) {
          type = 'array'
        } else if (typeof value === 'number') {
          type = 'number'
        } else if (typeof value === 'boolean') {
          type = 'boolean'
        } else if (value instanceof Date || (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value))) {
          type = 'date'
        }

        return { key, value, type }
      })
      return { doc, parsedProperties }
    } catch (error) {
      logger.warn('Failed to parse YAML front matter:', error as Error)
      return { doc: null, parsedProperties: [] }
    }
  }, [yamlContent])

  // Get icon for property type
  const getPropertyIcon = (type: ParsedProperty['type'], size = 16) => {
    switch (type) {
      case 'array':
        return <TagIcon size={size} />
      case 'date':
        return <Calendar size={size} />
      case 'number':
        return <Hash size={size} />
      case 'string':
        return <FileText size={size} />
      case 'boolean':
        return <Check size={size} />
      default:
        return <FileText size={size} />
    }
  }

  const typeOptions = useMemo(
    () => [
      {
        type: 'string' as const,
        label: t('richEditor.frontMatter.changeToText'),
        icon: <FileText size={14} />
      },
      {
        type: 'number' as const,
        label: t('richEditor.frontMatter.changeToNumber'),
        icon: <Hash size={14} />
      },
      {
        type: 'boolean' as const,
        label: t('richEditor.frontMatter.changeToBoolean'),
        icon: <Check size={14} />
      },
      {
        type: 'array' as const,
        label: t('richEditor.frontMatter.changeToTags'),
        icon: <TagIcon size={14} />
      },
      {
        type: 'date' as const,
        label: t('richEditor.frontMatter.changeToDate', 'Date'),
        icon: <Calendar size={14} />
      }
    ],
    [t]
  )

  const newKey = newPropertyName.trim()
  const duplicateKey = parsedProperties.some((property) => property.key === newKey)
  const [depsRef] = useState<{ current: YamlFrontMatterActionDeps }>(() => ({
    current: {
      doc,
      duplicateKey,
      editor,
      getPos,
      newKey,
      nodeAttrs: node.attrs,
      parsedProperties,
      setArrayInputValues,
      setEditingProperty,
      setNewPropertyName,
      setShowAddProperty,
      setShowArrayInput,
      updateAttributes
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      doc,
      duplicateKey,
      editor,
      getPos,
      newKey,
      nodeAttrs: node.attrs,
      parsedProperties,
      setArrayInputValues,
      setEditingProperty,
      setNewPropertyName,
      setShowAddProperty,
      setShowArrayInput,
      updateAttributes
    }
  }, [
    depsRef,
    doc,
    duplicateKey,
    editor,
    getPos,
    newKey,
    node.attrs,
    parsedProperties,
    setArrayInputValues,
    setEditingProperty,
    setNewPropertyName,
    setShowAddProperty,
    setShowArrayInput,
    updateAttributes
  ])
  const [actions] = useState(() => createYamlFrontMatterActions(depsRef))
  const {
    handleAddArrayItem,
    handleAddProperty,
    handleChangePropertyType,
    handleDeleteProperty,
    handlePropertyChange,
    handleRemoveArrayItem
  } = actions

  const buildPropertyMenuItems = (property: ParsedProperty): MenuAction[] => [
    {
      type: 'command',
      id: 'edit-value',
      label: t('richEditor.frontMatter.editValue'),
      icon: <Type size={14} />,
      run: () => setEditingProperty(property.key)
    },
    { type: 'separator' },
    {
      type: 'submenu',
      id: 'change-type',
      label: t('richEditor.frontMatter.changeType'),
      children: typeOptions.map((option) => ({
        type: 'command' as const,
        id: `change-type-${option.type}`,
        label: option.label,
        icon: option.icon,
        enabled: property.type !== option.type,
        run: () => handleChangePropertyType(property.key, option.type)
      }))
    },
    { type: 'separator' },
    {
      type: 'command',
      id: 'delete',
      label: t('richEditor.frontMatter.deleteProperty'),
      icon: <Trash2 size={14} />,
      destructive: true,
      run: () => handleDeleteProperty(property.key)
    }
  ]

  // Render property value based on type
  const renderPropertyValue = (property: ParsedProperty) => {
    const isEditing = editingProperty === property.key

    if (property.type === 'array' && Array.isArray(property.value)) {
      const isShowingInput = showArrayInput[property.key]

      return (
        <div className="flex flex-1 flex-wrap items-center gap-1.5">
          {property.value.map((item, index) => (
            <span
              key={index}
              className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs text-foreground hover:bg-accent">
              {String(item)}
              <button
                type="button"
                className="flex items-center text-muted-foreground hover:text-destructive"
                onClick={() => handleRemoveArrayItem(property.key, index)}>
                <X size={12} />
              </button>
            </span>
          ))}
          {isShowingInput ? (
            <Input
              placeholder={t('richEditor.frontMatter.addTag')}
              value={arrayInputValues[property.key] || ''}
              onChange={(e) => setArrayInputValues((prev) => ({ ...prev, [property.key]: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  handleAddArrayItem(property.key, arrayInputValues[property.key] || '')
                } else if (e.key === 'Escape') {
                  setShowArrayInput((prev) => ({ ...prev, [property.key]: false }))
                  setArrayInputValues((prev) => ({ ...prev, [property.key]: '' }))
                }
              }}
              onBlur={() => {
                const value = arrayInputValues[property.key] || ''
                if (value.trim()) {
                  handleAddArrayItem(property.key, value)
                } else {
                  setShowArrayInput((prev) => ({ ...prev, [property.key]: false }))
                }
              }}
              autoFocus
              className="h-6 max-w-30 min-w-20 rounded-full px-2 py-0 text-xs"
            />
          ) : (
            <button
              type="button"
              className="inline-flex size-5 items-center justify-center rounded-full border border-dashed border-border text-muted-foreground transition-colors hover:border-primary hover:bg-primary/5 hover:text-primary"
              onClick={() => setShowArrayInput((prev) => ({ ...prev, [property.key]: true }))}>
              <Plus size={12} />
            </button>
          )}
        </div>
      )
    }

    if (property.type === 'boolean') {
      return (
        <Checkbox
          className="ml-2"
          checked={!!property.value}
          onCheckedChange={(checked) => handlePropertyChange(property.key, checked === true)}
        />
      )
    }

    if (isEditing) {
      return (
        <Input
          defaultValue={String(property.value)}
          onFocus={(e) => {
            // A single-line input can lose line breaks or stringify a nested YAML value.
            initialInputValue.current = e.currentTarget.value
          }}
          onBlur={(e) => {
            if (e.currentTarget.value === initialInputValue.current) {
              setEditingProperty(null)
              return
            }
            let newValue: any = e.target.value
            if (property.type === 'number') {
              newValue = Number(newValue) || 0
            } else if (property.type === 'boolean') {
              newValue = newValue.toLowerCase() === 'true'
            }
            handlePropertyChange(property.key, newValue)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.currentTarget.blur()
            } else if (e.key === 'Escape') {
              setEditingProperty(null)
            }
          }}
          autoFocus
          className="h-auto min-h-5 flex-1 border-none bg-transparent px-2 py-1 shadow-none focus-visible:border-transparent focus-visible:ring-0 focus-visible:outline-none"
        />
      )
    }

    return (
      <button
        type="button"
        className="flex min-h-5 flex-1 items-center rounded px-2 py-1 text-left text-sm text-foreground"
        onClick={() => setEditingProperty(property.key)}>
        {property.value ? (
          String(property.value)
        ) : (
          <span className="text-muted-foreground italic">{t('richEditor.frontMatter.empty')}</span>
        )}
      </button>
    )
  }

  // Check if there's content in the entire editor (excluding YAML front matter)
  const hasContent = useMemo(() => {
    return editor.getText().trim().length > 0
  }, [editor])

  const panel = (
    <div
      id={panelId}
      className={cn('yamlFrontMatter-wrapper', selected && editor.isFocused && 'outline-2 outline-ring')}
      onContextMenu={(e: React.MouseEvent<HTMLDivElement>) => {
        // Only prevent if the context menu is triggered on the wrapper itself
        if (e.target === e.currentTarget) {
          e.preventDefault()
        }
      }}>
      <div
        className="group/frontmatter my-4 flex flex-col p-0"
        onClick={(e) => {
          // Prevent node selection when clicking inside properties
          e.stopPropagation()
        }}>
        {parsedProperties.map((property) => (
          <CommandContextMenu
            key={property.key}
            location="resource.context"
            contentClassName="w-52"
            contributions={buildPropertyMenuItems(property)}>
            <div
              className="group flex min-h-8 items-center rounded-md px-2 py-1.5 hover:bg-accent"
              onContextMenu={(e) => {
                e.stopPropagation()
              }}>
              <div className="mr-2 flex size-6 shrink-0 items-center justify-center text-muted-foreground">
                {getPropertyIcon(property.type)}
              </div>
              <div className="mr-3 w-[100px] shrink-0 truncate text-sm font-medium text-foreground capitalize">
                {property.key}
              </div>
              {renderPropertyValue(property)}
              <div className="mr-1 ml-auto flex items-center gap-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                <CommandPopupMenu
                  location="resource.context"
                  align="end"
                  contentClassName="w-52"
                  contributions={buildPropertyMenuItems(property)}
                  deferActionsUntilClosed>
                  <button
                    type="button"
                    className="flex items-center rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                    onClick={(e) => e.stopPropagation()}
                    aria-label={t('richEditor.frontMatter.moreActions')}
                    title={t('richEditor.frontMatter.moreActions')}>
                    <MoreHorizontal size={14} />
                  </button>
                </CommandPopupMenu>
              </div>
            </div>
          </CommandContextMenu>
        ))}

        {!doc ? (
          <pre className="wrap-anywhere whitespace-pre-wrap">{yamlContent}</pre>
        ) : showAddProperty ? (
          <div className="flex min-h-8 items-center rounded-md px-2 py-1.5 hover:bg-accent">
            <div className="mr-2 flex size-6 shrink-0 items-center justify-center text-muted-foreground">
              <Plus size={16} />
            </div>
            <Input
              placeholder={t('richEditor.frontMatter.propertyName')}
              aria-invalid={duplicateKey}
              value={newPropertyName}
              onChange={(e) => setNewPropertyName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  handleAddProperty()
                } else if (e.key === 'Escape') {
                  setShowAddProperty(false)
                  setNewPropertyName('')
                }
              }}
              onBlur={handleAddProperty}
              autoFocus
            />
          </div>
        ) : (
          <button
            type="button"
            className={cn(
              'flex min-h-8 w-full items-center rounded-md px-2 py-1.5 text-left transition-opacity hover:bg-accent',
              hasContent ? 'opacity-0 group-hover/frontmatter:opacity-100 focus-visible:opacity-100' : 'opacity-100'
            )}
            onClick={() => setShowAddProperty(true)}>
            <div className="mr-2 flex size-6 shrink-0 items-center justify-center text-muted-foreground">
              <Plus size={16} />
            </div>
            <div className="text-sm text-muted-foreground">{t('richEditor.frontMatter.addProperty')}</div>
          </button>
        )}
      </div>
    </div>
  )

  // Keep the leading YAML atom in the document, but put its controls before the body in native Tab order.
  return (
    <NodeViewWrapper hidden={shouldPortal} data-front-matter-panel={shouldPortal ? panelId : undefined}>
      {shouldPortal && host ? createPortal(panel, host) : panel}
    </NodeViewWrapper>
  )
}

export default YamlFrontMatterNodeView
