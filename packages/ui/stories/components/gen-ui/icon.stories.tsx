import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Icon'>> = {
  title: 'Gen UI/Icon',
  tags: ['autodocs'],
  ...genUiMeta('Icon')
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = { args: { name: 'location' } }

export const Status: Story = { args: { name: 'success', size: 'lg', tone: 'success' } }
