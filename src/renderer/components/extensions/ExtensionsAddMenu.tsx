import { ChevronDown, FileJson, Package, Plus, Rss, ScanSearch, Sparkles } from 'lucide-react'
import { type Ref, useRef } from 'react'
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

export type ExtensionsAddMenuContext = 'plugins' | 'skills' | 'mcp' | 'sources'

export function ExtensionsAddMenu({
  context,
  triggerRef
}: { context?: ExtensionsAddMenuContext; triggerRef?: Ref<HTMLButtonElement> } = {}) {
  const { t } = useTranslation()
  const { openInstallPackage, openAddCustomMcp, openCreateSkill, openLocalScan, openAddSource } = useExtensionsContext()

  const dropdownTriggerRef = useRef<HTMLButtonElement>(null)

  if (context === 'plugins') {
    return (
      <Button
        variant="default"
        size="sm"
        className="h-8 gap-1.5"
        onClick={() => openInstallPackage()}
        data-testid="extensions-add-menu-trigger">
        <Plus className="size-3.5" aria-hidden />
        <span>{t('settings.plugins.install')}</span>
      </Button>
    )
  }

  if (context === 'sources') {
    return (
      <Button
        variant="default"
        size="sm"
        className="h-8 gap-1.5"
        ref={triggerRef}
        onClick={(event) => openAddSource({ returnFocusTo: event.currentTarget })}
        data-testid="extensions-add-menu-trigger">
        <Plus className="size-3.5" aria-hidden />
        <span>{t('marketplace.subscription.add')}</span>
      </Button>
    )
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={dropdownTriggerRef}
          variant="default"
          size="sm"
          className="h-8 gap-1.5"
          data-testid="extensions-add-menu-trigger">
          <Plus className="size-3.5" aria-hidden />
          <span>{t('common.add')}</span>
          <ChevronDown className="size-3.5" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        {context === 'skills' ? (
          <>
            <DropdownMenuItem onSelect={openCreateSkill} data-testid="extensions-add-create-skill">
              <Sparkles className="mt-0.5 size-4 shrink-0 self-start text-muted-foreground" aria-hidden />
              <div className="min-w-0">
                <div className="text-sm font-medium">{t('extensions.add_menu.create_skill')}</div>
                <div className="text-xs text-muted-foreground">{t('extensions.add_menu.create_skill_desc')}</div>
              </div>
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => openInstallPackage({ scope: 'skill' })}
              data-testid="extensions-add-package">
              <Package className="mt-0.5 size-4 shrink-0 self-start text-muted-foreground" aria-hidden />
              <div className="min-w-0">
                <div className="text-sm font-medium">{t('extensions.add_menu.install_package')}</div>
                <div className="text-xs text-muted-foreground">
                  {t('extensions.add_menu.install_skill_package_desc')}
                </div>
              </div>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={openLocalScan} data-testid="extensions-add-scan">
              <ScanSearch className="mt-0.5 size-4 shrink-0 self-start text-muted-foreground" aria-hidden />
              <div className="min-w-0">
                <div className="text-sm font-medium">{t('extensions.add_menu.scan_local')}</div>
                <div className="text-xs text-muted-foreground">{t('extensions.add_menu.scan_local_desc')}</div>
              </div>
            </DropdownMenuItem>
          </>
        ) : context === 'mcp' ? (
          <>
            <DropdownMenuItem onSelect={() => openAddCustomMcp({ tab: 'form' })} data-testid="extensions-add-mcp">
              <McpLogo className="mt-0.5 size-4 shrink-0 self-start text-muted-foreground" aria-hidden />
              <div className="min-w-0">
                <div className="text-sm font-medium">{t('extensions.add_menu.add_mcp')}</div>
                <div className="text-xs text-muted-foreground">{t('extensions.add_menu.add_mcp_desc')}</div>
              </div>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openAddCustomMcp({ tab: 'json' })} data-testid="extensions-add-mcp-json">
              <FileJson className="mt-0.5 size-4 shrink-0 self-start text-muted-foreground" aria-hidden />
              <div className="min-w-0">
                <div className="text-sm font-medium">{t('settings.mcp.addServer.importFrom.json')}</div>
                <div className="text-xs text-muted-foreground">{t('extensions.add_menu.import_mcp_json_desc')}</div>
              </div>
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => openInstallPackage({ tab: 'zip' })}
              data-testid="extensions-add-mcp-package">
              <Package className="mt-0.5 size-4 shrink-0 self-start text-muted-foreground" aria-hidden />
              <div className="min-w-0">
                <div className="text-sm font-medium">{t('extensions.add_menu.install_mcp_package')}</div>
                <div className="text-xs text-muted-foreground">{t('extensions.add_menu.install_mcp_package_desc')}</div>
              </div>
            </DropdownMenuItem>
          </>
        ) : (
          <>
            <DropdownMenuItem
              onSelect={() => openInstallPackage({ scope: 'skill' })}
              data-testid="extensions-add-package">
              <Package className="mt-0.5 size-4 shrink-0 self-start text-muted-foreground" aria-hidden />
              <div className="min-w-0">
                <div className="text-sm font-medium">{t('extensions.add_menu.install_package')}</div>
                <div className="text-xs text-muted-foreground">
                  {t('extensions.add_menu.install_skill_package_desc')}
                </div>
              </div>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openAddCustomMcp({ tab: 'form' })} data-testid="extensions-add-mcp">
              <McpLogo className="mt-0.5 size-4 shrink-0 self-start text-muted-foreground" aria-hidden />
              <div className="min-w-0">
                <div className="text-sm font-medium">{t('extensions.add_menu.add_mcp')}</div>
                <div className="text-xs text-muted-foreground">{t('extensions.add_menu.add_mcp_desc')}</div>
              </div>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={openCreateSkill} data-testid="extensions-add-create-skill">
              <Sparkles className="mt-0.5 size-4 shrink-0 self-start text-muted-foreground" aria-hidden />
              <div className="min-w-0">
                <div className="text-sm font-medium">{t('extensions.add_menu.create_skill')}</div>
                <div className="text-xs text-muted-foreground">{t('extensions.add_menu.create_skill_desc')}</div>
              </div>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={openLocalScan} data-testid="extensions-add-scan">
              <ScanSearch className="mt-0.5 size-4 shrink-0 self-start text-muted-foreground" aria-hidden />
              <div className="min-w-0">
                <div className="text-sm font-medium">{t('extensions.add_menu.scan_local')}</div>
                <div className="text-xs text-muted-foreground">{t('extensions.add_menu.scan_local_desc')}</div>
              </div>
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => openAddSource({ returnFocusTo: dropdownTriggerRef.current })}
              data-testid="extensions-add-source">
              <Rss className="mt-0.5 size-4 shrink-0 self-start text-muted-foreground" aria-hidden />
              <div className="min-w-0">
                <div className="text-sm font-medium">{t('extensions.add_menu.add_source')}</div>
                <div className="text-xs text-muted-foreground">{t('extensions.add_menu.add_source_desc')}</div>
              </div>
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
