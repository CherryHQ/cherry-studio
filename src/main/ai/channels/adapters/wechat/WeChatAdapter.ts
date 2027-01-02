import { application } from '@application'
import { t } from '@main/i18n'
import type { FileAttachment, ImageAttachment } from '@main/utils/downloadAsBase64'
import type { ChannelQrStatus } from '@shared/ipc/schemas/channel'
import { parseDataUrl } from '@shared/utils/dataUrl'

import {
  ChannelAdapter,
  type ChannelAdapterConfig,
  type ChannelQrLoginEvent,
  type SendMessageOptions
} from '../../ChannelAdapter'
import { isSlashCommand } from '../../constants'
import { FILE_EXTENSION_MIME_MAP, splitMessage } from '../../utils'
import { type IncomingMessage, WeixinBot } from './WeChatProtocol'

const WECHAT_MAX_LENGTH = 2000

class WeChatAdapter extends ChannelAdapter {
  private bot: WeixinBot | null = null
  private pendingBot: WeixinBot | null = null
  private readonly tokenPath: string
  private readonly allowedChatIds: string[]

  constructor(config: ChannelAdapterConfig<'wechat'>) {
    super(config)
    const { token_path, allowed_chat_ids } = config.channelConfig
    this.tokenPath = token_path || application.getPath('feature.agents.channels', `weixin_bot_${config.channelId}.json`)
    this.allowedChatIds = allowed_chat_ids ?? []
    this.notifyChatIds = [...this.allowedChatIds]
  }

  protected override async checkReady(): Promise<boolean> {
    const bot = new WeixinBot({ tokenPath: this.tokenPath })
    const hasCreds = await bot.hasCredentials()
    return hasCreds
  }

  protected override async performConnect(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return
    this.stopBots()

    const bot = new WeixinBot({
      tokenPath: this.tokenPath,
      onError: (error) => {
        if (!this.isCurrentBot(bot) || signal.aborted) return
        this.log.error('WeChat bot error', {
          error: error instanceof Error ? error.message : String(error)
        })
      },
      onQrUrl: (url) => {
        if (!this.isCurrentBot(bot) || signal.aborted) return
        this.emit('qr', url)
        this.emitQrLogin(url, 'pending')
      }
    })
    this.pendingBot = bot

    let credentials: Awaited<ReturnType<WeixinBot['login']>>
    try {
      credentials = await bot.login({ signal })
    } catch (error) {
      const wasPending = this.pendingBot === bot
      if (wasPending) {
        this.pendingBot = null
      }
      if (signal.aborted || !wasPending) {
        return
      }
      const isExpired =
        error instanceof Error &&
        error.message === 'QR login failed after 3 expired QR codes. Use config tool to reconnect.'
      this.emitQrLogin('', isExpired ? 'expired' : 'error')
      throw error
    }
    if (signal.aborted || this.pendingBot !== bot) {
      if (this.pendingBot === bot) {
        this.pendingBot = null
      }
      return
    }

    this.pendingBot = null
    this.bot = bot
    this.emitQrLogin('', 'confirmed', credentials.userId)
    this.registerMessageHandler(bot)
    this.markConnected()
    this.log.info('WeChat bot logged in and polling started', { userId: credentials.userId })

    // Start long-polling (fire-and-forget)
    bot.run({ signal }).catch((err) => {
      if (this.bot === bot && !signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err)
        this.markDisconnected(msg)
        this.log.error(`Polling stopped: ${msg}`)
      }
    })

