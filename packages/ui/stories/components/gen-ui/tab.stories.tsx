import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Tab'>> = {
  title: 'Gen UI/Tab',
  tags: ['autodocs'],
  ...genUiMeta('Tab', (tab) => [
    { id: 'tabs', type: 'Tabs', props: {}, children: ['story', 'other'] },
    { ...tab, children: ['content'] },
    { id: 'content', type: 'Text', props: { text: 'The children of a Tab make up its panel.' } },
    { id: 'other', type: 'Tab', props: { label: 'Another tab' } }
  ])
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = { args: { label: 'Overview' } }
