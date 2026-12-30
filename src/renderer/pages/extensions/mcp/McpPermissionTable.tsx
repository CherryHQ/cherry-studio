import { RotateCcw, Zap } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { ColumnDef, DataTableProps } from '@cherrystudio/ui'
import { Button, ColFlex, DataTable, Flex, InfoTooltip, Switch, Tooltip } from '@cherrystudio/ui'
import { McpLogo } from '@renderer/components/icons/SvgIcon'
import { mcpToolTitle } from '@shared/utils/mcp'

interface PermissionEntry {
  id: string
  name: string
  title?: string
  annotations?: { title?: string }
  description?: string
}

function permissionEntryLabel(entry: PermissionEntry): string {
  const title = mcpToolTitle(entry)
  return title && title !== entry.name ? title + ' · ' + entry.name : entry.name
}

type Field = 'enabled' | 'autoApprove'

type McpPermissionTableProps<T extends PermissionEntry> = Pick<
  DataTableProps<T>,
  'data' | 'emptyText' | 'expandedRowKeys' | 'onExpandedRowChange' | 'renderExpandedRow' | 'getCanExpand'
> & {
  nameLabel: string
  enableLabel: string
  disabled?: boolean
  getSettings: (entry: T) => Record<Field, boolean> & { alwaysAsk?: boolean }
  onChange: (entry: T, field: Field, checked: boolean) => void
  hideResetTooltip?: boolean
  onReset?: (entry: T, field: Field) => void
}

export default function McpPermissionTable<T extends PermissionEntry>({
  nameLabel,
  enableLabel,
  disabled,
  getSettings,
  onChange,
  onReset,
  hideResetTooltip,
  ...tableProps
}: McpPermissionTableProps<T>) {
  const { t } = useTranslation()
  const autoLabel = t('settings.mcp.tools.autoApprove.label')
  const resetLabel = t('settings.plugins.resetField')
  const control = (entry: T, field: Field) => {
    const settings = getSettings(entry)
    const auto = field === 'autoApprove'
    if (auto && settings.alwaysAsk)
      return <span className="text-xs text-muted-foreground">{t('agent.toolPermission.title')}</span>
    const label = (auto ? autoLabel : enableLabel) + ': ' + permissionEntryLabel(entry)
    const toggle = (
      <Switch
        size="xs"
        aria-label={label}
        checked={settings[field]}
        disabled={disabled || (auto && !settings.enabled)}
        onCheckedChange={(checked) => onChange(entry, field, checked)}
      />
    )
    if (!onReset) return toggle
    return (
      <Flex className="relative items-center justify-center">
        {auto ? (
          <Tooltip
            content={
              !settings.enabled
                ? t('settings.mcp.tools.autoApprove.tooltip.howToEnable')
                : settings.autoApprove
                  ? t('settings.mcp.tools.autoApprove.tooltip.enabled')
                  : t('settings.mcp.tools.autoApprove.tooltip.disabled')
            }>
            {toggle}
          </Tooltip>
        ) : (
          toggle
        )}
        <Tooltip content={resetLabel} isDisabled={hideResetTooltip} asChild>
          <Button
            className="absolute left-1/2 ml-5 size-6 text-muted-foreground"
            variant="ghost"
            size="sm"
            disabled={disabled}
            aria-label={resetLabel + ': ' + label}
            onClick={() => onReset(entry, field)}>
            <RotateCcw className="size-3.5" />
          </Button>
        </Tooltip>
      </Flex>
    )
  }
  const columns: ColumnDef<T>[] = [
    {
      id: 'name',
      header: () => <span className="font-medium">{nameLabel}</span>,
      meta: { width: 400, maxWidth: 400, className: 'overflow-hidden' },
      cell: ({ row: { original: entry } }) => {
        const title = mcpToolTitle(entry)
        return (
          <ColFlex className="min-w-0 gap-1 overflow-hidden">
            <Flex className="min-w-0 items-center gap-1">
              <span className="truncate text-foreground text-sm" title={entry.name}>
                {title || entry.name}
              </span>
              {title && title !== entry.name && (
                <span className="truncate font-mono text-xs text-muted-foreground">{entry.name}</span>
              )}
              <InfoTooltip content={`ID: ${entry.id}`} />
            </Flex>
            {entry.description && (
              <p className="m-0 line-clamp-1 w-full min-w-0 max-w-full overflow-hidden text-[13px] text-muted-foreground leading-5">
                {entry.description}
              </p>
            )}
          </ColFlex>
        )
      }
    },
    {
      id: 'enable',
      header: () => (
        <Flex className="items-center justify-center gap-1">
          <McpLogo width={14} height={14} style={{ opacity: 0.8 }} />
          <span className="font-medium">{enableLabel}</span>
        </Flex>
      ),
      meta: { width: 150, maxWidth: 150, align: 'center' },
      cell: ({ row }) => control(row.original, 'enabled')
    },
    {
      id: 'autoApprove',
      header: () => (
        <Flex className="items-center justify-center gap-1">
          <Zap size={14} color="var(--error)" />
          <span className="font-medium">{autoLabel}</span>
        </Flex>
      ),
      meta: { width: 150, maxWidth: 150, align: 'center' },
      cell: ({ row }) => control(row.original, 'autoApprove')
    }
  ]

  return (
    <DataTable
      {...tableProps}
      columns={columns}
      rowKey="id"
      tableLayout="fixed"
      className="bg-transparent [&_[data-slot=table-cell]]:bg-transparent [&_[data-slot=table-head]]:bg-transparent [&_[data-slot=table-header]]:bg-transparent [&_[data-slot=table-header]_[data-slot=table-row]]:bg-transparent"
      rowClassName="bg-transparent"
    />
  )
}
