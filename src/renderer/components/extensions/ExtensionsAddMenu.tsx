import { ChevronDown, Package, Plus, Rss, ScanSearch, Sparkles } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@cherrystudio/ui'
import { McpLogo } from '@renderer/components/icons/SvgIcon'

import { useExtensionsContext } from './ExtensionsContext'

export function ExtensionsAddMenu() {
  const { t } = useTranslation()
  const { openInstallPackage, openAddCustomMcp, openCreateSkill, openLocalScan, openAddSource } = useExtensionsContext()

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="default" size="sm" className="h-8 gap-1.5" data-testid="extensions-add-menu-trigger">
          <Plus className="size-3.5" aria-hidden />
          <span>{t('common.add')}</span>
          <ChevronDown className="size-3.5" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuItem onSelect={() => openInstallPackage()} data-testid="extensions-add-package">
          <Package className="size-4 shrink-0 self-start mt-0.5 text-muted-foreground" aria-hidden />
          <div className="min-w-0">
            <div className="text-sm font-medium">{t('extensions.add_menu.install_package')}</div>
            <div className="text-xs text-muted-foreground">{t('extensions.add_menu.install_package_desc')}</div>
          </div>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => openAddCustomMcp({ tab: 'form' })} data-testid="extensions-add-mcp">
          <McpLogo className="size-4 shrink-0 self-start mt-0.5 text-muted-foreground" aria-hidden />
          <div className="min-w-0">
            <div className="text-sm font-medium">{t('extensions.add_menu.add_mcp')}</div>
            <div className="text-xs text-muted-foreground">{t('extensions.add_menu.add_mcp_desc')}</div>
          </div>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={openCreateSkill} data-testid="extensions-add-create-skill">
          <Sparkles className="size-4 shrink-0 self-start mt-0.5 text-muted-foreground" aria-hidden />
          <div className="min-w-0">
            <div className="text-sm font-medium">{t('extensions.add_menu.create_skill')}</div>
            <div className="text-xs text-muted-foreground">{t('extensions.add_menu.create_skill_desc')}</div>
          </div>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={openLocalScan} data-testid="extensions-add-scan">
          <ScanSearch className="size-4 shrink-0 self-start mt-0.5 text-muted-foreground" aria-hidden />
          <div className="min-w-0">
            <div className="text-sm font-medium">{t('extensions.add_menu.scan_local')}</div>
            <div className="text-xs text-muted-foreground">{t('extensions.add_menu.scan_local_desc')}</div>
          </div>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={openAddSource} data-testid="extensions-add-source">
          <Rss className="size-4 shrink-0 self-start mt-0.5 text-muted-foreground" aria-hidden />
          <div className="min-w-0">
            <div className="text-sm font-medium">{t('extensions.add_menu.add_source')}</div>
            <div className="text-xs text-muted-foreground">{t('extensions.add_menu.add_source_desc')}</div>
          </div>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
