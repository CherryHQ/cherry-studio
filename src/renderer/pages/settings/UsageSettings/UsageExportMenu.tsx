import { Download, FileSpreadsheet, FileText, Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@cherrystudio/ui'

import type { UsageExportFormat } from './usageExport'

interface UsageExportMenuProps {
  disabled?: boolean
  isExporting?: boolean
  onExport: (format: UsageExportFormat) => void
}

export function UsageExportMenu({ disabled = false, isExporting = false, onExport }: UsageExportMenuProps) {
  const { t } = useTranslation()

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0 gap-1.5 text-muted-foreground hover:text-foreground"
          disabled={disabled || isExporting}>
          {isExporting ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
          <span>{isExporting ? t('settings.usage.export.exporting') : t('settings.usage.export.action')}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => onExport('xlsx')}>
          <FileSpreadsheet className="size-4" />
          <span>{t('settings.usage.export.excel')}</span>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onExport('csv')}>
          <FileText className="size-4" />
          <span>{t('settings.usage.export.csv')}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
