// The bundled catalogs use English or Chinese names. Keep their IDs stable across UI languages.
const catalogGroups = [
  ['职业', 'Career', 'marketplace.agent_category.career'],
  ['商业', 'Business', 'marketplace.agent_category.business'],
  ['工具', 'Tools', 'marketplace.agent_category.tools'],
  ['语言', 'Language', 'marketplace.agent_category.language'],
  ['办公', 'Office', 'marketplace.agent_category.office'],
  ['通用', 'General', 'marketplace.agent_category.general'],
  ['写作', 'Writing', 'marketplace.agent_category.writing'],
  ['精选', 'Featured', 'marketplace.agent_category.featured'],
  ['编程', 'Programming', 'marketplace.agent_category.programming'],
  ['情感', 'Emotion', 'marketplace.agent_category.emotion'],
  ['教育', 'Education', 'marketplace.agent_category.education'],
  ['创意', 'Creative', 'marketplace.agent_category.creative'],
  ['学术', 'Academic', 'marketplace.agent_category.academic'],
  ['设计', 'Design', 'marketplace.category.design'],
  ['艺术', 'Art', 'marketplace.agent_category.art'],
  ['娱乐', 'Entertainment', 'marketplace.agent_category.entertainment'],
  ['生活', 'Life', 'marketplace.agent_category.life'],
  ['医疗', 'Medical', 'marketplace.agent_category.medical'],
  ['游戏', 'Games', 'marketplace.agent_category.games'],
  ['翻译', 'Translation', 'marketplace.agent_category.translation'],
  ['音乐', 'Music', 'marketplace.agent_category.music'],
  ['点评', 'Review', 'marketplace.agent_category.review'],
  ['文案', 'Copywriting', 'marketplace.agent_category.copywriting'],
  ['百科', 'Encyclopedia', 'marketplace.agent_category.encyclopedia'],
  ['健康', 'Health', 'marketplace.agent_category.health'],
  ['营销', 'Marketing', 'marketplace.agent_category.marketing'],
  ['科学', 'Science', 'marketplace.agent_category.science'],
  ['分析', 'Analysis', 'marketplace.agent_category.analysis'],
  ['法律', 'Legal', 'marketplace.category.legal'],
  ['咨询', 'Consulting', 'marketplace.agent_category.consulting'],
  ['金融', 'Finance', 'marketplace.agent_category.finance'],
  ['旅游', 'Travel', 'marketplace.agent_category.travel'],
  ['管理', 'Management', 'marketplace.agent_category.management']
] as const

const groupIds = new Map<string, string>(catalogGroups.map(([id, english]) => [english, id]))
export const GROUP_LABEL_KEYS = new Map<string, string>(catalogGroups.map(([id, , key]) => [id, key]))

export function canonicalGroup(group: string): string {
  return groupIds.get(group) ?? group
}
