import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Menu'>> = {
  title: 'Gen UI/Menu',
  tags: ['autodocs'],
  ...genUiMeta('Menu', (menu) => [
    { ...menu, children: ['pin', 'save'] },
    { type: 'Button', id: 'pin', props: { label: 'Pin', message: 'Pin this report.' } },
    { type: 'Button', id: 'save', props: { label: 'Save', message: 'Save this report.' } }
  ])
}

export default meta
export const Default: StoryObj<typeof meta> = { args: { label: 'Report actions' } }
