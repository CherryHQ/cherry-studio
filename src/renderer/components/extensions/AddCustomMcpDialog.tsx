import { zodResolver } from '@hookform/resolvers/zod'
import { Package } from 'lucide-react'
import { type DragEvent, useEffect, useState } from 'react'
import { useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import * as z from 'zod'

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  ScrollArea,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from '@cherrystudio/ui'
import { dataApiService } from '@data/DataApiService'
import { useInvalidateCache } from '@data/hooks/useDataApi'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { LazyCodeEditor } from '@renderer/components/LazyCodeEditor'
import {
  buildMcpSchema,
  MCP_FORM_DEFAULT_VALUES,
  McpArgsField,
  McpEndpointField,
  type McpFormValues,
  McpIdentityFields,
  McpRuntimeFields,
  McpTransportFields,
  toMcpServerFields,
  useMcpRegistryState
} from '@renderer/components/mcp/McpServerFields'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { safeValidateMcpConfig } from '@renderer/types/mcp'
import { formatZodError } from '@renderer/utils/error'
import { parseJSON } from '@renderer/utils/json'
import { mcpImportConflictMessage, toCreateMcpServerDto } from '@renderer/utils/mcpServerDraft'
import { objectKeys } from '@renderer/utils/object'
import { cn } from '@renderer/utils/style'
import type { CreateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import type { McpServer, McpServerType } from '@shared/data/types/mcpServer'

const logger = loggerService.withContext('AddCustomMcpDialog')

export type CustomMcpDialogTab = 'form' | 'json'

export interface AddCustomMcpDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly initialTab?: CustomMcpDialogTab
  readonly initialJson?: string
  readonly onCreateServers: (dtos: CreateMcpServerDto[]) => Promise<McpServer[]>
  readonly onImportServers?: (dtos: CreateMcpServerDto[]) => Promise<McpServer[]>
  readonly onCreated?: (servers: McpServer[], opts?: { openDetail?: boolean }) => void
  readonly onHandoffArchive?: (file: File) => void
}

const ARCHIVE_EXTENSION_RE = /\.(zip|dxt|mcpb)$/i

const initialJsonExample = `// Example JSON (stdio):
// {
//   "mcpServers": {
//     "stdio-server-example": {
//       "command": "npx",
//       "args": ["-y", "mcp-server-example"]
//     }
//   }
// }
`

type JsonFieldValues = { serverConfig: string }

export function AddCustomMcpDialog({
  open,
  onOpenChange,
  initialTab = 'form',
  initialJson = '',
  onCreateServers,
  onImportServers = onCreateServers,
  onCreated,
  onHandoffArchive
}: AddCustomMcpDialogProps) {
  const { t } = useTranslation()
  const [fontSize] = usePreference('chat.message.font_size')
  const invalidateCache = useInvalidateCache()

  const [activeTab, setActiveTab] = useState<CustomMcpDialogTab>(initialTab)
  const [serverType, setServerType] = useState<McpServerType>('stdio')
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [dragOver, setDragOver] = useState(false)

  const form = useForm<McpFormValues>({
    resolver: zodResolver(buildMcpSchema(t)) as any,
    defaultValues: MCP_FORM_DEFAULT_VALUES
  })
  const registryState = useMcpRegistryState(form)
  const { reset: resetRegistryState } = registryState

  const jsonForm = useForm<JsonFieldValues>({
    resolver: zodResolver(
      z.object({
        serverConfig: z.string().min(1, t('settings.mcp.addServer.importFrom.placeholder'))
      })
    ),
    defaultValues: { serverConfig: initialJson }
  })

  useEffect(() => {
    if (!open) return
    setActiveTab(initialTab)
    form.reset(MCP_FORM_DEFAULT_VALUES)
    resetRegistryState()
    setServerType('stdio')
    setAdvancedOpen(false)
    setDragOver(false)
    jsonForm.reset({ serverConfig: initialJson })
  }, [open, initialTab, initialJson, form, jsonForm, resetRegistryState])

  const activateImportedServer = async (server: McpServer) => {
    await dataApiService.patch(`/mcp-servers/${server.id}`, { body: { isActive: true } })
    await invalidateCache('/mcp-servers').catch((error) =>
      logger.warn('Failed to refresh MCP server list after import', error as Error)
    )
    await ipcApi.request('mcp.server.refresh_tools', { serverId: server.id })
  }

  const handleSubmitForm = async () => {
    if (submitting) return
    if (!(await form.trigger())) return

    const values = form.getValues()
    const name = values.name.trim()
    setSubmitting(true)
    try {
      const created = await onCreateServers([
        { ...toMcpServerFields(values), name, isActive: false, installSource: 'manual' }
      ])
      toast.success(t('settings.mcp.addSuccess'))
      onOpenChange(false)
      onCreated?.(created, { openDetail: true })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setSubmitting(false)
    }
  }

  const handleSubmitJson = async () => {
    if (submitting) return
    const inputValue = jsonForm.getValues('serverConfig').trim()
    const parsedJson = parseJSON(inputValue)
    if (parsedJson === null) {
      jsonForm.setError('serverConfig', { type: 'manual', message: t('settings.mcp.addServer.importFrom.invalid') })
      return
    }

    const { data: validConfig, error } = safeValidateMcpConfig(parsedJson)
    if (error) {
      jsonForm.setError('serverConfig', {
        type: 'manual',
        message: formatZodError(error, t('settings.mcp.addServer.importFrom.invalid'))
      })
      return
    }

    const serversToAdd = objectKeys(validConfig.mcpServers).map((key) => {
      const server = validConfig.mcpServers[key]
      return server.name ? server : { ...server, name: key }
    })
    if (serversToAdd.length === 0) {
      jsonForm.setError('serverConfig', { type: 'manual', message: t('settings.mcp.addServer.importFrom.invalid') })
      return
    }

    setSubmitting(true)
    try {
      const installTimestamp = Date.now()
      const dtos = serversToAdd.map((serverToAdd) =>
        toCreateMcpServerDto({
          ...serverToAdd,
          name: serverToAdd.name || t('settings.mcp.newServer'),
          baseUrl: serverToAdd.baseUrl ?? (serverToAdd as { url?: string }).url ?? '',
          isActive: false,
          installSource: 'manual' as const,
          isTrusted: true,
          installedAt: installTimestamp,
          trustedAt: installTimestamp
        })
      )
      const created = await onImportServers(dtos)
      toast.success(t('settings.mcp.addSuccess'))
      onOpenChange(false)
      onCreated?.(created, { openDetail: false })

      for (const createdServer of created) {
        activateImportedServer(createdServer).catch((connError: unknown) => {
          logger.error(`Failed to start imported server ${createdServer.name}:`, connError as Error)
          toast.error(createdServer.name + t('settings.mcp.addServer.importFrom.connectionFailed'))
        })
      }
    } catch (submitError) {
      const conflict = mcpImportConflictMessage(submitError, t)
      if (conflict) jsonForm.setError('serverConfig', { type: 'manual', message: conflict })
      toast.error(conflict ?? (submitError instanceof Error ? submitError.message : String(submitError)))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDrop = async (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragOver(false)
    const files = Array.from(event.dataTransfer?.files ?? [])
    if (files.length === 0) return

    const archiveFile = files.find((file) => ARCHIVE_EXTENSION_RE.test(file.name))
    if (archiveFile && onHandoffArchive) {
      onOpenChange(false)
      onHandoffArchive(archiveFile)
      return
    }

    const jsonFile = files.find((file) => file.name.toLowerCase().endsWith('.json'))
    if (jsonFile) {
      try {
        const text = await jsonFile.text()
        setActiveTab('json')
        jsonForm.setValue('serverConfig', text, { shouldValidate: false })
        jsonForm.clearErrors('serverConfig')
      } catch {
        toast.error(t('settings.mcp.addServer.importFrom.invalid'))
      }
    }
  }

  const fieldsProps = {
    form,
    serverType,
    onServerTypeChange: setServerType,
    registryState,
    singleColumn: true
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !submitting && onOpenChange(next)}>
      <DialogContent
        size="xl"
        closeOnOverlayClick={!submitting}
        onDragOver={(event) => {
          if (event.dataTransfer?.types?.includes('Files')) {
            event.preventDefault()
            setDragOver(true)
          }
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(event) => void handleDrop(event)}
        data-testid="add-custom-mcp-dialog"
        className={cn(dragOver && 'ring-2 ring-primary')}>
        <DialogHeader>
          <DialogTitle>{t('extensions.add_menu.add_mcp')}</DialogTitle>
          <DialogDescription>{t('settings.mcp.addServer.createDescription')}</DialogDescription>
        </DialogHeader>

        <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as CustomMcpDialogTab)} variant="line">
          <TabsList className="w-full border-b border-border-subtle">
            <TabsTrigger value="form">{t('extensions.mcp_dialog.form_tab')}</TabsTrigger>
            <TabsTrigger value="json">{t('extensions.mcp_dialog.json_tab')}</TabsTrigger>
          </TabsList>

          <TabsContent value="form" className="mt-4">
            <ScrollArea contentProps={{ className: 'p-1 pr-3' }} className="-m-1 max-h-[55vh]">
              <Form {...form}>
                <form className="flex flex-col gap-7" id="extensions-custom-mcp-form">
                  <McpIdentityFields {...fieldsProps} />
                  <McpEndpointField {...fieldsProps} />
                  {serverType === 'stdio' && <McpArgsField form={form} />}

                  <Accordion
                    type="single"
                    collapsible
                    value={advancedOpen ? 'advanced' : ''}
                    onValueChange={(value) => setAdvancedOpen(value === 'advanced')}>
                    <AccordionItem value="advanced" className="border-t border-b-0 pt-1">
                      <AccordionTrigger className="py-3">{t('settings.mcp.addServer.advanced')}</AccordionTrigger>
                      <AccordionContent contentClassName="text-foreground" className="flex flex-col gap-6 pt-1 pb-1">
                        <McpTransportFields {...fieldsProps} includeArgs={false} />
                        <McpRuntimeFields {...fieldsProps} inlineCards={false} />
                      </AccordionContent>
                    </AccordionItem>
                  </Accordion>
                </form>
              </Form>
            </ScrollArea>
          </TabsContent>

          <TabsContent value="json" className="mt-4">
            <Form {...jsonForm}>
              <form className="flex flex-col gap-3" id="extensions-custom-mcp-json-form">
                <FormField
                  control={jsonForm.control}
                  name="serverConfig"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t('settings.mcp.addServer.importFrom.tooltip')}</FormLabel>
                      <FormControl>
                        <LazyCodeEditor
                          fontSize={fontSize - 1}
                          value={field.value}
                          placeholder={initialJsonExample}
                          language="json"
                          onChange={(newContent) => field.onChange(newContent)}
                          height="48vh"
                          expanded={false}
                          wrapped
                          options={{
                            lint: true,
                            lineNumbers: true,
                            foldGutter: true,
                            highlightActiveLine: true,
                            keymap: true
                          }}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </form>
            </Form>
          </TabsContent>
        </Tabs>

        {onHandoffArchive && (
          <div className="flex items-center gap-2 rounded-lg border border-dashed border-border-subtle bg-background-subtle px-3 py-2 text-xs text-muted-foreground">
            <Package className="size-3.5 shrink-0" aria-hidden />
            <span>{t('extensions.mcp_dialog.archive_handoff_hint')}</span>
          </div>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8"
            disabled={submitting}
            onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-8"
            disabled={submitting}
            loading={submitting}
            onClick={() => void (activeTab === 'form' ? handleSubmitForm() : handleSubmitJson())}>
            {t('common.add')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
