import dingtalkIcon from '@renderer/assets/images/channel/dingtalk.ico'
import discordIcon from '@renderer/assets/images/channel/discord.svg'
import feishuIcon from '@renderer/assets/images/channel/feishu.jpeg'
import matrixIcon from '@renderer/assets/images/channel/matrix.svg'
import qqIcon from '@renderer/assets/images/channel/qq.svg'
import slackIcon from '@renderer/assets/images/channel/slack.svg'
import telegramIcon from '@renderer/assets/images/channel/telegram.png'
import wechatIcon from '@renderer/assets/images/channel/wechat.png'
import wecomIcon from '@renderer/assets/images/channel/wecom.png'

export const buildAgentFileWorkspaceKey = (workspaceId?: string | null, workspacePath?: string): string => {
  return `${workspaceId ?? ''}\0${workspacePath ?? ''}`
}

const CHANNEL_TYPE_ICONS: Record<string, string> = {
  telegram: telegramIcon,
  feishu: feishuIcon,
  qq: qqIcon,
  wechat: wechatIcon,
  wecom: wecomIcon,
  dingtalk: dingtalkIcon,
  discord: discordIcon,
  slack: slackIcon,
  matrix: matrixIcon
}

export const getChannelTypeIcon = (channelType: string | undefined): string | undefined => {
  if (!channelType) return undefined
  return CHANNEL_TYPE_ICONS[channelType]
}