    this.log.info('WeChat bot started')
  }

  protected override async performDisconnect(): Promise<void> {
    if (this.stopBots()) {
      this.emitQrLogin('', 'disconnected')
      this.log.info('WeChat bot stopped')
    }
  }

  // oxlint-disable-next-line no-unused-vars -- abstract method signature
  async sendMessage(chatId: string, text: string, _opts?: SendMessageOptions): Promise<void> {
    const bot = this.getConnectedBot()
    try {
      const chunks = splitMessage(text, WECHAT_MAX_LENGTH)
      for (let i = 0; i < chunks.length; i++) {
        await bot.send(chatId, chunks[i])

        if (i < chunks.length - 1) {
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      }
    } finally {
      bot.stopTyping(chatId).catch(() => {})
    }
  }

  async sendPartialReply(chatId: string, text: string): Promise<boolean> {
    await this.sendMessage(chatId, text)
    return true
  }

  override async sendFile(chatId: string, file: FileAttachment): Promise<void> {
    const bot = this.getConnectedBot()
    await bot.sendFile(chatId, file.filename, Buffer.from(file.data, 'base64'), file.media_type)
    this.log.info('Sent file', { chatId, filename: file.filename, size: file.size })
  }

  async sendTypingIndicator(chatId: string): Promise<void> {
    const bot = this.getConnectedBot()
    try {
      await bot.sendTyping(chatId)
    } catch {
      // sendTyping requires a cached context_token from a prior message;
      // silently ignore if not yet available
    }
  }

  private isCurrentBot(bot: WeixinBot): boolean {
    return this.pendingBot === bot || this.bot === bot
  }

  private stopBots(): boolean {
    const pendingBot = this.pendingBot
    const activeBot = this.bot
    this.pendingBot = null
    this.bot = null
    pendingBot?.stop()
    if (activeBot && activeBot !== pendingBot) {
      activeBot.stop()
    }
    return Boolean(pendingBot || activeBot)
  }

  private getConnectedBot(): WeixinBot {
    if (!this.bot || !this.connected) {
      throw new Error('Bot is not connected')
    }
    return this.bot
  }

  private emitQrLogin(url: string, status: ChannelQrStatus, userId?: string): void {
    this.emit('qrLogin', {
      type: 'wechat',
      data: { channelId: this.channelId, url, status, userId }
    } satisfies ChannelQrLoginEvent)
  }

  private registerMessageHandler(bot: WeixinBot): void {
    bot.onMessage(async (msg: IncomingMessage) => {
      if (this.bot !== bot) return
      if (this.allowedChatIds.length > 0 && !this.allowedChatIds.includes(msg.userId)) {
        this.log.debug('Dropping message from unauthorized user', { userId: msg.userId })
        return
      }

      // Download images from WeChat CDN (returns data URIs with base64)
      let images: ImageAttachment[] | undefined
      if (msg._imageItems && msg._imageItems.length > 0) {
        const dataUris = (await Promise.all(msg._imageItems.map((item) => bot.downloadImage(item)))).filter(
          (uri): uri is string => uri !== null
        )
        const parsed = dataUris
          .map((uri) => {
            const result = parseDataUrl(uri)
            if (!result || !result.isBase64 || !result.mediaType) return null
            return { media_type: result.mediaType, data: result.data }
          })
          .filter((img): img is ImageAttachment => img !== null)
        if (parsed.length > 0) images = parsed
      }

      // Download files from WeChat CDN
      let files: FileAttachment[] | undefined
      if (msg._fileItems && msg._fileItems.length > 0) {
        const results = await Promise.all(msg._fileItems.map((item) => bot.downloadFile(item)))
        const downloaded = results
          .filter((r): r is NonNullable<typeof r> => r !== null)
          .map((r) => {
            const ext = r.filename.includes('.') ? r.filename.split('.').pop()!.toLowerCase() : ''
            return {
              filename: r.filename,
              data: r.data.toString('base64'),
              media_type:
                r.mediaType === 'application/octet-stream' ? FILE_EXTENSION_MIME_MAP[ext] || r.mediaType : r.mediaType,
              size: r.data.length
            } satisfies FileAttachment
          })
        if (downloaded.length > 0) files = downloaded
      }

      if (this.bot !== bot) return

      const text = msg.text.trim()
      const expectedAttachments = (msg._imageItems?.length ?? 0) + (msg._fileItems?.length ?? 0)
      const hasBodyText = msg.hasBodyText ?? !!text
      const hasContent = !!((expectedAttachments > 0 ? hasBodyText : text) || images || files)
      const receivedAttachments = (images?.length ?? 0) + (files?.length ?? 0)
      if (receivedAttachments < expectedAttachments || (!hasContent && msg.type !== 'text')) {
        const notice = hasContent ? t('common.channel_attachment_dropped') : t('common.channel_message_dropped')
        bot.reply(msg, notice).catch(() => this.log.warn('Failed to send WeChat attachment notice'))
      }
      if (!hasContent) return

      if (isSlashCommand(text)) {
        if (text.startsWith('/whoami')) {
          this.sendWhoami(bot, msg).catch((err) => {
            if (this.bot === bot) {
              this.log.error('Failed to send whoami response', {
                error: err instanceof Error ? err.message : String(err)
              })
            }
          })
          return
        }

        // 'whoami' is handled above and returns early, so it won't reach here
        const cmd = text.split(/\s+/)[0].slice(1) as 'new' | 'compact' | 'help'
        this.emit('command', {
          chatId: msg.userId,
          userId: msg.userId,
          userName: msg.userId,
          command: cmd
        })
      } else {
        this.emit('message', {
          chatId: msg.userId,
          userId: msg.userId,
          userName: msg.userId,
          text,
          images,
          files
        })
      }
    })
  }

  private async sendWhoami(bot: WeixinBot, msg: IncomingMessage): Promise<void> {
    const message = [
      `Chat Info`,
      ``,
      `User ID: ${msg.userId}`,
      ``,
      `To enable notifications for this user:`,
      `1. Go to Agent Settings > Channels > WeChat`,
      `2. Add "${msg.userId}" to Allowed User IDs`,
      `3. Enable "Receive Notifications"`,
      ``,
      `Then use the notify tool or scheduled tasks will send messages here.`
    ].join('\n')

    await bot.reply(msg, message)
  }
}

export function createWeChatAdapter(config: ChannelAdapterConfig<'wechat'>) {
  return new WeChatAdapter({
    ...config
  })
}
