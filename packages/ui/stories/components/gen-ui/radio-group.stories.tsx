import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'RadioGroup'>> = {
  title: 'Gen UI/RadioGroup',
  tags: ['autodocs'],
  ...genUiMeta('RadioGroup')
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = { args: { name: 'pace', label: 'Pace', options: ['Relaxed', 'Moderate', 'Packed'] } }
